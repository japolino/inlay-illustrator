/**
 * Chat-side controller: decorates Lumiverse chat messages with the injected footer and image edge controls,
 * keeps per-message UI state (`chatDom.getMessageStates`) fresh, routes clicks to RPC
 * calls (CHAT_ACTION_RPC), opens the zoom viewer on image clicks, and hosts the body-level runtime surfaces
 * (toast stack, generation-count panel, error dialog).
 */
import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { render } from "preact";
import { CHAT_IMAGE_WIDTH_VAR, pagerStep, type ChatMessageUiState } from "../../shared/contract/chat-dom.js";
import { PUPPET_GET_MAX_IDS, type PuppetRig, type PuppetState } from "../../shared/contract/puppet.js";
import type { GenerationJobSnapshot } from "../../shared/contract/rpc.js";
import { toRpcError } from "../rpc/client.js";
import type { AppController } from "../state/app-state.js";
import { zoomVisibility } from "../zoom/signal.js";
import { bakedBlocks, findBakedImage, footerTarget, historyIdOfKey, isStreamingBubble, jobForMessage, regenerateJobsForMessage, uniqueBubbles, type BakedBlock, type MessageElementLike } from "./dom.js";
import { CHAT_ERROR_LABELS, ERROR_DIALOG_LABELS, PUPPET_LABELS } from "./labels.js";
import { createPuppetRenderer, type PuppetHandle, type PuppetRenderer, type PuppetRendererOptions } from "../puppet/renderer.js";
import { ChatRuntime, type ToastCommand } from "./runtime.js";
import { ChatRuntimeStore, errorDialogTitle } from "./runtime-store.js";
import { createPreviewLayer } from "./previews.js";
import { mergeFrames, publishedFrames, type PreviewJob } from "./preview-handoff.js";
import { createIslandStyles, nativeAssetStyle } from "./native-assets.js";
import { createPendingDisplay } from "./pending-display.js";
import { CHAT_SIDE_CSS } from "./styles.js";
import type { RuntimeToastModel } from "./toast-model.js";
import type { RuntimeCornerPreference } from "./corner.js";
import { ChatFooter, EdgeControls, revisionPosition, type EdgeAction, type FooterAction, type PuppetButton } from "./widgets.js";

export interface ZoomOpenTarget { chatId: string; slotId: string; entryId?: string; messageKey?: string }

export interface ChatSideOptions {
  /** Opens the zoom viewer for a baked image. */
  openZoom(target: ZoomOpenTarget): void;
  /** Active chat id (host). */
  getActiveChatId(): string;
  /** Overlay open/close notifications (hide the count toggle / toasts at once, not on the next reconcile). */
  subscribeOverlay?: (listener: (open: boolean) => void) => () => void;
  /** Screen corner of the runtime host (drawer launcher setting). Default: bottom right. */
  corner?: Pick<RuntimeCornerPreference, "get" | "subscribe">;
  /** Count panel action: illustrate (or reroll) the latest eligible assistant message. */
  generateLatest?: () => Promise<void>;
  /** Count panel action: open the overlay on the active chat's character. */
  openOverview?: () => void;
}

export interface ChatSideInternalOptions extends ChatSideOptions {
  doc?: Document;
  /** Debounce of DOM reconciles (ms). */
  debounceMs?: number;
  /** Keeps the optimistic busy state of a footer click until a job shows up (ms). */
  pendingTimeoutMs?: number;
  /** First retry delay after a failed `chatDom.getMessageStates` (doubles per failure in a row, up to 30 s). */
  fetchRetryMs?: number;
  /** Puppet renderer factory (tests: no WebGL in happy-dom). */
  createPuppetRenderer?: (options: PuppetRendererOptions) => PuppetRenderer;
}

export interface ChatSideController {
  readonly runtime: ChatRuntimeStore;
  /** Re-reads every visible message state. */
  refresh(): Promise<void>;
  /** Runs a DOM reconcile now (tests). */
  reconcileNow(): void;
  /** Current state of a message (tests / scenes). */
  stateOf(messageId: string): ChatMessageUiState | null | undefined;
  destroy(): void;
}

const WRAPPER_ATTR = "data-ii-chat-wrapper";

function messageIdOfHistoryKey(messageKey: string): string {
  const id = historyIdOfKey(messageKey);
  const at = id.lastIndexOf("@");
  return at > 0 ? id.slice(0, at) : id;
}

function payloadMessageId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const direct = p.messageId ?? p.message_id;
  if (typeof direct === "string") return direct;
  const message = p.message as Record<string, unknown> | undefined;
  return message && typeof message.id === "string" ? message.id : null;
}

export function createChatSide(ctx: SpindleFrontendContext, app: AppController, options: ChatSideInternalOptions): ChatSideController {
  const doc = options.doc ?? document;
  const win = doc.defaultView ?? window;
  const debounceMs = options.debounceMs ?? 60;
  const pendingTimeoutMs = options.pendingTimeoutMs ?? 20_000;
  const fetchRetryMs = options.fetchRetryMs ?? 1_000;
  const runtime = new ChatRuntimeStore();
  const zoom = zoomVisibility(app);
  const disposers: Array<() => void> = [];

  let chatId = "";
  let epoch = 0;
  let destroyed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const states = new Map<string, ChatMessageUiState | null>();
  const inflight = new Set<string>();
  /** messageId -> latest state request: an older answer never replaces a newer one (or an optimistic state). */
  const latestRequest = new Map<string, number>();
  let requestCounter = 0;
  /** messageId -> time after which a state that failed to load is asked again (failures in a row back off). */
  const retryAt = new Map<string, number>();
  let fetchFailures = 0;
  /** messageId -> active swipe from the last host swipe event (a footer state of another swipe is stale). */
  const hostSwipes = new Map<string, number>();
  const footers = new Map<string, Element>();
  const edges = new Map<Element, Element>();
  /** messageKey -> click time (optimistic busy until a job arrives). */
  const pendingFooter = new Map<string, number>();
  /** slotId -> local busy (history switch / regenerate request in flight). */
  const busySlots = new Set<string>();
  /** jobId -> slotId of single-slot regenerations started here. */
  const regenJobs = new Map<string, string>();
  /** jobIds with a toast Retry / Restart in flight (a second click is ignored). */
  const restarting = new Set<string>();
  const recentErrors = new Map<string, number>();
  /** imageId -> stored puppet state (null: none / unknown). Image ids are global, so the cache survives chat switches. */
  const puppetStates = new Map<string, PuppetState | null>();
  const puppetInflight = new Set<string>();
  /** imageIds with a `puppet.rig` call running. */
  const rigging = new Set<string>();
  /** frame -> canvas layer playing that frame's image. */
  const puppets = new Map<Element, { wrapper: Element; imageId: string; rig: PuppetRig; handle: PuppetHandle }>();
  let puppetRenderer: PuppetRenderer | null = null;

  disposers.push(ctx.dom.addStyle(CHAT_SIDE_CSS));
  const islands = createIslandStyles(doc);
  disposers.push(islands.destroy);
  let assetCss = "";
  let releaseAssetStyle: (() => void) | undefined;
  disposers.push(() => releaseAssetStyle?.());

  /* ---------------- runtime host (body level) ---------------- */
  let hostRoot: HTMLElement;
  try {
    hostRoot = ctx.dom.createElement("div");
  } catch {
    hostRoot = doc.createElement("div");
  }
  hostRoot.className = "ii-am-root ii-am-chat-runtime-host";
  hostRoot.setAttribute(WRAPPER_ATTR, "runtime");
  doc.body.appendChild(hostRoot);
  if (options.corner) {
    const corner = options.corner;
    hostRoot.setAttribute("data-ii-corner", corner.get());
    disposers.push(corner.subscribe((next) => hostRoot.setAttribute("data-ii-corner", next)));
  }
  const syncHostFlags = () => {
    hostRoot.toggleAttribute("data-ii-zoom", runtime.zoomOpen);
    if (runtime.zoomOpen) hostRoot.setAttribute("data-ii-zoom", "true");
    if (runtime.overlayOpen) hostRoot.setAttribute("data-ii-overlay", "true");
    else hostRoot.removeAttribute("data-ii-overlay");
  };
  disposers.push(runtime.subscribe(syncHostFlags));
  render(<ChatRuntime app={app} store={runtime} getActiveChatId={options.getActiveChatId} generateLatest={options.generateLatest} openOverview={options.openOverview} onToastCommand={(toast, command) => void onToastCommand(toast, command)} />, hostRoot);
  runtime.setFlags({ zoomOpen: zoom.isOpen() });
  disposers.push(zoom.subscribe((open) => runtime.setFlags({ zoomOpen: open })));
  if (options.subscribeOverlay) disposers.push(options.subscribeOverlay((open) => runtime.setFlags({ overlayOpen: open })));

  /* ---------------- helpers ---------------- */
  function schedule(delay = debounceMs): void {
    if (destroyed || (timer && delay > 0)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      reconcile();
    }, delay);
  }

  function inject(target: Element, position: InsertPosition): Element {
    const wrapper = ctx.dom.inject(target, "", position);
    wrapper.setAttribute(WRAPPER_ATTR, "");
    return wrapper;
  }
  function uninject(wrapper: Element): void {
    try {
      render(null, wrapper);
    } catch {
      // already detached
    }
    try {
      ctx.dom.uninject(wrapper);
    } catch {
      wrapper.remove();
    }
  }

  function chatError(title: string, error: unknown): void {
    const rpc = toRpcError(error);
    if (rpc.code === "cancelled") return;
    runtime.notice({ tone: "danger", message: title, detail: rpc.message });
  }

  function isOverlayOpen(): boolean {
    return !!doc.querySelector('.ii-am-overlay[data-state="open"]');
  }

  function listBubbles(): MessageElementLike[] {
    let list: MessageElementLike[] = [];
    try {
      list = ctx.dom.listMessageElements();
    } catch {
      list = [];
    }
    if (!Array.isArray(list) || list.length === 0) {
      list = [...doc.querySelectorAll("[data-message-id]")].map((element) => ({ messageId: element.getAttribute("data-message-id") ?? "", element }));
    }
    return uniqueBubbles(list);
  }

  async function fetchStates(ids: string[]): Promise<void> {
    const forChat = chatId;
    const forEpoch = epoch;
    if (!forChat || ids.length === 0) return;
    const request = ++requestCounter;
    for (const id of ids) {
      inflight.add(id);
      latestRequest.set(id, request);
    }
    // Ids whose latest request is this one (a later fetch or an optimistic state supersedes the answer).
    const own = () => ids.filter((id) => latestRequest.get(id) === request);
    try {
      const { messages } = await app.call("chatDom.getMessageStates", { chatId: forChat, messageIds: ids });
      if (forEpoch !== epoch) return;
      fetchFailures = 0;
      const mine = new Set(own());
      for (const id of mine) {
        states.set(id, null);
        retryAt.delete(id);
      }
      for (const message of messages) if (mine.has(message.messageId)) states.set(message.messageId, message);
    } catch (error) {
      if (forEpoch !== epoch) return;
      // Still unknown (not "no footer"): reconcile asks again after a delay that grows with failures in a row.
      fetchFailures += 1;
      const at = Date.now() + Math.min(30_000, fetchRetryMs * 2 ** (fetchFailures - 1));
      for (const id of own()) if (!states.has(id)) retryAt.set(id, at);
      console.warn("[Inlay Illustrator] chatDom.getMessageStates failed:", error);
    } finally {
      if (forEpoch === epoch) {
        for (const id of own()) {
          inflight.delete(id);
          latestRequest.delete(id);
        }
      }
      schedule(0);
    }
  }

  /** A local state change (optimistic) supersedes the answers still in flight for that message. */
  function supersede(messageId: string): void {
    latestRequest.set(messageId, ++requestCounter);
    inflight.delete(messageId);
  }

  async function fetchPuppets(ids: string[]): Promise<void> {
    for (const id of ids) puppetInflight.add(id);
    try {
      for (let i = 0; i < ids.length; i += PUPPET_GET_MAX_IDS) {
        const chunk = ids.slice(i, i + PUPPET_GET_MAX_IDS);
        const { states } = await app.call("puppet.get", { imageIds: chunk });
        for (const id of chunk) puppetStates.set(id, states[id] ?? null);
      }
    } catch (error) {
      for (const id of ids) if (!puppetStates.has(id)) puppetStates.set(id, null);
      console.warn("[Inlay Illustrator] puppet.get failed:", error);
    } finally {
      for (const id of ids) puppetInflight.delete(id);
      schedule(0);
    }
  }

  function renderer(): PuppetRenderer {
    puppetRenderer ??= (options.createPuppetRenderer ?? createPuppetRenderer)({
      doc,
      onUnavailable: () => runtime.notice({ tone: "warning", message: PUPPET_LABELS.unavailable }),
    });
    return puppetRenderer;
  }

  function reducedMotion(): boolean {
    return typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  /** Animate toggle of an image (undefined: no image id, nothing to rig). */
  function puppetButton(imageId: string): PuppetButton | undefined {
    if (!imageId) return undefined;
    if (rigging.has(imageId)) return { mode: "rigging", title: PUPPET_LABELS.rigging };
    const state = puppetStates.get(imageId);
    if (state?.status === "ready" && state.enabled) {
      if (puppetRenderer && !puppetRenderer.available) return { mode: "paused", title: PUPPET_LABELS.unavailable };
      return reducedMotion() ? { mode: "paused", title: PUPPET_LABELS.reducedMotion } : { mode: "playing", title: PUPPET_LABELS.stop };
    }
    if (state?.status === "failed") return { mode: "failed", title: `${state.failure?.message ?? PUPPET_LABELS.failedTitle} ${PUPPET_LABELS.retry}` };
    return { mode: "off", title: PUPPET_LABELS.animate };
  }

  function dropPuppet(frame: Element): void {
    const current = puppets.get(frame);
    if (!current) return;
    puppets.delete(frame);
    current.handle.destroy();
    uninject(current.wrapper);
  }

  /** Puts a canvas layer over the image while its animation is on; removes it otherwise. */
  function syncPuppet(block: BakedBlock): void {
    const imageId = block.attrs.imageId;
    const state = imageId ? puppetStates.get(imageId) : null;
    const rig = state?.status === "ready" && state.enabled ? state.rig : undefined;
    const current = puppets.get(block.frame);
    if (current && (current.imageId !== imageId || current.rig !== rig || current.wrapper.parentElement !== block.frame)) dropPuppet(block.frame);
    if (!rig || !block.image || puppets.has(block.frame)) return;
    const r = renderer();
    if (!r.available) return;
    const wrapper = inject(block.frame, "beforeend");
    const canvas = doc.createElement("canvas");
    canvas.className = "ii-am-puppet-canvas";
    canvas.setAttribute("aria-hidden", "true");
    wrapper.appendChild(canvas);
    puppets.set(block.frame, { wrapper, imageId, rig, handle: r.attach({ canvas, image: block.image }, rig) });
  }

  const previews = createPreviewLayer(inject, uninject);
  const pendingDisplay = createPendingDisplay(inject, uninject);
  disposers.push(ctx.dom.addStyle('[data-virtual-index]:has(> [data-ii-display-hold])::before{display:none!important}'));
  disposers.push(pendingDisplay.destroy);
  const settling = new Map<string, GenerationJobSnapshot>();
  // Navigating the host can precede the backend's cancellation. Keep old
  // job IDs out of both progress events and the app's still-running list.
  const departed = new Set<string>();
  // Expiry only bounds orphaned jobs (disconnect, interrupted host). The
  // visible handoff is acknowledged by saved entry IDs, never by a timer.
  const settlingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function remember(job: GenerationJobSnapshot) {
    let prior = settling.get(job.jobId);
    if (job.attemptKind === "automatic" && !prior) {
      for (const [key, candidate] of settling) {
        if (candidate.chatId !== job.chatId || historyIdOfKey(candidate.messageKey) !== historyIdOfKey(job.messageKey)) continue;
        if (key.startsWith("stream:") && !job.jobId.startsWith("stream:")) prior = candidate;
        clearSettling(key);
      }
    }
    settling.set(job.jobId, mergeFrames(prior, job));
  }
  function clearSettling(id: string) {
    clearTimeout(settlingTimers.get(id));
    settlingTimers.delete(id);
    settling.delete(id);
  }
  disposers.push(() => {
    for (const id of settling.keys()) clearSettling(id);
    previews.destroy();
  });

  /* ---------------- reconcile ---------------- */
  function reconcile(): void {
    if (destroyed) return;
    const activeChat = options.getActiveChatId() || "";
    if (activeChat !== chatId) {
      chatId = activeChat;
      epoch += 1;
      states.clear();
      inflight.clear();
      latestRequest.clear();
      retryAt.clear();
      hostSwipes.clear();
      for (const id of settling.keys()) clearSettling(id);
      previews.destroy();
      fetchFailures = 0;
      pendingFooter.clear();
      busySlots.clear();
    }
    runtime.setFlags({ chatActive: !!chatId, chatId, overlayOpen: isOverlayOpen() });
    const bubbles = chatId ? listBubbles() : [];
    const now = Date.now();
    // A live assistant can be a staged, empty message. Ask for its saved
    // controls after the stream; its previews already have a target.
    const unknown = bubbles.filter((b) => !isStreamingBubble(b.element)).map((b) => b.messageId).filter((id) => !states.has(id) && !inflight.has(id));
    const missing = unknown.filter((id) => (retryAt.get(id) ?? 0) <= now);
    if (missing.length) void fetchStates(missing);
    const nextRetry = Math.min(...unknown.map((id) => retryAt.get(id) ?? Infinity));
    if (nextRetry !== Infinity && nextRetry > now) schedule(nextRetry - now);
    const blocksByBubble = new Map(bubbles.map((b) => [b.element, bakedBlocks(b.element)] as const));
    const unknownImages = [...new Set([...blocksByBubble.values()].flat().map((b) => b.attrs.imageId))].filter((id) => id && !puppetStates.has(id) && !puppetInflight.has(id));
    if (unknownImages.length) void fetchPuppets(unknownImages);

    const jobs = app.state.generationJobs;
    for (const [key, at] of pendingFooter) if (now - at > pendingTimeoutMs) pendingFooter.delete(key);
    for (const job of Object.values(jobs)) {
      if (job.chatId === chatId && job.status === "running" && job.attemptKind === "automatic" &&
          !job.slotId && !departed.has(job.jobId) && !settling.has(job.jobId) && !app.isFinishedJob(job.jobId)) remember(job);
    }
    const renderJobs = { ...jobs, ...Object.fromEntries(settling) };
    for (const id of departed) delete renderJobs[id];
    const hiddenAssets: string[] = [];
    const previewsByTarget = new Map<string, GenerationJobSnapshot>();
    for (const j of Object.values(renderJobs)) {
      if (j.chatId !== chatId || j.attemptKind !== "automatic" || j.status !== "running" ||
          app.isFinishedJob(j.jobId) && !settling.has(j.jobId)) continue;
      const id = messageIdOfHistoryKey(j.messageKey);
      // Keep a ready frame through handoff even if the successor is still waiting.
      if (j.previews?.some(p => p.imageId) || (j.suppressNativeAssets && !previewsByTarget.has(id))) {
        previewsByTarget.set(id, j);
      }
    }
    // IN_PROGRESS may arrive before the host mounts its staged reply.
    // Install the scoped rule now so the first asset never paints on its own.
    for (const [id, job] of previewsByTarget) {
      if (job.suppressNativeAssets && !job.messageKey.startsWith("stream:") &&
          !bubbles.some(b => b.messageId === id)) hiddenAssets.push(id);
    }
    const streamingCount = bubbles.filter(b => isStreamingBubble(b.element)).length;
    const previewRows: Parameters<typeof previews.sync>[0] = [];
    const liveFooters = new Set<string>();
    const liveFrames = new Set<Element>();
    for (const { messageId, element } of bubbles) {
      const state = states.get(messageId) ?? null;
      const blocks = blocksByBubble.get(element) ?? [];
      const streaming = isStreamingBubble(element);
      const swipe = hostSwipes.get(messageId);
      let job: PreviewJob | undefined;
      const matching = state?.eligible && (swipe === undefined || swipe === state.swipeIndex) ? state : undefined;
      if (streaming || !matching) {
        job = previewsByTarget.get(messageId);
        // Some hosts only provide a target id at completion. A pending turn
        // may follow exactly one streaming bubble in the same chat.
        if (!job && streaming && streamingCount === 1) {
          const pending = [...previewsByTarget.values()].filter(j => j.messageKey.startsWith("stream:"));
          if (pending.length === 1) job = pending[0];
        }
        if (!streaming && (element.getAttribute("data-part") === "user" ||
            swipe !== undefined && job && !job.messageKey.endsWith("@" + swipe))) job = undefined;
      } else {
        job = jobForMessage(renderJobs, matching);
        const published = publishedFrames(matching);
        if (published && (!job || app.isFinishedJob(job.jobId))) {
          const confirmed = !job || !job.previews?.some(p => p.imageId) ||
            job.previews.some(p => p.imageId && matching.slots.some(s => s.entries.some(e => e.imageId === p.imageId)));
          if (confirmed) {
            if (job) clearSettling(job.jobId);
            // Healthy persisted images don't need a preview layer. Keep the
            // asset rule, and repair only missing/undecoded display blocks.
            job = published;
          }
        }
      }
      if (job?.suppressNativeAssets && element.getAttribute("data-part") !== "user") hiddenAssets.push(messageId);
      // Listen for reading gestures before the first image can land.
      if (job && (job.previews?.length || streaming)) {
        const saved = job.jobId.startsWith("published:");
        if (!saved || previews.hasMessage(job) || job.previews?.some(p => !blocks.some(b =>
          b.attrs.imageId === p.imageId && b.image?.complete && b.image.naturalWidth > 0))) {
          previewRows.push({ bubble: element, job, blocks });
        }
      }
      if (state?.eligible && !streaming) {
        liveFooters.add(messageId);
        renderFooter(messageId, element, state, jobs);
      }
      for (const block of blocks) {
        liveFrames.add(block.frame);
        renderEdge(block, state, jobs);
        syncPuppet(block);
      }
    }
    islands.update(bubbles.filter(b => hiddenAssets.includes(b.messageId)).map(b => b.element));
    const css = nativeAssetStyle(hiddenAssets);
    if (assetCss !== css) {
      releaseAssetStyle?.();
      releaseAssetStyle = css ? ctx.dom.addStyle(css) : undefined;
      assetCss = css;
    }
    const released = pendingDisplay.releaseReady();
    previews.sync(previewRows, app.state.config?.runtime.chatImageWidthPercent ?? 70, released);
    pendingDisplay.sync(previewRows);
    for (const [id, wrapper] of footers) {
      if (!liveFooters.has(id) || !wrapper.isConnected) {
        uninject(wrapper);
        footers.delete(id);
      }
    }
    for (const [frame, wrapper] of edges) {
      if (!liveFrames.has(frame) || !frame.isConnected || wrapper.parentElement !== frame) {
        uninject(wrapper);
        edges.delete(frame);
      }
    }
    for (const frame of [...puppets.keys()]) if (!liveFrames.has(frame) || !frame.isConnected) dropPuppet(frame);
  }

  function renderFooter(messageId: string, bubble: Element, state: ChatMessageUiState, jobs: Record<string, GenerationJobSnapshot>): void {
    const { target, position } = footerTarget(bubble);
    let wrapper = footers.get(messageId);
    if (wrapper && (!wrapper.isConnected || !target.contains(wrapper))) {
      uninject(wrapper);
      wrapper = undefined;
    }
    if (!wrapper) {
      wrapper = inject(target, position);
      footers.set(messageId, wrapper);
    }
    // state.job may be the last FINISHED job (kept until dismissed): only a busy state supplies a running job.
    const job = jobForMessage(jobs, state) ?? (state.busy ? state.job : undefined);
    if (job && pendingFooter.has(state.messageKey) && jobs[job.jobId]) pendingFooter.delete(state.messageKey);
    const pending = pendingFooter.has(state.messageKey);
    render(<ChatFooter state={state} job={job} pending={pending} onAction={(action) => void onFooterAction(messageId, action)} />, wrapper);
  }

  function renderEdge(block: BakedBlock, state: ChatMessageUiState | null, jobs: Record<string, GenerationJobSnapshot>): void {
    let wrapper = edges.get(block.frame);
    if (wrapper && wrapper.parentElement !== block.frame) {
      uninject(wrapper);
      edges.delete(block.frame);
      wrapper = undefined;
    }
    if (!wrapper) {
      wrapper = inject(block.frame, "beforeend");
      edges.set(block.frame, wrapper);
    }
    const slot = state?.slots.find((s) => s.slotId === block.attrs.slotId);
    const slotRegenerating = [...regenJobs.values()].includes(block.attrs.slotId);
    // Per-slot spinner: single-slot jobs carry their slotId (contract GenerationJobSnapshot.slotId); jobs without it fall
    // back to the slot's `regenerating` flag from chatDom.getMessageStates.
    const regenRunning = state
      ? regenerateJobsForMessage(jobs, state.messageKey).some((job) => (job.slotId ? job.slotId === block.attrs.slotId : !!slot?.regenerating))
      : false;
    const busy = busySlots.has(block.attrs.slotId) || slotRegenerating || regenRunning;
    const messageBusy = !!state && (state.busy || !!jobForMessage(jobs, state));
    const attrs = block.attrs;
    render(<EdgeControls attrs={attrs} slot={slot} busy={busy} messageBusy={messageBusy} puppet={puppetButton(attrs.imageId)} onAction={(action) => void onEdgeAction(attrs.messageId, block, action)} />, wrapper);
  }

  /* ---------------- actions ---------------- */
  async function onFooterAction(messageId: string, action: FooterAction): Promise<void> {
    let state = states.get(messageId);
    if (!state || !chatId) {
      if (!chatId) runtime.notice({ tone: "warning", message: CHAT_ERROR_LABELS.noChat });
      return;
    }
    if (action === "generate") {
      // The host shows another swipe than the footer state (its refetch is still on the way): read it first, so the
      // job is not started for a swipe the user no longer sees.
      const swipe = hostSwipes.get(messageId);
      if (swipe !== undefined && swipe !== state.swipeIndex) {
        await fetchStates([messageId]);
        state = states.get(messageId);
        if (!state?.eligible || state.swipeIndex !== swipe || !chatId) return;
      }
      if (state.busy || pendingFooter.has(state.messageKey)) return;
      pendingFooter.set(state.messageKey, Date.now());
      schedule(0);
      try {
        await app.call("generation.start", { chatId, messageId: state.messageId, swipeIndex: state.swipeIndex, attemptKind: state.attempt });
      } catch (error) {
        pendingFooter.delete(state.messageKey);
        chatError(CHAT_ERROR_LABELS.generateFailed, error);
        schedule(0);
      }
      return;
    }
    if (action === "cancel") {
      const job = jobForMessage(app.state.generationJobs, state) ?? (state.busy ? state.job : undefined);
      pendingFooter.delete(state.messageKey);
      try {
        await app.call("generation.cancel", job ? { jobId: job.jobId } : { chatId, messageKey: state.messageKey });
      } catch (error) {
        chatError(CHAT_ERROR_LABELS.cancelFailed, error);
      }
      schedule(0);
      return;
    }
    // revision pager (allowed while busy, AM 174142)
    const { index, count } = revisionPosition(state);
    if (count < 2) return;
    const target = state.revisions[pagerStep(index, count, action === "revision-next" ? "next" : "previous")];
    if (!target) return;
    const bubble = footers.get(messageId)?.closest("[data-message-id]");
    const firstBlock = bubble && bakedBlocks(bubble)[0];
    if (firstBlock) previews.protect(firstBlock.block);
    supersede(messageId);
    states.set(messageId, { ...state, activeRevisionId: target.revisionId });
    schedule(0);
    try {
      await app.call("history.selectRevision", { chatId, messageKey: state.messageKey, revisionId: target.revisionId });
      void fetchStates([messageId]);
    } catch (error) {
      supersede(messageId);
      states.set(messageId, state);
      chatError(CHAT_ERROR_LABELS.revisionFailed, error);
      schedule(0);
    }
  }

  async function onEdgeAction(messageId: string, block: BakedBlock, action: EdgeAction): Promise<void> {
    const attrs = block.attrs;
    const targetChat = attrs.chatId || chatId;
    if (!targetChat) return;
    const state = states.get(messageId) ?? null;
    if (action === "animate") {
      await onAnimate(attrs.imageId);
      return;
    }
    if (action === "regenerate") {
      if (busySlots.has(attrs.slotId)) return;
      busySlots.add(attrs.slotId);
      schedule(0);
      try {
        const { jobId } = await app.call("generation.regenerateSlot", { chatId: targetChat, messageKey: attrs.messageKey, slotId: attrs.slotId, ...(attrs.entryId ? { entryId: attrs.entryId } : {}) });
        // A job that failed fast may have finished before this answer: its spinner would never stop.
        if (!app.isFinishedJob(jobId)) regenJobs.set(jobId, attrs.slotId);
      } catch (error) {
        chatError(CHAT_ERROR_LABELS.regenerateFailed, error);
      } finally {
        busySlots.delete(attrs.slotId);
        schedule(0);
      }
      return;
    }
    const slot = state?.slots.find((s) => s.slotId === attrs.slotId);
    if (!slot || slot.entries.length < 2) return;
    const current = slot.entries.findIndex((entry) => entry.entryId === (attrs.entryId || slot.selectedEntryId));
    const next = slot.entries[pagerStep(Math.max(0, current), slot.entries.length, action === "history-next" ? "next" : "previous")];
    if (!next || busySlots.has(attrs.slotId)) return;
    previews.protect(block.block);
    busySlots.add(attrs.slotId);
    schedule(0);
    try {
      await app.call("history.selectEntry", { chatId: targetChat, slotId: attrs.slotId, entryId: next.entryId });
      await fetchStates([messageId]);
    } catch (error) {
      chatError(CHAT_ERROR_LABELS.historyFailed, error);
    } finally {
      busySlots.delete(attrs.slotId);
      schedule(0);
    }
  }

  /** First click rigs the image (one analysis-model call) and turns it on; later clicks toggle the stored rig. */
  async function onAnimate(imageId: string): Promise<void> {
    if (!imageId || rigging.has(imageId)) return;
    const state = puppetStates.get(imageId) ?? null;
    if (state?.status === "ready") {
      const enabled = !state.enabled;
      puppetStates.set(imageId, { ...state, enabled });
      schedule(0);
      try {
        puppetStates.set(imageId, (await app.call("puppet.setEnabled", { imageId, enabled })).state);
      } catch (error) {
        puppetStates.set(imageId, state);
        chatError(PUPPET_LABELS.toggleFailed, error);
      } finally {
        schedule(0);
      }
      return;
    }
    rigging.add(imageId);
    schedule(0);
    try {
      const { state: next } = await app.call("puppet.rig", { imageId }, { timeoutMs: 300_000 });
      puppetStates.set(imageId, next);
      if (next.status === "failed") runtime.notice({ tone: "warning", message: PUPPET_LABELS.failedTitle, detail: next.failure?.message ?? "" });
    } catch (error) {
      chatError(PUPPET_LABELS.rigFailed, error);
    } finally {
      rigging.delete(imageId);
      schedule(0);
    }
  }

  async function onToastCommand(toast: Pick<RuntimeToastModel, "key" | "jobId" | "kind">, command: ToastCommand): Promise<void> {
    const jobId = toast.jobId;
    if (command === "dismiss") {
      runtime.dismiss(toast.key);
      if (jobId && toast.kind !== "notice") app.call("generation.dismiss", { jobId }).catch(() => undefined);
      return;
    }
    if (!jobId) return;
    if (command !== "cancel") {
      if (restarting.has(jobId)) return;
      restarting.add(jobId);
    }
    try {
      if (command === "cancel") await app.call("generation.cancel", { jobId });
      // The failed toast (error details, Retry) stays until the new run is accepted.
      else if (command === "retry") {
        await app.call("generation.retry", { jobId });
        runtime.dismiss(toast.key);
      } else if (command === "restart") {
        await app.call("generation.restart", { jobId });
        runtime.dismiss(toast.key);
      }
    } catch (error) {
      chatError(command === "cancel" ? CHAT_ERROR_LABELS.cancelFailed : CHAT_ERROR_LABELS.generateFailed, error);
    } finally {
      if (command !== "cancel") restarting.delete(jobId);
    }
  }

  /* ---------------- zoom on image click ---------------- */
  const onClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const hit = findBakedImage(event);
    if (!hit) return;
    const targetChat = hit.attrs.chatId || chatId || options.getActiveChatId();
    if (!targetChat) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    options.openZoom({ chatId: targetChat, slotId: hit.attrs.slotId, entryId: hit.attrs.entryId || undefined, messageKey: hit.attrs.messageKey });
  };
  win.addEventListener("click", onClick, true);
  disposers.push(() => win.removeEventListener("click", onClick, true));

  /* ---------------- events ---------------- */
  const client = app.client;
  disposers.push(client.on("chatData.changed", ({ chatId: changed, messageKeys }) => {
    if (changed !== chatId) return;
    const ids = messageKeys.length ? [...new Set(messageKeys.map(messageIdOfHistoryKey))].filter((id) => states.has(id)) : [...states.keys()];
    void fetchStates(ids.length ? ids : [...states.keys()]);
  }));
  disposers.push(client.on("generation.progress", (job) => {
    if (departed.has(job.jobId) || app.isFinishedJob(job.jobId)) return;
    // The first stream can arrive before the initial deferred DOM pass
    // (also when resuming an already-open chat).
    if (job.chatId !== chatId && job.chatId === options.getActiveChatId()) reconcile();
    if (job.chatId === chatId && job.slotId && job.phase === "committing") {
      const bubble = footers.get(messageIdOfHistoryKey(job.messageKey))?.closest("[data-message-id]");
      const target = bubble && bakedBlocks(bubble).find((block) => block.attrs.slotId === job.slotId);
      if (target) previews.protect(target.block);
    }
    // The final RPC and the host's markdown re-render can arrive in either order.
    // Bridge that gap with the card's visibility and any completed frames.
    if (job.chatId === chatId && job.status === "running" && !job.slotId &&
        (job.suppressNativeAssets || job.previews?.some(p => p.imageId) || job.attemptKind === "automatic" || settling.has(job.jobId))) {
      remember(job);
    } else if (job.status !== "success" && job.status !== "partial" && job.status !== "queued") clearSettling(job.jobId);
    runtime.trackJob(job);
    if (job.suppressNativeAssets && job.phase === "waiting-chat") reconcile();
    else if (job.previews?.some(p => p.imageId)) schedule(0);
    else schedule();
  }));
  disposers.push(client.on("generation.finished", (payload) => {
    if ((payload.result === "completed" || payload.result === "presentation-deferred") && settling.has(payload.jobId)) {
      clearTimeout(settlingTimers.get(payload.jobId));
      settlingTimers.set(payload.jobId, setTimeout(() => { clearSettling(payload.jobId); schedule(0); }, 120_000));
    } else {
      clearSettling(payload.jobId);
      // A final job can be refused before its first running event. In
      // that case it never adopted the completed stream's snapshots.
      if (!payload.jobId.startsWith("stream:") && payload.result !== "completed") {
        for (const [id, job] of settling) {
          if (id.startsWith("stream:") && app.isFinishedJob(id) && job.chatId === payload.chatId &&
              historyIdOfKey(job.messageKey) === historyIdOfKey(payload.messageKey)) clearSettling(id);
        }
      }
    }
    runtime.finish(payload, regenJobs.has(payload.jobId) ? "regenerate" : "initial");
    regenJobs.delete(payload.jobId);
    for (const [key] of pendingFooter) if (historyIdOfKey(key) === historyIdOfKey(payload.messageKey)) pendingFooter.delete(key);
    if (payload.result === "failed" && payload.error && (payload.error.detailCode === "NOVELAI_API_KEY_REQUIRED" || payload.error.code === "permission-denied")) {
      runtime.pushError({ id: `generation:${payload.jobId}`, jobId: payload.jobId, title: errorDialogTitle(payload.error, ERROR_DIALOG_LABELS), message: payload.error.message || ERROR_DIALOG_LABELS.requestIncomplete });
    }
    if (payload.chatId === chatId) {
      const id = messageIdOfHistoryKey(payload.messageKey);
      if (!id.startsWith("stream:")) void fetchStates([id]);
    }
    schedule();
  }));
  disposers.push(client.on("error", ({ error, context }) => {
    recentErrors.set(error.message, Date.now());
    runtime.pushError({ id: `error:${error.detailCode ?? error.code}:${error.message}`.slice(0, 200), title: errorDialogTitle(error, ERROR_DIALOG_LABELS, context), message: error.message || ERROR_DIALOG_LABELS.defaultMessage });
  }));
  disposers.push(app.onNotice((notice) => {
    if (runtime.overlayOpen || isOverlayOpen()) return;
    const recent = [...recentErrors.entries()].some(([message, at]) => Date.now() - at < 2000 && notice.message.includes(message));
    if (recent) return;
    runtime.notice({ tone: notice.tone, message: notice.message, key: notice.key });
  }));
  // Live image width (AM `wbt`): baked blocks read `--ii-am-chat-image-width`; set it only after the width
  // setting changes in this session (blocks baked earlier carry the old percent inline).
  let widthPercent = app.state.config?.runtime.chatImageWidthPercent ?? null;
  let removeWidthStyle: (() => void) | null = null;
  const syncWidth = () => {
    const next = app.state.config?.runtime.chatImageWidthPercent ?? null;
    if (next === null || next === widthPercent) return;
    const changed = widthPercent !== null;
    widthPercent = next;
    if (!changed) return;
    removeWidthStyle?.();
    removeWidthStyle = ctx.dom.addStyle(`[${"data-inlay-illustrator"}="true"]{${CHAT_IMAGE_WIDTH_VAR}:${Math.min(100, Math.max(30, Math.round(next)))}%}`);
  };
  disposers.push(() => removeWidthStyle?.());
  let lastJobs = app.state.generationJobs;
  let lastSettings = app.state.chatImageGeneration;
  let lastResync = app.state.resyncCount;
  disposers.push(app.store.subscribe(() => {
    syncWidth();
    const s = app.state;
    // After a disconnect (AppController.resync) every shown message state is re-read: its events may have been lost.
    if (s.resyncCount !== lastResync) {
      lastResync = s.resyncCount;
      for (const id of settling.keys()) clearSettling(id);
      // A regeneration that left the job list ended meanwhile (its generation.finished was lost): stop its spinner.
      for (const jobId of [...regenJobs.keys()]) if (!s.generationJobs[jobId]) regenJobs.delete(jobId);
      void fetchStates([...new Set([...states.keys(), ...listBubbles().map((b) => b.messageId)])]);
    }
    if (s.generationJobs !== lastJobs || s.chatImageGeneration !== lastSettings) {
      lastJobs = s.generationJobs;
      lastSettings = s.chatImageGeneration;
      schedule();
    }
  }));

  const hostEvents = ctx.events as unknown as { on?: (name: string, handler: (payload: unknown) => void) => () => void } | undefined;
  const onHost = (name: string, handler: (payload: unknown) => void) => {
    try {
      const off = hostEvents?.on?.(name, handler);
      if (typeof off === "function") disposers.push(off);
    } catch {
      // optional host event
    }
  };
  onHost("CHAT_SWITCHED", () => schedule(0));
  onHost("GENERATION_STARTED", () => {
    for (const [id, job] of settling) if (id.startsWith("stream:") && job.chatId === chatId) clearSettling(id);
    schedule(0);
  });
  for (const name of ["MESSAGE_SWIPED", "MESSAGE_EDITED", "MESSAGE_DELETED", "SWIPE_EDITED", "CHARACTER_MESSAGE_RENDERED"]) {
    onHost(name, (payload) => {
      const origin = (payload as { chatId?: string } | null)?.chatId;
      if (origin && origin !== chatId) return;
      const id = payloadMessageId(payload);
      const swipe = (payload as { message?: { swipe_id?: unknown } } | null)?.message?.swipe_id;
      if (id && typeof swipe === "number") hostSwipes.set(id, swipe);
      const action = (payload as { action?: unknown } | null)?.action;
      const updating = name === "MESSAGE_SWIPED" && action === "updated";
      if (id && ((name === "MESSAGE_SWIPED" && !updating) || name === "MESSAGE_DELETED")) {
        for (const job of [...Object.values(app.state.generationJobs), ...settling.values()]) {
          if (job.chatId !== chatId || messageIdOfHistoryKey(job.messageKey) !== id || job.attemptKind !== "automatic") continue;
          if (name === "MESSAGE_SWIPED" && action !== "deleted" && typeof swipe === "number" &&
              job.messageKey.endsWith("@" + swipe)) continue;
          clearSettling(job.jobId);
          departed.add(job.jobId);
          if (departed.size > 64) departed.delete(departed.values().next().value!);
        }
      }
      if (id && states.has(id)) void fetchStates([id]);
      if (name === "MESSAGE_SWIPED" || name === "MESSAGE_DELETED") schedule(0);
      else schedule();
    });
  }
  for (const name of ["GENERATION_ENDED", "MESSAGE_SENT", "GENERATION_STOPPED"]) {
    onHost(name, (payload) => {
      // A non-staged host can identify the message only at GENERATION_ENDED.
      // Bind that exact generation before the streaming attribute disappears.
      if (name === "GENERATION_ENDED") {
        const event = payload as { generationId?: string; chatId?: string; error?: unknown;
          generationType?: string; message?: { swipe_id?: number } } | undefined;
        const id = payloadMessageId(payload);
        const job = event?.generationId && settling.get("stream:" + event.generationId);
        if (id && job && event?.chatId === chatId && !event.error && job.chatId === chatId &&
            job.messageKey === "stream:" + event.generationId) {
          const swipe = event.message?.swipe_id ?? hostSwipes.get(id) ??
            (event.generationType === "normal" ? 0 : states.get(id)?.swipeIndex);
          if (swipe !== undefined && Number.isSafeInteger(swipe) && swipe >= 0) {
            settling.set(job.jobId, { ...job, messageKey: "illustration:" + id + "@" + swipe });
            reconcile();
          }
        }
      }
      // A finished reply may become eligible; drop "no footer" answers so they are asked again.
      for (const [id, state] of states) if (state === null) states.delete(id);
      schedule(150);
    });
  }

  const onBakedLoad = (event: Event) => {
    const image = event.target as Element | null;
    if (image?.closest?.('[data-inlay-illustrator="true"]') && !image.closest("[data-ii-preview]")) schedule(0);
  };
  doc.addEventListener("load", onBakedLoad, true);
  disposers.push(() => doc.removeEventListener("load", onBakedLoad, true));
  const ObserverCtor = (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver;
  if (ObserverCtor) {
    const observer = new ObserverCtor((mutations) => {
      // Host markdown can replace the whole response every token. Reattach
      // before the next paint instead of showing 60 ms of collapsed content.
      if (previews.detached() || mutations.some(m => m.attributeName === "data-display-pending" ||
          (m.removedNodes.length && [...m.removedNodes].some(n => n.nodeType === 1 &&
            ((n as Element).matches('[data-inlay-illustrator],img[src*="/api/v1/image-gen/results/"]') ||
              (n as Element).querySelector("[data-inlay-illustrator]")))) ||
          m.attributeName === "data-message-streaming" || m.attributeName === "data-message-row-measuring" ||
          (assetCss && [...m.addedNodes].some(n => n.nodeType === 1 &&
            ((n as Element).matches("[data-lumiverse-html-island]") || (n as Element).querySelector("[data-lumiverse-html-island]")))))) {
        reconcile();
        return;
      }
      for (const mutation of mutations) {
        const target = mutation.target as Element;
        const own = typeof target.closest === "function" ? target.closest(`[${WRAPPER_ATTR}]`) : null;
        if (!own) {
          schedule();
          return;
        }
      }
    });
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state", "data-part", "data-message-id", "data-display-pending", "data-message-streaming", "data-message-row-measuring", "src"] });
    disposers.push(() => observer.disconnect());
  }

  schedule(0);

  return {
    runtime,
    refresh: () => fetchStates([...new Set([...states.keys(), ...listBubbles().map((b) => b.messageId)])]),
    reconcileNow: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      reconcile();
    },
    stateOf: (messageId) => states.get(messageId),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (timer) clearTimeout(timer);
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      for (const wrapper of footers.values()) uninject(wrapper);
      for (const wrapper of edges.values()) uninject(wrapper);
      for (const frame of [...puppets.keys()]) dropPuppet(frame);
      puppetRenderer?.destroy();
      footers.clear();
      edges.clear();
      render(null, hostRoot);
      hostRoot.remove();
    }
  };
}
