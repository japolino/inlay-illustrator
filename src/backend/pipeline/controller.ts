/**
 * Chat illustration pipeline controller (AM `hPt` 171771-174545 + E1t glue, spec/pipeline.md §1, §4, §5).
 *
 * - Triggers: GENERATION_ENDED (normal / swipe / regenerate, when `autoGenerationEnabled`), manual start / reroll / retry
 *   / restart, single-slot regeneration, AI prompt edit (revision run).
 * - Jobs: one message job per illustration message (AM `y`), one regeneration per slot (AM `$bt` lock), AbortController
 *   per job, auto retry loop (AM `ur` 173361), snapshots + `generation.progress` / `generation.finished` events.
 * - Job flow (AM `Or` 173414-173904): paragraph slots -> plan -> engine run -> plan revision -> ONE chat data write
 *   (plan + History `commitRevision` + store fold + deferred continuity) -> publish (re-bake the message swipe).
 *   Asset Maid published first and committed History after; the port commits first because the bake is derived from
 *   the persisted History and is idempotent, so a failed publish is simply retried.
 * - History / zoom / chat state / chat DOM operations used by rpc/handlers/chat.ts.
 */
import type { InterceptorContextDTO, InterceptorResultDTO, LlmMessageDTO } from "lumiverse-spindle-types";
import {
  appendGeneratedEntry,
  chatKeyForChat,
  createGeneratedAssetName,
  deleteGeneratedEntry,
  fixedCountPolicy,
  illustrationMessageKey,
  imageIdFromResultUrl,
  imageResultUrl,
  jsonClone,
  listRevisionSlots,
  mutateHistoryTree,
  nextIllustrationAttempt,
  parseHistoryMessageId,
  promptCodecForProvider,
  reconcilePlanWithTree,
  resolveEffectiveConfig,
  effectiveAnalysisExecution,
  resolveHistorySlot,
  rpcError,
  toHistoryMessageId,
  listNovelAIArtists,
  resolveFormCollection,
  resolvePersonaForms,
  type AiPromptEditProposal,
  type AiPromptEditRequest,
  type AssetCleanupResult,
  type AttemptKind,
  type ChatDataDocument,
  type ChatImageGenerationSettings,
  type ChatMessageUiState,
  type CountPolicy,
  type GenerationJobSnapshot,
  type GenerationRetryError,
  type GenerationPhase,
  type GenerationResultKind,
  type HistoryEntry,
  type HistoryTree,
  type IllustrationPlan,
  type IllustrationPlanRevision,
  type InlayConfig,
  type JobStatus,
  type MessageTarget,
  type RegenerationOverrides,
  type RpcError,
  type SlotDeletionPreview,
  type ZoomDetails,
  type ZoomPromptSection,
} from "../../shared/contract/index.js";
import { resolveImageSize } from "../../engine/compose/index.js";
// AM 0.9.90 retry error record (`dj`, was 0.9.89.5 `FC`) and the 20-entry append (`JG`, was `LH`).
import { appendRetryError, retryErrorRecord } from "../../engine/compose/batch.js";
import { resolveFixedRating, stripPromptTags } from "../../engine/compose/rating.js";
import { fail, isAbortLike, RpcFailure, toRpcError } from "../rpc/errors.js";
import type { BackendModules } from "../rpc/types.js";
import type { BackendServices, ChatInfo } from "../services/types.js";
import {
  bakeSelection,
  commitPlanToTree,
  distinctSlotCount,
  ensurePlan,
  expectedSlotCount,
  findPlan,
  mergeEntries,
  messageUiState,
  parentRevisionFor,
  storePlanAndTree,
} from "./chat-data.js";
import type { EnginePort } from "./engine-port.js";
import {
  engineProviderFor,
  generateMessageIllustrations,
  isRegenerableEngineProvider,
  isCancellation,
  nativeDetectorsFor,
  speakingCharacterId,
  type GenerateMessageResult,
  type GenerationRecord,
  type RevisionInput,
} from "./generate.js";
import { HostGenerationTracker, isIllustratableMessage, loadMessages, swipeContent, writeSwipeContent, type ChatMessageView } from "./host-chat.js";
import { formatLabel, labelError, phaseProgress, PIPELINE_TEXT, streamingPreviewProgress, type Label } from "./labels.js";
import { bakeMessage, cleanMessageContent, messageSlots, simultaneousStory, stripForInterceptor, type InterceptorMessage } from "./markup.js";
import { createChatAnalysisManager, type ActiveChatAnalysisTurn, type SettleReplyResult, type StoredChatAnalysisContinuation } from "./chat-analysis.js";
import { emptySidecar, pruneSidecar, readSidecar, sidecarPath, updateSidecar, type PipelineSidecar } from "./records.js";
import { selectionSummaryOf } from "./selection-summary.js";
import { readLayout, readLayoutEdit } from "../../shared/scene-layout.js";
import { readSceneReference } from "./scene-reference.js";

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const str = (v: unknown): string => (v == null ? "" : String(v).trim());
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/** AM `$5` 171236 streaming retry delays, then every 2 s. */
const PUBLISH_RETRY_DELAYS = [120, 400, 1000, 2000];
const PUBLISH_MAX_ATTEMPTS = 40;
const MAX_RETAINED_JOBS = 64;
const MAX_SETTINGS_SNAPSHOTS = 16;
/** AM auto-retry delay between attempts (`ur` 173382). */
const AUTO_RETRY_DELAY_MS = 100;
/** Automatic runs and auto-retries wait up to this long for a generation streaming in the chat to end. */
const STREAM_WAIT_MAX_MS = 5 * 60_000;
const STREAM_WAIT_POLL_MS = 250;
/** Host generation types that start automatic illustration (Lumiverse: normal, swipe, regenerate; not continue/impersonate/quiet). */
const AUTO_GENERATION_TYPES = new Set(["", "normal", "swipe", "regenerate"]);

const WEIGHT_OPEN = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)::/u;
/** Comma tags of a prompt with their offsets. The key drops weights, case and spacing, so it survives the core's prompt cleanup. */
const promptTags = (text: string) =>
  [...text.matchAll(/[^,\n]+/gu)].flatMap((m) => {
    const body = m[0].trim();
    if (!body) return [];
    const start = m.index + m[0].length - m[0].trimStart().length;
    return [{ start, end: start + body.length, body, key: body.replace(WEIGHT_OPEN, "").replace(/\s*::$/u, "").replace(/\s+/gu, " ").trim().toLowerCase() }];
  });

/**
 * Where `segment` (an artist prompt) sits in a saved prompt. Exact text first; otherwise the longest run of the
 * segment's tags, because the core rewrites the prompt it sends: whitespace and newlines collapse, a weight group
 * can split off its first tag, and a duplicate or conflicting tag can drop out. Null when under half the tags match.
 */
export function findPromptSegment(text: string, segment: string): { start: number; end: number } | null {
  const exact = text.indexOf(segment);
  if (exact >= 0) return { start: exact, end: exact + segment.length };
  const wanted = new Set(promptTags(segment).map((t) => t.key).filter(Boolean));
  if (!wanted.size) return null;
  const tags = promptTags(text);
  let best: { from: number; to: number; hits: number } | null = null;
  for (let i = 0; i < tags.length; i += 1) {
    if (!wanted.has(tags[i]!.key)) continue;
    const hit = new Set<string>();
    let to = i;
    let gap = 0;
    for (let j = i; j < tags.length && gap <= 1; j += 1) {
      const key = tags[j]!.key;
      if (!key) continue;
      if (wanted.has(key)) {
        hit.add(key);
        to = j;
        gap = 0;
      } else gap += 1;
    }
    if (!best || hit.size > best.hits) best = { from: i, to, hits: hit.size };
  }
  if (!best || best.hits * 2 < wanted.size) return null;
  // A weight split off the segment's first tag ("1.2::, artist:x ::") belongs to the segment.
  let from = best.from;
  while (from > 0 && WEIGHT_OPEN.test(tags[from - 1]!.body) && !tags[from - 1]!.key) from -= 1;
  return { start: tags[from]!.start, end: tags[best.to]!.end };
}

export interface ChatPipeline {
  handleGenerationEnded(payload: unknown): Promise<void>;
  handleHostEvent(event: string, payload: unknown): Promise<void>;
  stripForInterceptor<T extends InterceptorMessage>(messages: readonly T[]): T[];
  interceptRequest(messages: LlmMessageDTO[], context?: InterceptorContextDTO): Promise<LlmMessageDTO[] | InterceptorResultDTO>;
  syncDisplayRegex(enabled?: boolean): Promise<void>;
  recover(): Promise<void>;
  dispose(): void;

  /* generation.* */
  start(params: MessageTarget & { attemptKind?: "initial" | "retry" | "reroll"; countPolicy?: CountPolicy }): Promise<{ jobId: string; messageKey: string }>;
  cancel(params: { jobId?: string; chatId?: string; messageKey?: string }): void;
  retry(jobId: string): Promise<{ jobId: string }>;
  restart(jobId: string): Promise<{ jobId: string }>;
  dismiss(jobId: string): void;
  listActive(chatId?: string): GenerationJobSnapshot[];
  regenerateSlot(params: { chatId: string; messageKey: string; slotId: string; entryId?: string; overrides?: RegenerationOverrides }): Promise<{ jobId: string }>;

  /* history.* */
  getHistory(chatId: string, messageKeys?: string[]): Promise<{ tree: HistoryTree; plans: Record<string, IllustrationPlan> }>;
  selectEntry(chatId: string, slotId: string, entryId: string): Promise<void>;
  selectRevision(chatId: string, messageKey: string, revisionId: string): Promise<void>;
  deleteEntry(chatId: string, entryId: string): Promise<{ fallbackEntryId: string | null; cleanup: AssetCleanupResult[] }>;
  prepareSlotDeletion(chatId: string, messageKey: string, slotId: string): Promise<SlotDeletionPreview>;
  deleteSlot(previewToken: string): Promise<{ cleanup: AssetCleanupResult[]; cleanupId: string; projectionWarning?: string }>;
  retryCleanup(cleanupId: string): Promise<{ cleanup: AssetCleanupResult[] }>;

  /* zoom.* */
  getZoomDetails(chatId: string, slotId: string, entryId?: string): Promise<ZoomDetails>;
  saveDraft(chatId: string, slotId: string, overrides: RegenerationOverrides): Promise<ZoomDetails>;
  clearDraft(chatId: string, slotId: string, part: "prompts" | "coordinates" | "all"): Promise<ZoomDetails>;
  importViewed(chatId: string, slotId: string, entryId: string, what: "prompts" | "seed"): Promise<ZoomDetails>;
  requestAiPromptEdit(chatId: string, slotId: string, entryId: string, request: AiPromptEditRequest): Promise<AiPromptEditProposal>;
  applyAiPromptEdit(chatId: string, slotId: string, proposalId: string): Promise<{ jobId: string }>;

  /* chatDom.* */
  getMessageStates(chatId: string, messageIds?: string[]): Promise<{ messages: ChatMessageUiState[] }>;

  /** Re-bake one message from its History (publish). */
  publish(chatId: string, messageKey: string): Promise<PublishResult>;
}

export type PublishResult = "published" | "missing" | "streaming";

interface JobRecord {
  snapshot: GenerationJobSnapshot;
  target: MessageTarget;
  planKey: string;
  kind: "message" | "regenerate" | "revision";
  controller: AbortController;
  slotId?: string;
  /** Re-run inputs (retry / restart). */
  regenerate?: { entryId?: string; overrides?: RegenerationOverrides };
  revision?: RevisionInput;
  /** Failed attempts: whole-run auto retries (AM `fail` 115606, stage "분석·생성") and the current engine run. */
  retryErrors?: { run: readonly GenerationRetryError[]; engine: readonly GenerationRetryError[] };
  done: Promise<void>;
  dismissed?: boolean;
  /** Settings and split revision of the job's run: Retry / Restart still work after the message's retry memory was evicted. */
  retryFrom?: { settings: ChatImageGenerationSettings; splitRevisionId?: string; analysisConfig?: unknown };
}

/**
 * Retry memory of one message, kept and evicted as a unit (<= 16): AM `ee` chat image settings snapshot, `z` split
 * analysis revision, `_` analyzer completed in a failed run (the retry keeps the count policy).
 */
interface RetryMemory {
  settings?: ChatImageGenerationSettings;
  splitRevisionId?: string;
  analyzerCompleted?: boolean;
  /** The run's analyzer preparation snapshot (AM `zt.prepareAnalysis`), reused by Retry and Restart. */
  analysisConfig?: unknown;
}

interface CleanupRecord {
  chatId: string;
  imageIds: Array<{ assetName: string; imageId: string }>;
}

interface DeletionPreviewRecord {
  chatId: string;
  messageKey: string;
  slotId: string;
  revisionId: string;
  slotIndex: number;
  membership: string;
  createdAt: number;
}

interface ProposalRecord {
  chatId: string;
  slotId: string;
  entryId: string;
  request: AiPromptEditRequest;
  createdAt: number;
}

export interface ControllerOptions {
  /** Clock / ids for tests. */
  now?: () => number;
  /** Feature modules (analysis: outfit image generator for free outfit generation). */
  getModules?: () => BackendModules;
  /** Background re-publish of a streaming message (tests): delays per attempt (last one repeats) and the attempt limit. */
  publishRetry?: { delaysMs?: readonly number[]; maxAttempts?: number };
}

export function createChatPipelineController(services: BackendServices, engine: EnginePort, options: ControllerOptions = {}): ChatPipeline {
  const now = options.now ?? (() => Date.now());
  // A generation older than the longest stream wait counts as ended (a lost end event must not block the chat forever).
  const tracker = new HostGenerationTracker({ now, maxAgeMs: STREAM_WAIT_MAX_MS });
  const publishDelays = options.publishRetry?.delaysMs?.length ? options.publishRetry.delaysMs : PUBLISH_RETRY_DELAYS;
  const publishMaxAttempts = options.publishRetry?.maxAttempts ?? PUBLISH_MAX_ATTEMPTS;
  const jobs = new Map<string, JobRecord>();
  /** chatId \0 planKey -> running message job. */
  const messageJobs = new Map<string, JobRecord>();
  /** chatId \0 slotId -> running regeneration. */
  const slotJobs = new Map<string, JobRecord>();
  /** chatId \0 planKey -> retry memory (AM `ee` / `z` / `_`, <= 16), dropped when the message's run completes. */
  const retryMemory = new Map<string, RetryMemory>();
  const publishChains = new Map<string, Promise<unknown>>();
  /** chatId \0 planKey -> the one pending background re-publish: its timer and the attempt it runs as. */
  const publishRetries = new Map<string, { timer: ReturnType<typeof setTimeout>; attempt: number }>();
  /** chatId -> plan keys whose background re-publish gave up; published again when a host generation of the chat ends. */
  const stalePublishes = new Map<string, Set<string>>();
  const previews = new Map<string, DeletionPreviewRecord>();
  const deletionLocks = new Set<string>();
  const cleanups = new Map<string, CleanupRecord>();
  const proposals = new Map<string, ProposalRecord>();
  const lastErrors = new Map<string, RpcError>();
  const replayOutfits = new Map<string, Map<string, unknown>>();
  let disposed = false;
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}:${now().toString(36)}:${(++seq).toString(36)}`;
  const k = (chatId: string, key: string) => `${chatId}\u0000${key}`;

  /* ---------------------------------------------------------------- events / snapshots */

  const emitProgress = (job: JobRecord) => services.events.emit("generation.progress", jsonClone(job.snapshot));
  const emitChanged = (chatId: string, messageKeys: string[]) => services.events.emit("chatData.changed", { chatId, messageKeys: [...new Set(messageKeys)] });
  const log = (level: "info" | "warn" | "error", message: string, details?: unknown) => {
    try {
      services.log.append(level, "pipeline", message, details);
    } catch {
      /* logging never fails a job */
    }
  };

  const retainJobs = () => {
    if (jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [id, job] of jobs) {
      if (jobs.size <= MAX_RETAINED_JOBS) break;
      if (job.snapshot.status !== "queued" && job.snapshot.status !== "running") jobs.delete(id);
    }
  };

  const createJob = (input: { target: MessageTarget; planKey: string; kind: JobRecord["kind"]; attemptKind: AttemptKind; slotId?: string; requestedCount?: number }): JobRecord => {
    const jobId = nextId("job");
    const job: JobRecord = {
      snapshot: {
        jobId,
        chatId: input.target.chatId,
        messageKey: input.planKey,
        attemptKind: input.attemptKind,
        status: "queued",
        phase: "planned",
        progress: phaseProgress("queued", { regenerate: input.kind !== "message" }),
        requestedCount: input.requestedCount ?? 1,
        completedSlots: 0,
        failedSlots: 0,
        canRetry: false,
        canRestart: false,
        ...(input.slotId ? { slotId: input.slotId } : {}),
      },
      target: input.target,
      planKey: input.planKey,
      kind: input.kind,
      controller: new AbortController(),
      ...(input.slotId ? { slotId: input.slotId } : {}),
      done: Promise.resolve(),
    };
    jobs.set(jobId, job);
    retainJobs();
    return job;
  };

  const setPhase = (job: JobRecord, phase: GenerationPhase, detail: Parameters<typeof phaseProgress>[1] = {}) => {
    job.snapshot.status = "running";
    job.snapshot.phase = phase;
    job.snapshot.progress = phaseProgress(phase, { ...detail, regenerate: job.kind !== "message" });
    emitProgress(job);
  };

  const setRetryErrors = (job: JobRecord, patch: Partial<NonNullable<JobRecord["retryErrors"]>>) => {
    const next = { run: [], engine: [], ...job.retryErrors, ...patch };
    job.retryErrors = next;
    const list = [...next.run, ...next.engine].slice(-20);
    if (list.length) job.snapshot.retryErrors = list;
    else delete job.snapshot.retryErrors;
  };

  const finishJob = (job: JobRecord, result: GenerationResultKind, status: JobStatus, error?: RpcError) => {
    const key = k(job.target.chatId, job.planKey);
    job.snapshot.status = status;
    delete job.snapshot.previews;
    job.snapshot.progress = phaseProgress(result === "completed" ? "completed" : result === "cancelled" ? "cancelled" : "failed");
    job.snapshot.canRetry = status === "error" || status === "partial";
    // A job that never reached its run (blocked) restarts from the message's memory; either way the job keeps what it
    // advertises, so Restart still works after the memory is evicted.
    const memory = retryMemory.get(key);
    if (job.kind === "message" && !job.retryFrom && memory?.settings)
      job.retryFrom = { settings: memory.settings, ...(memory.splitRevisionId ? { splitRevisionId: memory.splitRevisionId } : {}) };
    job.snapshot.canRestart = job.snapshot.canRetry && job.kind === "message" && job.retryFrom?.settings.analysisMode === "split";
    if (error) job.snapshot.error = error;
    else delete job.snapshot.error;
    // A blocked run (busy, message missing) never touched the message: its error is the toast's, not the message's.
    if (error && result !== "blocked") lastErrors.set(key, error);
    else if (result === "completed") lastErrors.delete(key);
    emitProgress(job);
    log(result === "failed" || result === "blocked" ? "warn" : "info", `Illustration ${job.kind} ${result}: ${job.planKey}`, {
      jobId: job.snapshot.jobId,
      chatId: job.target.chatId,
      attemptKind: job.snapshot.attemptKind,
      ...(error ? { error } : {}),
    });
    services.events.emit("generation.finished", { jobId: job.snapshot.jobId, chatId: job.target.chatId, messageKey: job.planKey, result, ...(error ? { error } : {}) });
  };

  /* ---------------------------------------------------------------- host / data access */

  const getChat = async (chatId: string): Promise<ChatInfo> => services.sources.getChat(chatId);

  const findMessage = (messages: ChatMessageView[], messageId: string) => {
    const index = messages.findIndex((m) => m.id === messageId);
    return { index, view: index >= 0 ? messages[index] : undefined };
  };

  /** AM `Ze` 169476: the target message and swipe must still exist. */
  const targetGuard = (target: MessageTarget, source?: string, sameStory?: (clean: string) => boolean) => async () => {
    const messages = await loadMessages(services.host, target.chatId);
    const { view } = findMessage(messages, target.messageId);
    const content = view ? swipeContent(view, target.swipeIndex) : null;
    // Changing a selection only replaces our baked markup. A prose edit invalidates all planned gaps.
    if (source !== undefined && content !== null) {
      const clean = cleanMessageContent(content);
      if (clean !== source && !sameStory?.(clean)) throw new DOMException("Message edited", "AbortError");
    }
    if (content === null) throw Object.assign(new Error(PIPELINE_TEXT.targetChanged.en), { name: "ChatResponseTargetChangedError", retryable: false });
  };

  const nativeVisibility = async (config: InlayConfig, characterId: string) => {
    const document = await services.storage.loadCharacterDocument(characterId);
    return { visibility: resolveEffectiveConfig(config, { characterId, document }).nativeAssetVisibility, document };
  };

  /* ---------------------------------------------------------------- publish (AM `ce` 172533, `ye`/`xe` retries) */

  // An auxiliary card can finish after the illustration job. Only the just
  // committed swipe and revision are eligible for a card-only re-projection.
  // Never regenerate, re-apply to an edited story, or fight an extension loop.
  type CardCommit = {
    revisionId: string;
    sameStory: (clean: string) => boolean;
    /** Exact host text from the last write and, for a repair, its triggering edit. */
    published?: string;
    expected?: string;
    expires: number;
    repairs: number;
  };
  const cardCommits = new Map<string, CardCommit>();
  const changedCardLayer = (card: CardCommit, content: string) => {
    if (card.published === undefined || content === card.published) return false;
    const clean = cleanMessageContent(content);
    return clean.replace(/\s+/gu, " ").trim() !== cleanMessageContent(card.published).replace(/\s+/gu, " ").trim() &&
      card.sameStory(clean);
  };
  const rememberCard = (key: string, revisionId: string, sameStory: CardCommit["sameStory"]) => {
    for (const [id, entry] of cardCommits) if (entry.expires <= now()) cardCommits.delete(id);
    while (cardCommits.size >= 16) cardCommits.delete(cardCommits.keys().next().value!);
    const card: CardCommit = { revisionId, sameStory, expires: now() + 120_000, repairs: 0 };
    cardCommits.set(key, card);
    return card;
  };

  const publishOnce = async (chatId: string, planKey: string, card?: CardCommit): Promise<PublishResult> => {
    const historyId = planKey.replace(/^illustration:/u, "");
    const parsed = parseHistoryMessageId(historyId);
    if (!parsed) return "missing";
    if (tracker.isStreaming(chatId, parsed.messageId)) return "streaming";
    const messages = await loadMessages(services.host, chatId);
    const { view } = findMessage(messages, parsed.messageId);
    const content = view ? swipeContent(view, parsed.swipeIndex) : null;
    if (!view || view.role !== "assistant" || content === null) return "missing";
    if (card && (card.expires <= now() || (card.expected !== undefined &&
        (view.swipeId !== parsed.swipeIndex || content !== card.expected)))) return "missing";
    const [doc, config, chat] = await Promise.all([services.storage.loadChatData(chatId), services.storage.loadConfig(), getChat(chatId)]);
    const characterId = await speakingCharacterId(services, chat, view);
    const { visibility, document } = await nativeVisibility(config, characterId);
    const selection = bakeSelection(doc, planKey, { chatId, messageId: parsed.messageId, swipeIndex: parsed.swipeIndex, widthPercent: config.runtime.chatImageWidthPercent });
    if (card && (disposed || cardCommits.get(k(chatId, planKey)) !== card || card.revisionId !== selection.revisionId ||
        !card.sameStory(cleanMessageContent(content)))) return "missing";
    const result = bakeMessage({
      content,
      messageKey: planKey,
      blocks: selection.blocks,
      // AM `le` 213429: hidden native assets stay hidden even when every slot was deleted.
      suppressNative: visibility === "hidden",
      nativeAssetDetectors: nativeDetectorsFor(characterId, "", document),
      ...(selection.endSlotIndex !== undefined ? { endSlotIndex: selection.endSlotIndex } : {}),
    });
    if (!result.changed) {
      if (card) card.published = content;
      return "published";
    }
    // Identity re-check right before the write (AM Wf 23015): same message, same swipe text, no host generation.
    const fresh = findMessage(await loadMessages(services.host, chatId), parsed.messageId).view;
    const latest = fresh ? swipeContent(fresh, parsed.swipeIndex) : null;
    if (!fresh || latest !== content) {
      // Re-read on a compatible card write between the read and the update.
      // Never send the earlier string over it.
      return tracker.isStreaming(chatId, parsed.messageId) || (card && latest !== null && card.sameStory(cleanMessageContent(latest)))
        ? "streaming" : "missing";
    }
    if (tracker.isStreaming(chatId, parsed.messageId)) return "streaming";
    if (card) {
      if (disposed || cardCommits.get(k(chatId, planKey)) !== card ||
          (card.expected !== undefined && fresh.swipeId !== parsed.swipeIndex)) return "missing";
      card.published = result.text;
    }
    await writeSwipeContent(services.host, chatId, fresh, parsed.swipeIndex, result.text);
    return "published";
  };

  /**
   * Serialized per host message, not per swipe: writing a swipe that is not shown sends the message's whole swipe list, so
   * two swipes of one message written at once would restore each other's old text. "streaming" schedules background
   * retries (120/400/1000/2000 ms, then every 2 s).
   */
  const publish = (chatId: string, planKey: string, attempt = 0, card?: CardCommit): Promise<PublishResult> => {
    const key = k(chatId, parseHistoryMessageId(planKey.replace(/^illustration:/u, ""))?.messageId ?? planKey);
    const run = (publishChains.get(key) ?? Promise.resolve()).then(
      () => publishOnce(chatId, planKey, card),
      () => publishOnce(chatId, planKey, card),
    );
    const tail = run.catch(() => undefined);
    publishChains.set(key, tail);
    void tail.then(() => {
      if (publishChains.get(key) === tail) publishChains.delete(key);
    });
    const retryKey = k(chatId, planKey);
    // A streaming message or a failed host write is published again later (AM `Ie` 213490 re-arms its timer): one
    // pending retry per message swipe; a new publish meanwhile restarts its attempt count instead of adding a chain.
    const retryLater = () => {
      if (disposed) return;
      const pending = publishRetries.get(retryKey);
      if (pending) {
        pending.attempt = Math.min(pending.attempt, attempt + 1);
        return;
      }
      if (attempt >= publishMaxAttempts) {
        // Never restart a guarded projection later without its swipe/story check.
        if (card) return;
        log("warn", "Gave up updating the illustrated message (still streaming, or the host write failed); retrying when a generation in the chat ends.", { chatId, planKey });
        const keys = stalePublishes.get(chatId) ?? new Set<string>();
        stalePublishes.set(chatId, keys.add(planKey));
        return;
      }
      const entry = {
        attempt: attempt + 1,
        timer: setTimeout(() => {
          publishRetries.delete(retryKey);
          void publish(chatId, planKey, entry.attempt, card)
            .then((r) => r === "published" && emitChanged(chatId, [planKey]))
            .catch((e) => log("warn", "Illustration publish retry failed", toRpcError(e)));
        }, publishDelays[attempt] ?? publishDelays.at(-1)!),
      };
      publishRetries.set(retryKey, entry);
    };
    return run.then(
      (result) => {
        if (result === "streaming") retryLater();
        else stalePublishes.get(chatId)?.delete(planKey);
        return result;
      },
      (error: unknown) => {
        retryLater();
        throw error;
      },
    );
  };

  /** Publishes that gave up while the chat streamed are tried again when a generation of the chat ends. */
  const republishStale = (chatId: string) => {
    const keys = stalePublishes.get(chatId);
    stalePublishes.delete(chatId);
    if (disposed || !keys?.size) return;
    for (const planKey of keys)
      void publish(chatId, planKey)
        .then((r) => r === "published" && emitChanged(chatId, [planKey]))
        .catch((e) => log("warn", "Illustration publish retry failed", toRpcError(e)));
  };

  /**
   * Publish after History and continuity are committed: a host write failure is retried in the background and does not
   * turn the committed run into a failure (AM writes both in one transaction, so it never has a committed-but-unpublished state).
   */
  const publishCommitted = (chatId: string, planKey: string, card?: CardCommit): Promise<PublishResult | "failed"> =>
    publish(chatId, planKey, 0, card).catch((e) => {
      log("warn", "The illustrated message could not be updated; retrying in the background.", toRpcError(e));
      return "failed" as const;
    });

  /* ---------------------------------------------------------------- simultaneous chat analysis & streaming (AM 0.9.94) */

  const streamingJobs = new Map<string, GenerationJobSnapshot>();

  const streamingJobSnapshot = (turn: ActiveChatAnalysisTurn): GenerationJobSnapshot => {
    const jobId = `stream:${turn.generationId}`;
    const messageKey = turn.messageId ? illustrationMessageKey(toHistoryMessageId(turn.messageId, turn.swipeIndex)) : `stream:${turn.generationId}`;
    const ranged = turn.countPolicy.mode === "range";
    const progress = turn.progress
      ? streamingPreviewProgress(turn.progress, ranged)
      : turn.streamGap
        ? { label: "Waiting for saved reply", labelKo: "저장된 응답 대기", fraction: 0.04 }
        : turn.streamText
          ? { label: "Receiving reply", labelKo: "응답 수신 중", fraction: 0.04 }
          : phaseProgress("waiting-chat");
    const previews = [...turn.previewFrames.values()].sort((a, b) => a.slotIndex - b.slotIndex);
    return {
      jobId,
      chatId: turn.chatId,
      messageKey,
      attemptKind: "automatic",
      status: "running",
      phase: turn.progress ? "streaming-preview" : "waiting-chat",
      progress,
      requestedCount: turn.progress?.limit ?? turn.countPolicy.max,
      completedSlots: turn.progress?.completed ?? 0,
      failedSlots: turn.progress?.failed ?? 0,
      canRetry: false,
      canRestart: false,
      ...(turn.suppressNativeAssets ? { suppressNativeAssets: true } : {}),
      ...(previews.length ? { previews } : {}),
    };
  };

  const emitStreamingJob = (turn: ActiveChatAnalysisTurn) => {
    if (disposed) return;
    const snap = streamingJobSnapshot(turn);
    streamingJobs.set(turn.generationId, snap);
    services.events.emit("generation.progress", jsonClone(snap));
  };

  const clearStreamingJob = (generationId: string, result: GenerationResultKind = "cancelled") => {
    const existing = streamingJobs.get(generationId);
    if (!existing) return;
    streamingJobs.delete(generationId);
    services.events.emit("generation.finished", {
      jobId: existing.jobId,
      chatId: existing.chatId,
      messageKey: existing.messageKey,
      result,
    });
  };

  const chatAnalysis = createChatAnalysisManager({
    services,
    engine,
    ...(options.getModules ? { getModules: options.getModules } : {}),
    callbacks: {
      onWaitingChat: (turn) => emitStreamingJob(turn),
      onPreviewProgress: (turn) => emitStreamingJob(turn),
      onPreviewCancelled: (turn) => clearStreamingJob(turn.generationId, "cancelled"),
      cleanupPreviewImages: async (chatId, imageIds) => {
        if (!imageIds.length) return;
        const doc = await services.storage.loadChatData(chatId);
        await cleanupImages(
          chatId,
          imageIds.map((imageId) => ({ imageId, assetName: `stream-preview:${imageId}` })),
          doc.history,
        );
      },
    },
  });

  type SettledChatAnalysis = Extract<SettleReplyResult, { status: "settled" }>;

  // AM 0.9.94 carries the selected images into the continued revision. Only the
  // appended positions go through the image provider. Never revive deleted slots
  // or copy entries from a different swipe/revision if the reader changed pages.
  function carriedEntries(plan: IllustrationPlan, continuation: StoredChatAnalysisContinuation) {
    const prior = plan.revisions.find((r) => r.revisionId === continuation.revisionId);
    if (!prior || plan.activeRevisionId !== prior.revisionId || plan.messageId !== continuation.messageId)
      throw new RpcFailure(labelError("conflict", PIPELINE_TEXT.continuationChanged));
    const slots = new Map(plan.slots.map((slot) => [slot.index, slot]));
    const incoming = new Set(continuation.newSlots);
    return prior.entries.map((entry) => {
      const slot = slots.get(entry.slotIndex);
      if (!slot || incoming.has(entry.slotIndex)) throw new RpcFailure(labelError("conflict", PIPELINE_TEXT.continuationChanged));
      return { ...entry, slotId: slot.slotId, sourceImageToken: slot.sourceImageToken };
    });
  }

  interface RunOptions {
    chatAnalysisSettled?: SettledChatAnalysis;
    chatAnalysisError?: RpcError;
    automatic: boolean;
    attemptKind?: AttemptKind;
    countPolicy?: CountPolicy;
    /** Restart: the saved settings snapshot (AM `mt`). */
    settings?: ChatImageGenerationSettings;
    /** Restart: the original run's analyzer preparation snapshot (AM 0.9.91 `Qr.prepareAnalysis` 179676). */
    analysisConfig?: unknown;
    revision?: RevisionInput;
    /** Auto-retry: wait out a generation streaming in the chat, as an automatic run does. */
    waitForChat?: boolean;
  }
  type Outcome =
    | { kind: "completed" }
    | { kind: "failed"; error: RpcError; autoRetryable: boolean; partial: boolean }
    | { kind: "cancelled" }
    | { kind: "blocked"; error: RpcError };

  /**
   * AM 0.9.90 `pr` in `L0t$990` (N 176993) over `Not` (N 97273): only transport failures retry the whole run, i.e.
   * network/timeout/interrupted codes and HTTP 408/429/5xx. Content errors (JSON parse, empty response, no usable
   * illustration, ...) and any other coded error fail at once, even when the error says `retryable: true`.
   */
  const autoRetryable = (error: unknown): boolean => {
    if (!error || isCancellation(error)) return false;
    const r = rec(error);
    const inner = error instanceof RpcFailure ? rec(error.error) : rec(r.rpcError);
    const retryable = r.retryable ?? inner.retryable;
    if (retryable === false) return false;
    if (error instanceof RpcFailure && error.error.code === "timeout") return true;
    // The analyzer client rethrows ANALYZER_NETWORK as a TypeError for the engine (llm.ts); AM wraps the same failure as
    // ANALYZER_NETWORK (`cfe$990`). A bare TypeError (a bug) is not retried.
    const code = str(r.code) || str(inner.detailCode) || (error instanceof TypeError ? str(rec(r.cause).code) : "");
    if (["ANALYZER_NETWORK", "ANALYZER_TIMEOUT", "ANALYZER_PROVIDER_INTERRUPTED", "REQUEST_TIMEOUT"].includes(code)) return true;
    if (code && code !== "ANALYZER_HTTP") return false;
    const details = rec(inner.details);
    const status = Number(r.httpStatus ?? r.status ?? details.httpStatus ?? details.status);
    return status === 408 || status === 429 || (status >= 500 && status < 600);
  };

  const errorOf = (e: unknown, label?: Label): RpcError => {
    if (label) return labelError("provider-error", label, { retryable: true });
    const base = toRpcError(e);
    return base.code === "internal" ? { ...base, code: "provider-error", retryable: base.retryable ?? true } : base;
  };

  const savePlan = async (chatId: string, plan: IllustrationPlan) => {
    await services.storage.updateChatData(chatId, (doc) => {
      storePlanAndTree(doc, plan);
      return doc;
    });
  };

  /**
   * Retry memory of a message. After its eviction, the newest retained failed job of the message still knows the run it
   * would retry (a newer successful job ends the search: there is nothing left to continue).
   */
  const memoryFor = (skey: string): RetryMemory | undefined => {
    const kept = retryMemory.get(skey);
    if (kept) return kept;
    for (const job of [...jobs.values()].reverse()) {
      if (job.kind !== "message" || k(job.target.chatId, job.planKey) !== skey) continue;
      if (job.snapshot.status === "success") return undefined;
      if (job.retryFrom && job.snapshot.canRetry) return { ...job.retryFrom };
    }
    return undefined;
  };

  const runMessageOnce = async (job: JobRecord, opts: RunOptions): Promise<Outcome> => {
    const { chatId, messageId, swipeIndex } = job.target;
    const historyId = toHistoryMessageId(messageId, swipeIndex);
    const planKey = job.planKey;
    const skey = k(chatId, planKey);
    cardCommits.delete(skey);
    const signal = job.controller.signal;
    setRetryErrors(job, { engine: [] });
    // Automatic runs and auto-retries wait while another generation streams in the chat (the next reply, a group member,
    // a swipe) instead of ending as busy; a manual start is still refused at once below (AM 214856).
    if ((opts.automatic || opts.waitForChat) && tracker.isStreaming(chatId)) {
      job.snapshot.progress = phaseProgress("queued");
      emitProgress(job);
      const deadline = now() + STREAM_WAIT_MAX_MS;
      while (tracker.isStreaming(chatId) && !signal.aborted && now() < deadline) await sleep(STREAM_WAIT_POLL_MS, signal);
      if (signal.aborted) return { kind: "cancelled" };
      // An automatic run only illustrates the swipe on screen: the user swiped away while it waited.
      if (opts.automatic) {
        const shown = findMessage(await loadMessages(services.host, chatId), messageId).view;
        if (shown && shown.swipeId !== swipeIndex) return { kind: "cancelled" };
      }
    }
    const config = await services.storage.loadConfig();
    const chat = await getChat(chatId);
    const messages = await loadMessages(services.host, chatId);
    const { index: target, view } = findMessage(messages, messageId);
    const content = view ? swipeContent(view, swipeIndex) : null;
    if (!view || view.role !== "assistant" || content === null) return { kind: "blocked", error: labelError("not-found", PIPELINE_TEXT.messageMissing) };
    if (!content.trim()) return { kind: "blocked", error: labelError("bad-request", PIPELINE_TEXT.emptyContent) };
    // AM 214856: busy while any host generation streams in the chat.
    if (tracker.isStreaming(chatId)) return { kind: "blocked", error: labelError("busy", PIPELINE_TEXT.busy, { retryable: true }) };

    const doc0 = await services.storage.loadChatData(chatId);
    let plan = ensurePlan(doc0, historyId, view.index);
    const previous = { status: plan.status, error: plan.error };
    const attemptKind: AttemptKind = opts.automatic ? "automatic" : (opts.attemptKind ?? nextIllustrationAttempt(plan));
    job.snapshot.attemptKind = attemptKind;
    const memory = attemptKind === "retry" ? memoryFor(skey) : undefined;
    const analyzerDone = !!memory?.analyzerCompleted;
    if (attemptKind !== "retry" && !opts.revision) retryMemory.delete(skey);
    // Nothing remembered (worker restart, or the message's memory and failed job are both gone): the retry runs with the
    // current settings on the active revision; say so rather than switch silently.
    if (attemptKind === "retry" && !opts.settings && !memory?.settings)
      log("info", "No settings snapshot for this retry; it uses the current chat image settings.", { chatId, planKey });
    const settings = opts.settings ?? memory?.settings ?? (await services.storage.loadChatImageGenerationSettings());
    // AM `Sr` 179620: the restart's own preparation, else a retry's remembered one, else (undefined) this run's config.
    const analysisConfig = opts.revision ? undefined : (opts.analysisConfig ?? memory?.analysisConfig);
    const runSettings: ChatImageGenerationSettings = opts.countPolicy ? { ...settings, countPolicy: opts.countPolicy } : settings;
    const chatModeRun = !!opts.chatAnalysisSettled || (opts.automatic && runSettings.illustrationSource === "chat");
    const split = !chatModeRun && runSettings.analysisMode === "split" && !opts.revision;
    const countPolicy = split ? fixedCountPolicy(runSettings.splitAnalysis.totalCount ?? 1) : runSettings.countPolicy;
    if (attemptKind !== "retry") {
      const kept = retryMemory.get(skey);
      if (kept) delete kept.analyzerCompleted;
    }

    // A retry continues the revision it failed on: a split run's own revision (even if the pager moved since), else the active one.
    const retryId = attemptKind === "retry" && !opts.revision ? memory?.splitRevisionId || plan.activeRevisionId : "";
    const errorRevision = retryId
      ? plan.revisions.find(
          (r) => r.revisionId === retryId && r.status === "error" && (distinctSlotCount(r.entries) < expectedSlotCount(plan) || !!r.deletedSlotIndices?.length),
        )
      : undefined;
    const revisionTarget = opts.revision
      ? plan.revisions.find((r) => r.revisionId === opts.revision!.revisionId && r.entries.some((e) => e.slotId === opts.revision!.slotId))
      : undefined;
    if (opts.revision && !revisionTarget) return { kind: "blocked", error: labelError("not-found", PIPELINE_TEXT.messageMissing) };
    const existingEntries = errorRevision?.entries ?? [];
    const revisionId =
      (attemptKind === "retry" && !opts.revision ? memory?.splitRevisionId : "") ||
      errorRevision?.revisionId ||
      revisionTarget?.revisionId ||
      ["revision", now().toString(36), (++seq).toString(36)].join(":");
    const parentRevisionId = parentRevisionFor(plan, plan.activeRevisionId);
    if (!opts.revision) {
      // A retry keeps the snapshot it ran with; anything else snapshots this run. The record moves to the newest place.
      const splitRevisionId = split ? revisionId : memory?.splitRevisionId;
      const record: RetryMemory = {
        settings: memory?.settings ?? jsonClone(runSettings),
        ...(splitRevisionId ? { splitRevisionId } : {}),
        ...(memory?.analyzerCompleted ? { analyzerCompleted: true } : {}),
        ...(analysisConfig !== undefined ? { analysisConfig } : {}),
      };
      retryMemory.delete(skey);
      retryMemory.set(skey, record);
      job.retryFrom = { settings: record.settings!, ...(splitRevisionId ? { splitRevisionId } : {}), ...(analysisConfig !== undefined ? { analysisConfig } : {}) };
      while (retryMemory.size > MAX_SETTINGS_SNAPSHOTS) {
        const victim = [...retryMemory.keys()].find((key) => key !== skey && !messageJobs.has(key));
        if (!victim) break;
        retryMemory.delete(victim);
      }
    }

    try {
      if (opts.chatAnalysisError) {
        const failedPlan: IllustrationPlan = { ...plan, status: "error", error: opts.chatAnalysisError.message, updatedAt: now() };
        await savePlan(chatId, failedPlan);
        throw new RpcFailure(opts.chatAnalysisError);
      }
      const characterId = await speakingCharacterId(services, chat, view);
      const document = await services.storage.loadCharacterDocument(characterId);
      const visibility = resolveEffectiveConfig(config, { characterId, document }).nativeAssetVisibility;
      const detectors = opts.chatAnalysisSettled?.detectors ?? nativeDetectorsFor(characterId, "", document);
      const retryStoredCheck =
        attemptKind === "retry" && !opts.revision && !opts.chatAnalysisSettled
          ? await chatAnalysis.loadStoredAnalysis(chatId, historyId, messageSlots(planKey, content, detectors, true).slots)
          : null;
      const useChatAnalysis = !!opts.chatAnalysisSettled || !!retryStoredCheck;
      const includeEnd =
        useChatAnalysis ||
        chatModeRun ||
        errorRevision?.endSlotIndex !== undefined ||
        revisionTarget?.endSlotIndex !== undefined;
      const built = messageSlots(planKey, content, detectors, includeEnd);
      const slots = (opts.chatAnalysisSettled?.slots.length ? opts.chatAnalysisSettled.slots : built.slots).map((s) => ({ ...s }));
      const revisionSlot = opts.revision ? slots.find((s) => s.slotId === opts.revision!.slotId) : undefined;
      if (opts.revision && !revisionSlot) throw new RpcFailure(labelError("conflict", PIPELINE_TEXT.noSlots));
      const updateCount = opts.automatic || attemptKind === "initial" || attemptKind === "reroll" || (attemptKind === "retry" && !analyzerDone);
      plan = { ...plan, slots, ...(updateCount ? { countPolicy, requestedCount: Math.max(1, countPolicy.max) } : {}), status: "generating", error: "" };
      await savePlan(chatId, plan);
      if (!slots.length) throw new RpcFailure(labelError("bad-request", PIPELINE_TEXT.noSlots, { retryable: false }));
      const requestedCount = opts.revision ? 1 : plan.requestedCount;
      job.snapshot.requestedCount = requestedCount;
      const settled = opts.chatAnalysisSettled;
      const sameStory = settled && simultaneousStory(settled.source, detectors);
      if (settled && visibility === "hidden") job.snapshot.suppressNativeAssets = true;
      if (settled?.previewFrames.length) {
        job.snapshot.previews = settled.previewFrames.map((f) => ({ ...f }));
        job.snapshot.completedSlots = settled.previewFrames.filter((f) => f.imageId).length;
      }
      setPhase(job, useChatAnalysis ? "generating" : "analyzing-preset", { imageCount: requestedCount });
      const hasEntries = plan.entries.length > 0 || plan.revisions.some((r) => r.entries.length > 0);
      const activityLabel = opts.automatic ? (hasEntries ? "Regenerate" : "Chat") : attemptKind === "initial" ? "Previous" : "Regenerate";
      const committedImageIds = new Set<string>();
      const effectiveChatAnalysis = settled?.analysis ?? retryStoredCheck?.analysis;
      // A partial retry already owns a revision containing its inherited pictures.
      const continuation = !errorRevision ? settled?.continuation ?? retryStoredCheck?.continuation : undefined;
      // A directed preview can still own a planner request the final job is
      // awaiting. Stop that request immediately, before waiting for cleanup.
      const cancelPreview = () => {
        settled?.chatArt?.early?.cancel();
        settled?.batch?.cancel();
      };
      const sharedPlanning = settled?.batch && (settled.chatArt?.checks || settled.chatArt?.frames);
      let result: GenerateMessageResult;
      try {
        if (sharedPlanning) {
          signal.throwIfAborted();
          signal.addEventListener("abort", cancelPreview, { once: true });
        }
        if (continuation) carriedEntries(plan, continuation);
        result = await generateMessageIllustrations(
          { services, engine, ...(options.getModules ? { getModules: options.getModules } : {}), replayOutfits },
          {
            chatId,
            chat,
            messages,
            target,
            swipeIndex,
            historyId,
            planKey,
            clean: built.clean,
            slots: revisionSlot ? [revisionSlot] : slots,
            countPolicy: opts.revision ? fixedCountPolicy(1) : plan.countPolicy,
            attemptKind,
            automatic: opts.automatic,
            revisionId,
            existingEntries,
            deletedSlotIndices: attemptKind === "retry" ? (plan.revisions.find((r) => r.revisionId === revisionId)?.deletedSlotIndices ?? []) : [],
            ...(split
              ? { splitAnalysis: { totalCount: countPolicy.max, batchSize: runSettings.splitAnalysis.batchSize, retries: config.runtime.generationAutoRetryCount, revision: revisionId } }
              : {}),
            ...(opts.revision ? { revision: opts.revision } : {}),
            ...(effectiveChatAnalysis ? { chatAnalysis: effectiveChatAnalysis } : {}),
            ...(settled?.chatArt && { chatArt: settled.chatArt }),
            ...(settled?.batch ? { streamingImages: { batch: settled.batch, preview: false, collectResults: false, scopeKey: settled.scopeKey } } : {}),
            nativeAssetDetectors: detectors,
            onImageCommitted: (imageId) => committedImageIds.add(imageId),
            ...(settled?.analysisConfig !== undefined ? { analysisConfig: settled.analysisConfig } : analysisConfig !== undefined ? { analysisConfig } : {}),
            jobId: job.snapshot.jobId,
            activityLabel,
            config,
            settings: runSettings,
            chatData: doc0,
            signal,
            assertTarget: targetGuard(job.target, settled?.source ?? built.clean, sameStory),
            onPhase: (phase, detail) => setPhase(job, phase as GenerationPhase, { imageIndex: detail.imageIndex, imageCount: detail.imageCount ?? requestedCount, providerStage: detail.providerStage }),
            onPreviews: (updates) => {
              if (signal.aborted || opts.revision) return;
              const frames = new Map(job.snapshot.previews?.map((p) => [p.slotId, p]));
              for (const update of updates) {
                const old = frames.get(update.slotId);
                if (old?.imageId && !update.imageId) continue;
                if (update.imageId) for (const [id, frame] of frames) {
                  if (id !== update.slotId && frame.imageId === update.imageId) frames.delete(id);
                }
                frames.set(update.slotId, { ...update, width: update.width || old?.width || 1024, height: update.height || old?.height || 1024 });
              }
              job.snapshot.previews = [...frames.values()].sort((a, b) => a.slotIndex - b.slotIndex);
              job.snapshot.completedSlots = job.snapshot.previews.filter((p) => p.imageId).length;
              emitProgress(job);
            },
            onResolvedCount: (n) => {
              job.snapshot.requestedCount = n;
            },
            onJevSelection: (selection) => {
              job.snapshot.jevSelection = selection;
              emitProgress(job);
            },
            onRetryErrors: (errors, imageRetry) => {
              setRetryErrors(job, { engine: errors });
              if (imageRetry) job.snapshot.progress = { ...job.snapshot.progress, retry: imageRetry, retryCount: `${imageRetry.attempt}/${imageRetry.total}` };
              emitProgress(job);
            },
          },
        );
      } finally {
        if (sharedPlanning) signal.removeEventListener("abort", cancelPreview);
        cancelPreview();
        if (settled?.previewImageIds.size) {
          const unused = [...settled.previewImageIds].filter((id) => !committedImageIds.has(id));
          if (unused.length) {
            void services.storage
              .loadChatData(chatId)
              .then((doc) => cleanupImages(chatId, unused.map((imageId) => ({ imageId, assetName: `stream-preview:${imageId}` })), doc.history))
              .catch((e) => log("warn", "Unused streaming preview cleanup failed", toRpcError(e)));
          }
        }
      }
      const kept = retryMemory.get(skey);
      if (kept && result.error && result.analyzerCompleted) kept.analyzerCompleted = true;
      else if (kept) delete kept.analyzerCompleted;
      // Keep the snapshot the run was prepared with for its Retry / Restart.
      if (!opts.revision && result.analysisConfig !== undefined) {
        if (kept) kept.analysisConfig = result.analysisConfig;
        if (job.retryFrom) job.retryFrom.analysisConfig = result.analysisConfig;
      }
      if (result.cancelled || signal.aborted) {
        await savePlan(chatId, { ...plan, status: previous.status, error: previous.error });
        return { kind: "cancelled" };
      }
      if (result.error && !result.entries.length) throw result.failure ?? new RpcFailure(rpcError("provider-error", result.error, { ...(result.errorKo ? { messageKo: result.errorKo } : {}), retryable: true }));
      if (opts.revision && !result.entries.some((e) => e.slotId === opts.revision!.slotId)) throw new RpcFailure(labelError("provider-error", PIPELINE_TEXT.revisionMissing));

      job.snapshot.completedSlots = result.entries.length;
      setPhase(job, "committing", { imageCount: requestedCount, imageIndex: requestedCount });
      const assetHints = result.assetHints.length ? result.assetHints : plan.assetHints;
      let finalPlan = plan;
      let errorText = "";
      let errorKo: string | undefined;
      const written = await services.storage.updateChatData(chatId, async (doc) => {
        const base = reconcilePlanWithTree(plan, doc.history);
        // The revision this run adds to, as it is now: entries picked and slots deleted while the run was in flight are kept.
        const current = base.revisions.find((r) => r.revisionId === revisionId);
        const retained = continuation ? carriedEntries(base, continuation) : [];
        const merged = continuation
          ? mergeEntries(retained, result.entries)
          : revisionTarget || attemptKind === "retry"
            ? mergeEntries(current?.entries ?? revisionTarget?.entries ?? existingEntries, result.entries)
            : result.entries;
        const resolved = Math.min(base.slots.length, revisionTarget ? distinctSlotCount(merged) : retained.length + Math.max(1, result.resolvedCount));
        // A retry's resolved count includes the revision's deleted slots (generate.ts skips them), which stay empty.
        const deleted = (current?.deletedSlotIndices ?? []).filter((i) => !merged.some((e) => e.slotIndex === i)).length;
        const missing = Math.max(0, resolved - distinctSlotCount(merged) - deleted);
        const status = missing > 0 || result.error ? "error" : "complete";
        if (missing > 0 || result.error) {
          if (result.error) {
            errorText = result.error;
            errorKo = result.errorKo;
          } else {
            const l = formatLabel(PIPELINE_TEXT.failedCount, { n: missing });
            errorText = l.en;
            errorKo = l.ko;
          }
        }
        const createdAt = now();
        const lastSlot = base.slots.at(-1);
        const endSlotIndex =
          lastSlot?.atEnd && merged.some((e) => e.slotIndex === lastSlot.index)
            ? lastSlot.index
            : current?.endSlotIndex;
        let next: IllustrationPlan;
        const patchRevision = (id: string, patch: Partial<IllustrationPlanRevision>) => base.revisions.map((r) => (r.revisionId === id ? { ...r, ...patch } : r));
        if (current && attemptKind === "retry") {
          // The retried revision stays active even if the pager moved meanwhile, so its images and checkpoint land on it.
          next = {
            ...base,
            status,
            requestedCount: resolved,
            entries: merged,
            assetHints,
            revisions: patchRevision(revisionId, {
              requestedCount: resolved,
              status,
              entries: merged,
              error: errorText,
              ...(endSlotIndex !== undefined ? { endSlotIndex } : {}),
            }),
            activeRevisionId: revisionId,
            error: errorText,
          };
        } else if (current && revisionTarget) {
          next = {
            ...base,
            status,
            entries: merged,
            assetHints,
            revisions: patchRevision(revisionId, {
              status,
              entries: merged,
              error: errorText,
              ...(endSlotIndex !== undefined ? { endSlotIndex } : {}),
            }),
            activeRevisionId: revisionId,
            error: errorText,
          };
        } else if (!merged.length) {
          next = { ...base, status, requestedCount: resolved, assetHints, error: errorText };
        } else {
          next = {
            ...base,
            status,
            requestedCount: resolved,
            entries: merged,
            assetHints,
            revisions: [
              ...base.revisions,
              {
                revisionId,
                parentRevisionId,
                requestedCount: Math.max(1, resolved),
                status,
                entries: merged,
                error: errorText,
                createdAt,
                ...(endSlotIndex !== undefined ? { endSlotIndex } : {}),
              },
            ],
            activeRevisionId: revisionId,
            error: errorText,
          };
        }
        next = { ...next, nativeAssetSuppressed: visibility === "hidden", updatedAt: createdAt };
        const tree = merged.length ? commitPlanToTree(doc.history, next) : doc.history;
        storePlanAndTree(doc, next, tree);
        finalPlan = next;
        const order = next.revisions.findIndex((r) => r.revisionId === next.activeRevisionId);
        if (status === "complete" && result.commitContinuity && next.activeRevisionId && order >= 0) {
          try {
            await result.commitContinuity(doc, { historyRevisionId: next.activeRevisionId, historyRevisionOrder: order });
          } catch (e) {
            log("warn", "Illustration continuity commit skipped", toRpcError(e));
          }
        }
        return doc;
      });
      if (result.records.length)
        await updateSidecar(services.storage, chatId, (s) => {
          for (const r of result.records) s.records[r.entryId] = r;
        }, written.history).catch((e) => log("warn", "Generation records could not be saved", toRpcError(e)));
      const card = sameStory && finalPlan.activeRevisionId && finalPlan.entries.length
        ? rememberCard(skey, finalPlan.activeRevisionId, sameStory) : undefined;
      const published = await publishCommitted(chatId, planKey, card);
      if (published === "missing") log("warn", "The illustrated message could not be resolved for publishing.", { chatId, planKey });
      emitChanged(chatId, [planKey]);
      if (finalPlan.status === "complete") {
        // Only a failed message is retried or restarted: a later forced retry must not reopen this run's revision.
        if (!opts.revision) retryMemory.delete(skey);
        return { kind: "completed" };
      }
      const active = finalPlan.revisions.find((r) => r.revisionId === finalPlan.activeRevisionId);
      job.snapshot.failedSlots = Math.max(0, expectedSlotCount(finalPlan) - distinctSlotCount(finalPlan.entries) - (active?.deletedSlotIndices?.length ?? 0));
      return {
        kind: "failed",
        error: rpcError("provider-error", errorText || PIPELINE_TEXT.generationIncomplete.en, { ...(errorKo ? { messageKo: errorKo } : {}), retryable: true }),
        autoRetryable: autoRetryable(result.failure),
        partial: finalPlan.entries.length > 0,
      };
    } catch (e) {
      if (signal.aborted || isCancellation(e)) {
        // A failed restore leaves the plan "generating" on disk; getMessageStates shows such a plan as interrupted.
        await savePlan(chatId, { ...plan, status: previous.status, error: previous.error }).catch((err) => log("warn", "Illustration plan restore failed", toRpcError(err)));
        return { kind: "cancelled" };
      }
      const error = errorOf(e);
      await services.storage
        .updateChatData(chatId, (doc) => {
          const current = reconcilePlanWithTree(plan, doc.history);
          storePlanAndTree(doc, { ...current, status: "error", error: error.message });
          return doc;
        })
        .catch((err) => log("error", "Illustration plan persistence failed", toRpcError(err)));
      emitChanged(chatId, [planKey]);
      return { kind: "failed", error, autoRetryable: autoRetryable(e), partial: false };
    }
  };

  const runMessageJob = async (job: JobRecord, opts: RunOptions): Promise<void> => {
    const key = k(job.target.chatId, job.planKey);
    let current = opts;
    try {
      const retries = Math.max(0, Math.min(10, (await services.storage.loadConfig()).runtime.generationAutoRetryCount));
      for (let attempt = 0; ; attempt += 1) {
        if (job.controller.signal.aborted) return finishJob(job, "cancelled", "cancelled");
        if (attempt > 0) {
          delete job.snapshot.previews;
          job.snapshot.completedSlots = 0;
        }
        const outcome = await runMessageOnce(job, current);
        if (outcome.kind === "completed") return finishJob(job, "completed", "success");
        if (outcome.kind === "cancelled") return finishJob(job, "cancelled", "cancelled");
        if (outcome.kind === "blocked") return finishJob(job, "blocked", "error", outcome.error);
        // AM `fail` (115606): every failed run adds an "분석·생성" record to the job's retry errors.
        const run = job.retryErrors?.run ?? [];
        setRetryErrors(job, { run: appendRetryError(run as never, retryErrorRecord({ ...outcome.error, code: outcome.error.detailCode ?? outcome.error.code }, (run.at(-1)?.attempt ?? 0) + 1, "분석·생성")) as GenerationRetryError[] });
        if (!outcome.autoRetryable || attempt >= retries) return finishJob(job, "failed", outcome.partial ? "partial" : "error", outcome.error);
        job.snapshot.progress = phaseProgress("planned", { retry: { attempt: attempt + 1, total: retries } });
        emitProgress(job);
        await sleep(AUTO_RETRY_DELAY_MS, job.controller.signal);
        // AM ur 173403: further attempts are manual retries of the same message.
        current = { ...current, automatic: false, attemptKind: current.revision ? current.attemptKind : "retry", settings: undefined, waitForChat: true };
      }
    } catch (e) {
      finishJob(job, isAbortLike(e) ? "cancelled" : "failed", isAbortLike(e) ? "cancelled" : "error", isAbortLike(e) ? undefined : errorOf(e));
      if (!isAbortLike(e)) log("error", "Illustration generation failed", toRpcError(e));
    } finally {
      if (messageJobs.get(key) === job) messageJobs.delete(key);
    }
  };

  const messageBusy = (chatId: string, planKey: string) => {
    if (messageJobs.has(k(chatId, planKey))) return true;
    for (const job of slotJobs.values()) if (job.target.chatId === chatId && job.planKey === planKey) return true;
    return false;
  };

  const startMessageJob = (target: MessageTarget, planKey: string, opts: RunOptions, kind: JobRecord["kind"] = "message"): JobRecord => {
    const job = createJob({ target, planKey, kind, attemptKind: opts.automatic ? "automatic" : (opts.attemptKind ?? "initial"), ...(opts.revision ? { slotId: opts.revision.slotId } : {}) });
    if (opts.revision) job.revision = opts.revision;
    messageJobs.set(k(target.chatId, planKey), job);
    emitProgress(job);
    job.done = runMessageJob(job, opts);
    return job;
  };

  const targetOfKey = (chatId: string, planKey: string): MessageTarget => {
    const parsed = parseHistoryMessageId(planKey.replace(/^illustration:/u, ""));
    if (!parsed || !planKey.startsWith("illustration:")) fail("bad-request", `Not an illustration message key: ${planKey}`);
    return { chatId, messageId: parsed.messageId, swipeIndex: parsed.swipeIndex };
  };

  const targetHistoryId = (chatId: string, planKey: string): string => {
    const t = targetOfKey(chatId, planKey);
    return toHistoryMessageId(t.messageId, t.swipeIndex);
  };

  /* ---------------------------------------------------------------- single-slot regeneration (AM `$bt` 122319) */

  const recordFor = async (chatId: string, entryId: string): Promise<GenerationRecord | null> => (await readSidecar(services.storage, chatId)).records[entryId] ?? null;

  const charactersOf = (record: GenerationRecord) => {
    const configChars = Array.isArray(record.novelAIConfig?.characterPrompts) ? (record.novelAIConfig!.characterPrompts as Rec[]) : [];
    return record.characters.map((c, i) => {
      const cfg = rec(configChars[i]);
      return {
        prompt: c.prompt,
        uc: c.negativePrompt,
        centerX: Number.isFinite(Number(c.centerX)) ? Number(c.centerX) : Number(cfg.centerX ?? 0.5),
        centerY: Number.isFinite(Number(c.centerY)) ? Number(c.centerY) : Number(cfg.centerY ?? 0.5),
        coordinateMode: cfg.coordinateMode === "fixed" ? "fixed" : c.coordinateMode === "fixed" ? "fixed" : "automatic",
        ...(cfg.actorId ? { actorId: cfg.actorId } : {}),
        actorIndex: c.actorIndex ?? i,
      };
    });
  };

  /** Engine ImageRequest for a stored record + zoom overrides (AM `$bt` 122394-122520, prompts already finalized). */
  /** Split prompt tags at top-level commas and compare them without NovelAI weight syntax (`1.2::tag ::`, `{}`/`[]`). */
  const bareTag = (tag: string) => tag.trim().replace(/^-?\d+(?:\.\d+)?::/u, "").replace(/::$/u, "").replace(/^[{[]+|[}\]]+$/gu, "").trim().toLocaleLowerCase();
  const outfitTags = (outfit: Rec | undefined) =>
    ["head", "top", "bottom", "legs", "feet"].flatMap((p) => String(outfit?.[p] ?? "").split(",")).map((t) => t.trim()).filter(Boolean);
  /** Replace the old outfit's part tags in a prompt by the new outfit's tags (in place of the first removed tag). */
  const swapOutfitTags = (prompt: string, oldTags: string[], newTags: string[]) => {
    const old = new Set(oldTags.map(bareTag));
    const parts = prompt.split(",");
    let insertAt = -1;
    const kept: string[] = [];
    for (const part of parts) {
      if (part.trim() && old.has(bareTag(part))) {
        if (insertAt < 0) insertAt = kept.length;
        continue;
      }
      kept.push(part);
    }
    const added = newTags.map((t) => ` ${t}`);
    if (insertAt < 0) kept.push(...added);
    else kept.splice(insertAt, 0, ...added);
    return kept.join(",").replace(/^\s*,\s*/u, "").replace(/\s+,/gu, ",").trim();
  };
  const ARTIST_SEGMENT_LOST = {
    en: "Editing made the artist prompt segment undetectable. Edit the artist part and the rest separately in the original.",
    ko: "편집으로 작가 프롬프트 구간을 확인할 수 없습니다. 원본에서 작가 구간과 나머지 내용을 나누어 편집해 주세요.",
  };
  /** Swaps the first of `oldSegments` found in `text` (the tracked artist part, then the preset's current prompt). */
  const replaceSegment = (text: string, oldSegments: readonly string[], nextSegment: string): string => {
    const froms = [...new Set(oldSegments.map((s) => s.trim()).filter(Boolean))];
    if (!froms.length) return nextSegment.trim() ? (text.trim() ? `${text.trim()}, ${nextSegment.trim()}` : nextSegment.trim()) : text;
    const span = froms.reduce<ReturnType<typeof findPromptSegment>>((found, from) => found ?? findPromptSegment(text, from), null);
    if (!span) throw new RpcFailure(labelError("conflict", ARTIST_SEGMENT_LOST));
    const next = `${text.slice(0, span.start)}${nextSegment.trim()}${text.slice(span.end)}`;
    return next.replace(/,\s*,/gu, ",").replace(/^\s*,\s*|\s*,\s*$/gu, "").trim();
  };

  /**
   * Zoom artist / outfit selection (AM zoom `saveEditedPrompt` 160908-160928 + `$bt` 122319): the artist segment of the
   * main/negative prompt is swapped for the selected artist (NovelAI presets also carry steps/scale/cfgRescale
   * overrides, AM `jY`), and each actor's outfit part tags are swapped for the selected outfit's tags.
   */
  const applyArtistAndOutfits = async (chatId: string, record: GenerationRecord, overrides: RegenerationOverrides | undefined) => {
    const out = { positive: record.positivePrompt, negative: record.negativePrompt, characters: charactersOf(record), configPatch: {} as Rec, artistId: record.artistId, actors: record.actors.map((a) => ({ ...a })), trackedArtist: undefined as Rec | undefined };
    if (!overrides) return out;
    const config = await services.storage.loadConfig();
    if (overrides.artistId && overrides.artistId !== record.artistId) {
      if (record.engineProvider === "novelai") {
        const list = listNovelAIArtists(config.characterPrompt.artistPrompts);
        const next = list.find((a) => a.id === overrides.artistId) ?? fail("not-found", `Artist not found: ${overrides.artistId}`);
        const old = list.find((a) => a.id === record.artistId);
        // The tracked segment is the record's own artist part, except on records regenerated before it followed the artist.
        const tracked = rec(rec(record.novelAIConfig).nonArtistPromptWeightArtist);
        const own = str(tracked.id) === str(record.artistId) || out.positive.includes(str(tracked.positive));
        out.positive = replaceSegment(out.positive, [(own && str(tracked.positive)) || "", str(old?.prompt)], str(next.prompt));
        out.negative = replaceSegment(out.negative, [(own && str(tracked.negative)) || "", str(old?.negativePrompt)], str(next.negativePrompt));
        out.trackedArtist = { id: next.id, name: next.title, positive: str(next.prompt), negative: str(next.negativePrompt) };
        const o = rec(next.novelAIOverrides);
        for (const key of ["sampler", "noiseSchedule"] as const) out.configPatch[key] = str(o[key]) || config.novelai[key];
        for (const key of ["steps", "scale", "cfgRescale"]) if (Number.isFinite(Number(o[key]))) out.configPatch[key] = Number(o[key]);
      } else {
        const entries = config.animaArtists.entries;
        const next = entries.find((a) => a.id === overrides.artistId) ?? fail("not-found", `Artist not found: ${overrides.artistId}`);
        out.positive = replaceSegment(out.positive, [str(entries.find((a) => a.id === record.artistId)?.text)], str(next.text));
      }
      out.artistId = overrides.artistId;
    }
    const choices: Awaited<ReturnType<typeof formsByActor>> = overrides.outfitByActor && Object.keys(overrides.outfitByActor).length ? await formsByActor(record, chatId, config) : new Map();
    for (const [key, outfitId] of Object.entries(overrides.outfitByActor ?? {})) {
      const actor = out.actors.find((a) => a.identityKey === key);
      if (!actor || !outfitId || actor.selectedOutfitId === outfitId) continue;
      const form = choices.get(actor.actorIndex);
      const next = form?.outfits.find((x) => x.id === outfitId);
      if (!next) fail("not-found", `Outfit not found: ${outfitId}`);
      const oldTags = outfitTags(form?.outfits.find((x) => x.id === actor.selectedOutfitId) as Rec | undefined);
      const newTags = outfitTags(next as unknown as Rec);
      const ch = out.characters.find((c) => c.actorIndex === actor.actorIndex);
      if (record.engineProvider === "novelai" && ch) ch.prompt = swapOutfitTags(ch.prompt, oldTags, newTags);
      else out.positive = swapOutfitTags(out.positive, oldTags, newTags);
      actor.selectedOutfitId = outfitId;
    }
    return out;
  };

  const regenerationRequest = (record: GenerationRecord, overrides: RegenerationOverrides | undefined, keepSeed: boolean, config: InlayConfig, slotId: string, rebuilt?: Awaited<ReturnType<typeof applyArtistAndOutfits>>, fromZoom = false) => {
    const o = overrides ?? {};
    const sections = new Map((o.sections ?? []).map((s) => [s.id, s] as const));
    const main = sections.get("main") ?? sections.get("provider");
    const size = o.sizeId ? resolveImageSize(o.sizeId, (config.runtime.customImageSizes ?? []) as never) : undefined;
    // AM 217008 / 217401: the NovelAI default size is the fallback when the record has no size.
    const width = size?.width ?? (record.width || config.novelai.width);
    const height = size?.height ?? (record.height || config.novelai.height);
    const positive = o.positivePrompt ?? main?.value ?? rebuilt?.positive ?? record.positivePrompt;
    const negative = o.negativePrompt ?? main?.negativeValue ?? rebuilt?.negative ?? record.negativePrompt;
    const excluded = new Set(o.excludedCharacterIndexes ?? []);
    let anyCenter = false;
    // AM 0.9.89.5 `Oht` (114363): a chat regenerate re-sends the coordinates of the original NovelAI request
    // (missing or 0,0 centers become automatic). Zoom coordinate drafts (`o.centers`) still win.
    const keepCoords = !fromZoom && !o.centers && record.engineProvider === "novelai";
    const sentCenter = (i: number) => {
      const x = record.characters[i]?.centerX;
      const y = record.characters[i]?.centerY;
      return typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y) && !(x === 0 && y === 0) ? { x, y } : null;
    };
    const characters = (rebuilt?.characters ?? charactersOf(record))
      .map((c, i) => {
        const s = sections.get(`actor:${i}`);
        const center = o.centers?.[i];
        if (center) anyCenter = true;
        const kept = keepCoords ? sentCenter(i) : null;
        return {
          ...c,
          prompt: s?.value ?? c.prompt,
          uc: s?.negativeValue ?? c.uc,
          ...(center ? { centerX: center.x, centerY: center.y, coordinateMode: "fixed" } : o.centers && o.centers[i] === null ? { coordinateMode: "automatic" } : {}),
          ...(keepCoords ? (kept ? { centerX: kept.x, centerY: kept.y, coordinateMode: "fixed" } : { coordinateMode: "automatic" }) : {}),
        };
      })
      .filter((_c, i) => !excluded.has(i));
    const seed = keepSeed ? str(o.seed) || record.seed : "";
    if (record.engineProvider === "comfy-ui") return { provider: "comfy-ui", prompt: positive, negativePrompt: negative, seed, width, height } as Rec & { provider: "comfy-ui" };
    const cfg = { ...rec(record.novelAIConfig) };
    // AM 0.9.90 `hvt`: the recorded sampling decides High / Medium, so a Medium image rerolls as Medium even after the
    // settings went back to High. Records without it are High.
    cfg.effort = record.novelaiSampling?.effort === "medium" ? "medium" : "high";
    // Prompts in the record are already finalized (non-artist weight applied once by the adapter).
    delete cfg.nonArtistPromptWeight;
    delete cfg.nonArtistPromptSource;
    delete cfg.nonArtistPromptWeightArtist;
    return {
      provider: "novelai",
      // AM `XG(prompt, rating, 0)` @163913: without character prompts every rating tag is stripped.
      prompt: characters.length === 0 ? stripPromptTags(positive) : positive,
      negativePrompt: negative,
      seed,
      width,
      height,
      // AM 0.9.90 ratings (zoom `regenerate({forceRating: false})` @152148, regeneration `B = o.forceRating ?? yS(D)` /
      // `forceRating: characterPrompts.length === 0 ? false : B` @163821-163928): zoom regenerate never forces a rating
      // tag; chat regenerate follows the source's fixed rating (the adapter's fallback), except without character prompts.
      ...(fromZoom || characters.length === 0 ? { forceRating: false } : {}),
      config: {
        ...cfg,
        ...(rebuilt?.configPatch ?? {}),
        width,
        height,
        characterPrompts: characters,
        ...(anyCenter || keepCoords ? { useCoords: true, forceCharacterCoordinates: true } : {}),
      },
      references: [],
      queueMeta: { kind: "generation", source: "regenerate", sourceImageToken: `slot:${slotId}` },
    } as Rec & { provider: "novelai" };
  };

  /** A zoom draft after a regeneration without the `excluded` characters: its per-character fields follow the compacted list. */
  const compactDraft = (draft: RegenerationOverrides, count: number, excluded: ReadonlySet<number>): RegenerationOverrides => {
    const kept = [...Array(count).keys()].filter((i) => !excluded.has(i));
    const next = { ...draft };
    delete next.excludedCharacterIndexes;
    const centers = draft.centers && kept.filter((i) => i < draft.centers!.length).map((i) => draft.centers![i] ?? null);
    if (centers?.length) next.centers = centers;
    else delete next.centers;
    const sections = draft.sections?.flatMap((s) => {
      const actor = /^actor:(\d+)$/u.exec(s.id);
      const at = actor ? kept.indexOf(Number(actor[1])) : -1;
      return !actor ? [s] : at < 0 ? [] : [{ ...s, id: `actor:${at}` }];
    });
    if (sections?.length) next.sections = sections;
    else delete next.sections;
    return next;
  };

  const runRegenerate = async (job: JobRecord): Promise<void> => {
    const { chatId } = job.target;
    const slotId = job.slotId!;
    const signal = job.controller.signal;
    try {
      setPhase(job, "generating", { imageIndex: 0, imageCount: 1 });
      const [doc, config, sidecar] = await Promise.all([services.storage.loadChatData(chatId), services.storage.loadConfig(), readSidecar(services.storage, chatId)]);
      const resolved = resolveHistorySlot(doc.history, { slotId, messageKey: job.planKey });
      if (!resolved) throw new RpcFailure(labelError("not-found", PIPELINE_TEXT.messageMissing));
      const source = resolved.entries.find((e) => e.entryId === job.regenerate?.entryId) ?? resolved.defaultEntry;
      const record = sidecar.records[source.entryId] ?? [...resolved.entries].reverse().map((e) => sidecar.records[e.entryId]).find(Boolean) ?? null;
      if (!record)
        throw new RpcFailure(rpcError("unsupported", "Could not load the regeneration settings of the selected image.", { messageKo: "선택한 이미지의 재생성 설정을 불러오지 못했습니다.", retryable: false }));
      // AM 0.9.90: images of removed providers (Chan Server; the port's former generic providers) are not regenerated.
      if (!isRegenerableEngineProvider(record.engineProvider))
        throw new RpcFailure(
          rpcError("unsupported", "This image was made with an image provider that is no longer supported, so it cannot be regenerated. Regenerate the whole message with a NovelAI or ComfyUI connection instead.", {
            messageKo: "더 이상 지원하지 않는 이미지 제공자로 만든 이미지라 다시 생성할 수 없습니다. NovelAI 또는 ComfyUI 연결로 메시지 전체를 다시 생성하세요.",
            retryable: false,
          }),
        );
      const target = await services.images.resolveTarget();
      if (engineProviderFor(target) !== record.engineProvider)
        throw new RpcFailure(rpcError("unsupported", "The image provider changed since this image was generated. Regenerate the whole message instead.", { retryable: false }));
      // The zoom draft (prompts, centers, artist / outfit picks) is the base; explicit request overrides win per field.
      const draft = sidecar.drafts[slotId]?.overrides;
      const explicit = job.regenerate?.overrides;
      const overrides = draft || explicit ? { ...(draft ?? {}), ...(explicit ?? {}) } : undefined;
      const keepSeed = !!overrides?.seedFixed;
      const rebuilt = await applyArtistAndOutfits(chatId, record, overrides);
      const request = regenerationRequest(record, overrides, keepSeed, config, slotId, rebuilt, !!explicit);
      if (request.provider === "comfy-ui" && target.sceneLayoutEnabled) {
        if (overrides?.useSceneLayout !== false && record.sceneLayout) {
          const original = readLayout(record.sceneLayout);
          const edit = explicit?.sceneLayoutEdit;
          if (edit) {
            const scene = original && edit.entryId === source.entryId && source.entryId === record.entryId
              ? readLayoutEdit(original, edit.scene) : undefined;
            if (!scene) fail("conflict", "This layout no longer matches the selected image. Reopen it before adjusting the shot.");
            request.sceneLayout = scene;
          } else request.sceneLayout = original;
        }
        const ref = readSceneReference(record.sceneReference);
        if (ref && config.runtime.comfyuiCharacterReferenceEnabled && ref.connectionId === target.connectionId
            && ref.workflowId === (target.comfyuiWorkflowId ?? "") && !overrides?.excludedCharacterIndexes?.length
            && !(ref.role === "outfit" && Object.keys(overrides?.outfitByActor ?? {}).length)) {
          try {
            const source = await services.imageBytes.getAsset(ref.asset, { signal });
            request[ref.role === "outfit" ? "outfitReference" : "characterReference"] = { ...source, inlayAsset: ref.asset };
            request.reuseSceneReference = true;
          } catch (error) {
            if (signal.aborted) throw error;
            services.events.emit("notice", { tone: "warning", key: "scene-ref:" + record.entryId,
              message: "The original reference is unavailable. Regenerating without that asset." });
          }
        }
      }
      const chat = await getChat(chatId);
      const messages = await loadMessages(services.host, chatId);
      const characterId = await speakingCharacterId(services, chat, findMessage(messages, job.target.messageId).view);
      const document = await services.storage.loadCharacterDocument(characterId);
      const effective = resolveEffectiveConfig(config, { characterId, document });
      const rating = resolveFixedRating(effective);
      // AM 0.9.90 `uvt$990` (N 163822): without forced coordinates, the toolbar's AI coordinates setting decides.
      if (request.provider === "novelai" && rec(request.config).forceCharacterCoordinates !== true)
        (request.config as Rec).useCoords = effectiveAnalysisExecution(config.runtime, effective).aiCoordinates;
      const result = await engine.dispatch(request, {
        engineProvider: record.engineProvider as "novelai",
        purpose: "regenerate",
        connectionId: target.connectionId,
        model: target.model,
        ownerChatId: chatId,
        ownerCharacterId: characterId,
        comfyuiWorkflowId: target.comfyuiWorkflowId,
        forceRating: () => rating,
        onProgress: (p) => {
          job.snapshot.progress = { ...phaseProgress("generating", { regenerate: true, imageIndex: 0, imageCount: 1 }), ...(p.queue ? { queue: p.queue } : {}) };
          emitProgress(job);
        },
      }, config, {
        signal,
        // AM regeneration (123276): image request retries update the job (retry counter + retry errors).
        onRetry: (retry, errors) => {
          setRetryErrors(job, { engine: errors as GenerationRetryError[] });
          if (retry) job.snapshot.progress = { ...job.snapshot.progress, retry: { attempt: retry.attempt, total: retry.total }, retryCount: `${retry.attempt}/${retry.total}` };
          emitProgress(job);
        },
      });
      if (signal.aborted) throw new DOMException("Regeneration was cancelled.", "AbortError");
      await targetGuard(job.target)();
      const meta = rec(result.providerMetadata);
      const imageId = str(meta.imageId) || str(result.requestId);
      if (!imageId) throw new Error("The image provider returned no image id.");
      // Keep the label of the image being regenerated (same slot, same name as the first run), else the actor's name.
      const sourceLabel = /^(.+?)\.__am__\./u.exec(source.assetName ?? "")?.[1] ?? "";
      const label = sourceLabel || record.actors.find((a) => a.kind !== "persona")?.identityName || record.actors[0]?.identityName || "Character";
      const assetName = createGeneratedAssetName({ label, kind: "chat", ...(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(imageId) ? { id: imageId } : {}) });
      const width = Math.max(0, Math.round(Number(result.width) || 0));
      const height = Math.max(0, Math.round(Number(result.height) || 0));
      const entry: HistoryEntry = {
        entryId: `generated:${assetName}`,
        slotId,
        kind: "generated",
        assetName,
        savedPath: imageResultUrl(imageId),
        extension: str(result.extension) || "png",
        createdAt: now(),
        width,
        height,
        generationOrigin: "regenerate",
        parentEntryId: source.entryId,
      };
      setPhase(job, "committing");
      const written = await services.storage.updateChatData(chatId, (d) => {
        const tree = appendGeneratedEntry(d.history, { slotId, messageKey: job.planKey, revisionId: resolved.revision.revisionId, entry, selectAsDefault: true });
        const plan = findPlan(d, job.planKey);
        storePlanAndTree(d, plan, tree);
        return d;
      });
      const finalized = rec(result.finalizedPrompt);
      // The new record's NovelAI config follows the request: the new artist's tracked segment (a later artist change looks
      // for it in the prompt) and only the characters sent. The slot's zoom draft follows those characters' new positions.
      const excluded = new Set(overrides?.excludedCharacterIndexes ?? []);
      const cfg = rec(record.novelAIConfig);
      const novelAIConfig = record.novelAIConfig && {
        ...cfg,
        ...rebuilt.configPatch,
        ...(rebuilt.trackedArtist ? { nonArtistPromptWeightArtist: rebuilt.trackedArtist } : {}),
        ...(Array.isArray(cfg.characterPrompts) ? { characterPrompts: cfg.characterPrompts.filter((_c, i) => !excluded.has(i)) } : {}),
      };
      await updateSidecar(services.storage, chatId, (s) => {
        const draft = s.drafts[slotId]?.overrides;
        if (draft && excluded.size) {
          const next = compactDraft(draft, record.characters.length, excluded);
          if (Object.keys(next).length) s.drafts[slotId] = { overrides: next, updatedAt: now() };
          else delete s.drafts[slotId];
        }
        s.records[entry.entryId] = {
          ...record,
          entryId: entry.entryId,
          imageId,
          assetName,
          createdAt: entry.createdAt,
          seed: str(result.seed),
          seedFixed: keepSeed,
          width,
          height,
          sizeId: overrides?.sizeId ?? record.sizeId,
          positivePrompt: str(result.effectivePrompt) || str(finalized.positivePrompt) || String(request.prompt ?? ""),
          negativePrompt: String(request.negativePrompt ?? ""),
          sentParameters: rec(meta.sentParameters),
          sceneLayout: readLayout(meta.sceneLayout),
          sceneReference: readSceneReference(meta.sceneReference),
          ...(meta.novelaiSampling ? { novelaiSampling: meta.novelaiSampling as GenerationRecord["novelaiSampling"] } : {}),
          generationOrigin: "regenerate",
          parentEntryId: source.entryId,
          actors: rebuilt.actors,
          ...(rebuilt.artistId ? { artistId: rebuilt.artistId } : {}),
          ...(novelAIConfig ? { novelAIConfig } : {}),
          characters: (request.config && Array.isArray((request.config as Rec).characterPrompts) ? ((request.config as Rec).characterPrompts as Rec[]) : []).map((ch, i) => ({
            prompt: str(ch.prompt),
            negativePrompt: str(ch.uc),
            actorIndex: Number.isFinite(Number(ch.actorIndex)) ? Number(ch.actorIndex) : i,
            centerX: Number(ch.centerX ?? 0.5),
            centerY: Number(ch.centerY ?? 0.5),
            ...(ch.coordinateMode ? { coordinateMode: String(ch.coordinateMode) } : {}),
          })),
        };
      }, written.history).catch((e) => log("warn", "Generation records could not be saved", toRpcError(e)));
      job.snapshot.completedSlots = 1;
      await publishCommitted(chatId, job.planKey);
      emitChanged(chatId, [job.planKey]);
      finishJob(job, "completed", "success");
    } catch (e) {
      if (signal.aborted || isCancellation(e)) finishJob(job, "cancelled", "cancelled");
      else {
        const error = errorOf(e);
        finishJob(job, "failed", "error", { ...error, ...(error.messageKo ? {} : {}) });
        log("warn", "Image regeneration failed", error);
      }
    } finally {
      const key = k(chatId, slotId);
      if (slotJobs.get(key) === job) slotJobs.delete(key);
      emitChanged(chatId, [job.planKey]);
    }
  };

  /* ---------------------------------------------------------------- cleanup (generated images of removed entries) */

  const cleanupImages = async (chatId: string, removed: Array<{ assetName: string; imageId: string }>, tree: HistoryTree): Promise<{ cleanup: AssetCleanupResult[]; failed: Array<{ assetName: string; imageId: string }> }> => {
    const referenced = new Set(Object.values(tree.entriesById).map((e) => imageIdFromResultUrl(e.savedPath) ?? ""));
    const cleanup: AssetCleanupResult[] = [];
    const toDelete = removed.filter((r) => {
      if (!r.imageId) {
        cleanup.push({ assetName: r.assetName, status: "unknown" });
        return false;
      }
      if (referenced.has(r.imageId)) {
        cleanup.push({ assetName: r.assetName, status: "shared" });
        return false;
      }
      return true;
    });
    const failed: Array<{ assetName: string; imageId: string }> = [];
    if (toDelete.length) {
      let statuses: Array<{ imageId: string; status: "removed" | "unknown" | "failed" }>;
      try {
        statuses = await services.images.deleteImages(toDelete.map((r) => r.imageId));
      } catch {
        statuses = toDelete.map((r) => ({ imageId: r.imageId, status: "failed" as const }));
      }
      for (const r of toDelete) {
        const status = statuses.find((s) => s.imageId === r.imageId)?.status ?? "failed";
        cleanup.push({ assetName: r.assetName, status });
        if (status === "failed") failed.push(r);
      }
    }
    return { cleanup, failed };
  };

  const removedFrom = (before: HistoryTree, after: HistoryTree, entryIds: string[]) =>
    entryIds.flatMap((id) => {
      const e = before.entriesById[id];
      return e && e.kind === "generated" && !after.entriesById[id] ? [{ assetName: e.assetName, imageId: imageIdFromResultUrl(e.savedPath) ?? "" }] : [];
    });

  /* ---------------------------------------------------------------- zoom */

  /** Records of removed providers ("chan-server", the former "generic" ones) show as "other" (viewable, not regenerable). */
  const providerOf = (record: GenerationRecord | null): ZoomDetails["generationProvider"] =>
    !record ? "novelai" : record.engineProvider === "comfy-ui" ? "comfy-ui" : record.engineProvider === "chan-server" || record.engineProvider === "generic" ? "other" : "novelai";

  interface SectionChoices {
    artists?: { id: string; label: string }[];
    outfitsByActor?: Map<number, { key: string; choices: { id: string; label: string }[] }>;
  }

  /** Form (with outfits) of each record actor: persona forms from the global persona settings, else the owner's document. */
  const formsByActor = async (record: GenerationRecord, chatId: string, config: InlayConfig) => {
    const out = new Map<number, { id: string; outfits: Array<{ id: string; label: string } & Rec> }>();
    const chat = await getChat(chatId).catch(() => null);
    for (const actor of record.actors) {
      if (!actor.identityKey) continue;
      try {
        let forms;
        if (actor.identityKey.startsWith("persona::"))
          forms = resolvePersonaForms(config.characterPrompt.personaSettings, config.characterPrompt.personaGender, actor.identityKey.slice(9));
        else {
          const owner = actor.identityKey.includes("::") ? actor.identityKey.split("::")[0]! : (chat?.characterId ?? "");
          const document = owner ? await services.storage.loadCharacterDocument(owner) : null;
          forms = resolveFormCollection(document?.characterPrompt.characterForms ?? {}, actor.identityKey, {} as never);
        }
        const form = forms.forms.find((f) => f.id === actor.selectedFormId) ?? forms.forms.find((f) => f.id === forms.defaultFormId) ?? forms.forms[0];
        if (form) out.set(actor.actorIndex, form as never);
      } catch {
        /* no forms for this actor */
      }
    }
    return out;
  };

  /** Artist list per codec (NovelAI presets + user artists / Anima list) and each actor's form outfits (zoom selects). */
  const choicesFor = async (record: GenerationRecord | null, chatId: string): Promise<SectionChoices> => {
    if (!record) return {};
    const config = await services.storage.loadConfig();
    const artists =
      record.engineProvider === "novelai"
        ? listNovelAIArtists(config.characterPrompt.artistPrompts).map((a) => ({ id: a.id, label: a.displayTitle || a.id }))
        : config.animaArtists.entries.map((a) => ({ id: a.id, label: a.title || a.id }));
    const outfitsByActor = new Map<number, { key: string; choices: { id: string; label: string }[] }>();
    const forms = await formsByActor(record, chatId, config);
    for (const actor of record.actors) {
      const form = forms.get(actor.actorIndex);
      if (form) outfitsByActor.set(actor.actorIndex, { key: actor.identityKey, choices: form.outfits.map((o) => ({ id: o.id, label: o.label || o.id })) });
    }
    return { artists, outfitsByActor };
  };

  const sectionsOf = (record: GenerationRecord | null, draft: RegenerationOverrides | undefined, choices: SectionChoices = {}): ZoomPromptSection[] => {
    if (!record) return [];
    const artist = choices.artists ? { artistChoices: choices.artists, selectedArtistId: draft?.artistId ?? record.artistId ?? "" } : {};
    const outfitOf = (i: number) => {
      const o = choices.outfitsByActor?.get(i);
      if (!o) return {};
      const actor = record.actors.find((a) => a.actorIndex === i);
      return { outfitChoices: o.choices, selectedOutfitId: draft?.outfitByActor?.[o.key] ?? actor?.selectedOutfitId ?? "", actorKey: o.key };
    };
    const overrides = new Map((draft?.sections ?? []).map((s) => [s.id, s] as const));
    const pick = (id: string, value: string, negativeValue: string) => {
      const o = overrides.get(id);
      return { value: o?.value ?? value, negativeValue: o?.negativeValue ?? negativeValue };
    };
    if (record.engineProvider !== "novelai") return [{ id: "provider", target: "provider", label: "Prompt", ...pick("provider", draft?.positivePrompt ?? record.positivePrompt, draft?.negativePrompt ?? record.negativePrompt), ...artist }];
    const chars = charactersOf(record);
    return [
      { id: "main", target: "main", label: "Main prompt", ...pick("main", draft?.positivePrompt ?? record.positivePrompt, draft?.negativePrompt ?? record.negativePrompt), ...artist },
      ...chars.map((c, i): ZoomPromptSection => {
        const center = draft?.centers?.[i];
        return {
          id: `actor:${i}`,
          target: "actor",
          actorIndex: i,
          label: record.actors.find((a) => a.actorIndex === c.actorIndex)?.identityName || `Character ${i + 1}`,
          ...pick(`actor:${i}`, c.prompt, c.uc),
          centerX: center ? center.x : c.centerX,
          centerY: center ? center.y : c.centerY,
          ...outfitOf(c.actorIndex),
        };
      }),
    ];
  };

  const zoomDetails = async (chatId: string, slotId: string, entryId?: string): Promise<ZoomDetails> => {
    const [doc, sidecar] = await Promise.all([services.storage.loadChatData(chatId), readSidecar(services.storage, chatId)]);
    const resolved = resolveHistorySlot(doc.history, { slotId });
    if (!resolved) fail("not-found", `Image History slot not found: ${slotId}`);
    const entry = entryId ? resolved.entries.find((e) => e.entryId === entryId) : resolved.defaultEntry;
    if (!entry) fail("not-found", `Image History entry not found: ${entryId}`);
    const record = sidecar.records[entry.entryId] ?? null;
    const layout = readLayout(record?.sceneLayout);
    const sceneLayoutAvailable = !!layout && await services.images.resolveTarget().then(t => !!t.sceneLayoutEnabled, () => false);
    const draft = sidecar.drafts[slotId]?.overrides;
    const provider = record ? providerOf(record) : entry.kind === "original" ? "original" : "novelai";
    const imageId = imageIdFromResultUrl(entry.savedPath) ?? "";
    const isNovelAI = record?.engineProvider === "novelai";
    const busy = messageBusy(chatId, resolved.message.messageKey);
    return {
      chatId,
      messageKey: resolved.message.messageKey,
      revisionId: resolved.revision.revisionId,
      slotId,
      entryId: entry.entryId,
      kind: entry.kind,
      ...(entry.generationOrigin ? { origin: entry.generationOrigin } : {}),
      assetName: entry.assetName,
      url: entry.savedPath || (imageId ? imageResultUrl(imageId) : ""),
      width: entry.width,
      height: entry.height,
      sizeId: draft?.sizeId ?? record?.sizeId ?? 0,
      seed: draft?.seed ?? record?.seed ?? "",
      seedFixed: draft?.seedFixed ?? false,
      generationProvider: provider,
      ...(layout ? { sceneLayout: layout, sceneLayoutAvailable } : {}),
      promptCodec: provider === "original" ? null : provider === "other" ? "anima-flat" : promptCodecForProvider(provider),
      positivePrompt: draft?.positivePrompt ?? record?.positivePrompt ?? "",
      negativePrompt: draft?.negativePrompt ?? record?.negativePrompt ?? "",
      sections: sectionsOf(record, draft, await choicesFor(record, chatId)),
      // AM 0.9.90 (new:150979): NovelAI coordinates are always on the V5 grid, V4.5-era records included.
      coordinateGrid: isNovelAI ? "v5" : null,
      excludedCharacterIndexes: [...(draft?.excludedCharacterIndexes ?? [])],
      promptDraftActive: !!draft && (draft.positivePrompt !== undefined || draft.negativePrompt !== undefined || !!draft.sections?.length),
      coordinateDraftActive: !!draft && (!!draft.centers?.length || !!draft.excludedCharacterIndexes?.length),
      analyzerText: record?.analyzerText ?? "",
      ...(entry.kind === "generated" ? { selectionSummary: selectionSummaryOf(record?.analysis, record?.actors ?? []) } : {}),
      canEdit: !!record && !busy,
      canDelete: entry.kind === "generated" && !busy,
      canRegenerate: !!record && entry.kind === "generated" && !busy,
      canDeleteSlot: resolved.message.mode === "illustration" && resolved.revision.revisionId === resolved.message.activeRevisionId && !busy,
      history: [...resolved.entries].map((e) => {
        const id = imageIdFromResultUrl(e.savedPath) ?? "";
        return { entryId: e.entryId, kind: e.kind, assetName: e.assetName, url: e.savedPath || (id ? imageResultUrl(id) : ""), createdAt: e.createdAt, selected: e.entryId === resolved.defaultEntry.entryId };
      }),
    };
  };

  const updateDraft = async (chatId: string, slotId: string, change: (current: RegenerationOverrides | undefined) => RegenerationOverrides | undefined) => {
    const doc = await services.storage.loadChatData(chatId);
    if (!doc.history.slotsById[slotId]) fail("not-found", `Image History slot not found: ${slotId}`);
    await updateSidecar(services.storage, chatId, (s) => {
      const next = change(s.drafts[slotId]?.overrides);
      if (next && Object.keys(next).length) s.drafts[slotId] = { overrides: next, updatedAt: now() };
      else delete s.drafts[slotId];
    });
  };

  const channelsOf = (record: GenerationRecord) => [
    { id: "main", kind: "main", label: "Main prompt", positive: record.positivePrompt, negative: record.negativePrompt },
    ...charactersOf(record).map((c, i) => ({ id: `actor:${i}`, kind: "actor", label: record.actors.find((a) => a.actorIndex === c.actorIndex)?.identityName || `Character ${i + 1}`, actorIndex: i, positive: c.prompt, negative: c.uc })),
  ];

  /* ---------------------------------------------------------------- host events */

  /**
   * In-memory state keyed by message follows a deletion (errors, retry snapshots, split revisions, replayed outfits,
   * finished jobs): `fate` gives the key's new value (null: removed, undefined: not this message); a moved key is one
   * swipe lower.
   */
  const forgetMessageState = (chatId: string, fate: (key: string) => string | null | undefined) => {
    const prefix = k(chatId, "");
    const rekey = <V>(map: Map<string, V>, scoped: boolean) => {
      const moved: Array<[string, V]> = [];
      for (const [key, value] of map) {
        const next = !scoped || key.startsWith(prefix) ? fate(key) : undefined;
        if (next === undefined) continue;
        map.delete(key);
        if (next !== null) moved.push([next, value]);
      }
      for (const [key, value] of moved) map.set(key, value);
    };
    rekey(retryMemory, true);
    rekey(lastErrors, true);
    rekey(replayOutfits, false);
    for (const [id, job] of jobs) {
      if (job.target.chatId !== chatId) continue;
      const next = fate(job.planKey);
      if (next === undefined) continue;
      if (next === null) {
        jobs.delete(id);
        continue;
      }
      job.planKey = next;
      job.snapshot.messageKey = next;
      job.target = { ...job.target, swipeIndex: job.target.swipeIndex - 1 };
    }
  };

  /** Deletions of one chat run in host order: each one shifts the swipe keys the next one reads. */
  const dropChains = new Map<string, Promise<unknown>>();
  /** chatId \0 messageId -> deletions of the message in flight: no new work on it until they finish (its keys move). */
  const pendingDrops = new Map<string, number>();
  const dropMessageData = (chatId: string, messageId: string, swipe?: number): Promise<void> => {
    const dropKey = k(chatId, messageId);
    pendingDrops.set(dropKey, (pendingDrops.get(dropKey) ?? 0) + 1);
    const run = (dropChains.get(chatId) ?? Promise.resolve()).then(() => dropMessageDataNow(chatId, messageId, swipe));
    const tail = run.catch(() => undefined);
    dropChains.set(chatId, tail);
    void tail.then(() => {
      const n = (pendingDrops.get(dropKey) ?? 1) - 1;
      if (n > 0) pendingDrops.set(dropKey, n);
      else pendingDrops.delete(dropKey);
      if (dropChains.get(chatId) === tail) dropChains.delete(chatId);
    });
    return run;
  };
  /** Resolves when no deletion of the chat is in flight. */
  const dropsSettled = async (chatId: string) => {
    while (dropChains.has(chatId)) await dropChains.get(chatId);
  };
  /** A deletion of the message, or a slot deletion of this message key, is in flight. */
  const messageLocked = (chatId: string, messageId: string, planKey: string) => pendingDrops.has(k(chatId, messageId)) || deletionLocks.has(k(chatId, planKey));

  const dropMessageDataNow = async (chatId: string, messageId: string, swipe?: number) => {
    const matches = (historyId: string) => {
      const p = parseHistoryMessageId(historyId);
      return !!p && p.messageId === messageId && (swipe === undefined || p.swipeIndex === swipe);
    };
    const escaped = messageId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    // Later swipes shift down by one (`<id>@<n>` -> `<id>@<n-1>` in every key / id / checkpoint).
    const shift = (text: string) =>
      swipe === undefined ? text : text.replace(new RegExp(`${escaped}@(\\d+)(?![0-9])`, "gu"), (m, n: string) => (Number(n) > swipe ? `${messageId}@${Number(n) - 1}` : m));
    const fate = (key: string) => {
      const m = new RegExp(`${escaped}@(\\d+)(?![0-9])`, "u").exec(key);
      if (!m) return undefined;
      if (swipe === undefined || Number(m[1]) === swipe) return null;
      const next = shift(key);
      return next === key ? undefined : next;
    };
    // Runs on the removed message / swipe or a later swipe stop first. Their cancel writes (plan status, strip status) land
    // on the old keys before anything moves, so nothing is written back to a key that now belongs to another swipe.
    const stopped = [...messageJobs.values(), ...slotJobs.values()].filter(
      (job) => job.target.chatId === chatId && job.target.messageId === messageId && (swipe === undefined || job.target.swipeIndex >= swipe),
    );
    for (const job of stopped) job.controller.abort("message-removed");
    await Promise.allSettled(stopped.map((job) => job.done));
    forgetMessageState(chatId, fate);
    const written = await services.storage.updateChatData(chatId, (doc) => {
      const keys = Object.values(doc.history.messagesByKey).filter((m) => matches(m.messageId)).map((m) => m.messageKey);
      let tree = doc.history;
      if (keys.length) tree = mutateHistoryTree(tree, keys.map((messageKey) => ({ type: "delete-message" as const, messageKey })));
      for (const key of Object.keys(doc.plans)) if (matches(doc.plans[key]!.messageId)) delete doc.plans[key];
      for (const key of Object.keys(doc.store.messages)) if (matches(key)) delete doc.store.messages[key];
      storePlanAndTree(doc, null, tree);
      return swipe === undefined ? doc : (JSON.parse(shift(JSON.stringify(doc))) as ChatDataDocument);
    });
    // Generation records / zoom drafts of removed entries and slots go too (qa #10: they grew forever). One write, pruned
    // against the History read inside it, so the records of a run that committed meanwhile stay.
    await services.storage
      .updateJson<PipelineSidecar>(sidecarPath(chatId), emptySidecar(), async (current) =>
        pruneSidecar(JSON.parse(shift(JSON.stringify(current))), (await services.storage.loadChatData(chatId)).history),
      )
      .catch(() => undefined);
    if (swipe !== undefined) {
      // The shifted swipes still carry blocks baked with their old key / swipe id: re-bake them with the new identity.
      const doc = await services.storage.loadChatData(chatId);
      const shifted = Object.values(doc.history.messagesByKey)
        .map((m) => ({ key: m.messageKey, parsed: parseHistoryMessageId(m.messageId) }))
        .filter((m) => m.parsed?.messageId === messageId && m.parsed.swipeIndex >= swipe);
      for (const m of shifted) await publish(chatId, m.key).catch((e) => log("warn", "Re-bake after swipe deletion failed", toRpcError(e)));
    }
    await chatAnalysis.clearForMessage(chatId, messageId, swipe);
    emitChanged(chatId, []);
  };

  const handleGenerationEnded = async (raw: unknown): Promise<void> => {
    const payload = rec(raw);
    tracker.ended(payload);
    republishStale(str(payload.chatId));
    const chatId = str(payload.chatId);
    const generationId = str(payload.generationId);
    let settled: SettleReplyResult = { status: "not-active" };
    let adopted = false;
    try {
      if (disposed || payload.error) {
        if (generationId) chatAnalysis.onHostEvent("GENERATION_STOPPED", payload, chatId);
        return;
      }
      const messageId = str(payload.messageId);
      if (!chatId || !messageId) return;
      const genType = str(payload.generationType).toLowerCase();
      const allowContinue = genType === "continue" && chatAnalysis.hasActiveTurn(chatId, generationId);
      if (!AUTO_GENERATION_TYPES.has(genType) && !allowContinue) return;
      const [settings, config] = await Promise.all([services.storage.loadChatImageGenerationSettings(), services.storage.loadConfig()]);
      if (!settings.autoGenerationEnabled || (config as { enabled?: boolean }).enabled === false) {
        if (generationId) chatAnalysis.onHostEvent("GENERATION_STOPPED", payload, chatId);
        return;
      }
      // AM 215831: no automatic illustration for a chat the user has left (unknown active chat: go ahead).
      const active = await services.sources.getActiveChat();
      if (active && active.chatId !== chatId) {
        if (generationId) chatAnalysis.onHostEvent("GENERATION_STOPPED", payload, chatId);
        return;
      }
      // A message / swipe deletion in flight moves this chat's keys: read the message once it is done.
      await dropsSettled(chatId);
      const messages = await loadMessages(services.host, chatId);
      const { view } = findMessage(messages, messageId);
      if (!view || !isIllustratableMessage(view)) return;
      const target = { chatId, messageId, swipeIndex: view.swipeId };
      const planKey = illustrationMessageKey(toHistoryMessageId(messageId, view.swipeId));
      if (messageBusy(chatId, planKey) || messageLocked(chatId, messageId, planKey)) return;

      settled = await chatAnalysis.settleReply({
        chatId,
        generationId,
        messageId,
        swipeIndex: view.swipeId,
        content: view.content,
        generationType: genType,
      });
      if (settled.status === "discarded") return;
      // Older hosts can omit the ID on ENDED. Retire the exact turn
      // selected under the message and swipe checks in settleReply.
      const streamId = settled.status === "settled" ? settled.generationId : generationId;
      if (streamId) clearStreamingJob(streamId, "completed");

      if (settings.illustrationSource === "chat") {
        if (settled.status === "settled") {
          adopted = true;
          startMessageJob(target, planKey, { automatic: true, chatAnalysisSettled: settled });
          return;
        }
        if (settled.status === "missing" || settled.status === "error") {
          startMessageJob(target, planKey, { automatic: true, chatAnalysisError: settled.error });
          return;
        }
        // No active intercepted turn was recorded (e.g. host skipped interceptor) -> report AM ej_94 cleanly.
        startMessageJob(target, planKey, {
          automatic: true,
          chatAnalysisError: labelError("provider-error", PIPELINE_TEXT.missingChatAnalysis, { retryable: false }),
        });
        return;
      }

      startMessageJob(target, planKey, { automatic: true });
    } catch (e) {
      log("error", "Automatic illustration generation failed", toRpcError(e));
    } finally {
      // Drop unclaimed starts and turns on early exit (deleted/stale swipe,
      // disabled auto mode or a missing message). Settled turns have already
      // handed their batch to the final job and are no longer in the manager.
      if (generationId) chatAnalysis.onHostEvent("GENERATION_STOPPED", payload, chatId);
      if (!adopted && settled.status === "settled") {
        settled.chatArt?.early?.cancel();
        const orphanIds = [...settled.previewImageIds];
        settled.batch?.cancel();
        if (orphanIds.length) {
          void services.storage
            .loadChatData(chatId)
            .then((doc) => cleanupImages(chatId, orphanIds.map((imageId) => ({ imageId, assetName: `stream-preview:${imageId}` })), doc.history))
            .catch(() => undefined);
        }
      }
    }
  };

  const handleHostEvent = async (event: string, raw: unknown): Promise<void> => {
    const payload = rec(raw);
    const chatId = str(payload.chatId) || str(rec(payload.message).chat_id);
    chatAnalysis.onHostEvent(event, payload, chatId);
    switch (event) {
      case "GENERATION_STARTED":
        tracker.started(payload);
        return;
      case "STREAM_TOKEN_RECEIVED":
      case "GENERATION_IN_PROGRESS":
        return;
      case "GENERATION_STOPPED":
        tracker.ended(payload);
        republishStale(chatId);
        return;
      case "GENERATION_ENDED":
        return handleGenerationEnded(raw);
      case "MESSAGE_EDITED":
      case "SWIPE_EDITED": {
        if (!chatId || !cardCommits.size || disposed) return;
        const message = rec(payload.message);
        const id = str(message.id);
        const swipe = Number(message.swipe_id);
        if (!id || !Number.isSafeInteger(swipe) || typeof message.content !== "string") return;
        const key = illustrationMessageKey(toHistoryMessageId(id, swipe));
        const token = k(chatId, key);
        const card = cardCommits.get(token);
        if (!card || card.published === undefined) return;
        if (card.expires <= now() || card.repairs >= 3 || tracker.isStreaming(chatId, id)) {
          cardCommits.delete(token);
          return;
        }
        // A delayed host event must not overwrite a newer edit or a manual
        // removal. Ignore our own echo before doing any additional reads.
        if (message.content === card.published) return;
        const current = findMessage(await loadMessages(services.host, chatId), id).view;
        if (!current || current.swipeId !== swipe || swipeContent(current, swipe) !== message.content ||
            cardCommits.get(token) !== card) return;
        if (!changedCardLayer(card, message.content)) {
          cardCommits.delete(token);
          return;
        }
        // Replace the guard, so an older queued retry cannot publish over us.
        const repair = { ...card, expected: message.content, repairs: card.repairs + 1 };
        cardCommits.set(token, repair);
        if (await publishCommitted(chatId, key, repair) === "published") emitChanged(chatId, [key]);
        return;
      }
      case "MESSAGE_DELETED": {
        const ids = [str(payload.messageId), str(rec(payload.message).id), ...(Array.isArray(payload.messageIds) ? payload.messageIds.map(str) : [])].filter(Boolean);
        for (const id of ids) if (chatId) await dropMessageData(chatId, id).catch((e) => log("warn", "Message data cleanup failed", toRpcError(e)));
        return;
      }
      case "MESSAGE_SWIPED": {
        const message = rec(payload.message);
        if (payload.action === "deleted" && chatId && str(message.id) && Number.isSafeInteger(payload.swipeId))
          await dropMessageData(chatId, str(message.id), Number(payload.swipeId)).catch((e) => log("warn", "Swipe data cleanup failed", toRpcError(e)));
        else if (chatId) emitChanged(chatId, []);
        return;
      }
      case "CHARACTER_EDITED": {
        const id = str(payload.characterId) || str(payload.id) || str(rec(payload.character).id);
        services.sources.invalidate(id || undefined);
        return;
      }
      default:
        return;
    }
  };

  /* ---------------------------------------------------------------- public API */

  const api: ChatPipeline = {
    handleGenerationEnded,
    handleHostEvent,
    stripForInterceptor: (messages) => stripForInterceptor(messages),
    interceptRequest: (messages, context) => chatAnalysis.interceptRequest(messages, context),
    syncDisplayRegex: (enabled) => chatAnalysis.syncDisplayRegex(enabled),
    publish: (chatId, messageKey) => publish(chatId, messageKey),

    async recover() {
      void chatAnalysis.syncDisplayRegex().catch(() => undefined);
      let files: string[] = [];
      try {
        files = await services.storage.list("chats/");
      } catch {
        return;
      }
      const chatIds = [...new Set(files.flatMap((f) => {
        // Chats with chat data.
        const m = /(?:^|\/)([^/]+)\/chat-data\.json$/u.exec(f.replace(/\\/gu, "/"));
        if (!m) return [];
        try {
          return [decodeURIComponent(m[1]!)];
        } catch {
          return [m[1]!];
        }
      }))];
      for (const chatId of chatIds) {
        try {
          const doc = await services.storage.loadChatData(chatId);
          const stale = Object.values(doc.plans).filter((p) => p.status === "generating" && !messageJobs.has(k(chatId, p.key)));
          if (!stale.length) continue;
          await services.storage.updateChatData(chatId, (d) => {
            for (const p of Object.values(d.plans))
              if (p.status === "generating" && !messageJobs.has(k(chatId, p.key))) d.plans[p.key] = { ...p, status: "error", error: PIPELINE_TEXT.interrupted.en };
            return d;
          });
          emitChanged(chatId, stale.map((p) => p.key));
        } catch (e) {
          log("warn", "Interrupted job recovery failed", { chatId, error: toRpcError(e) });
        }
      }
    },

    dispose() {
      disposed = true;
      chatAnalysis.dispose();
      streamingJobs.clear();
      for (const job of jobs.values()) if (!job.controller.signal.aborted) job.controller.abort("pipeline-disposed");
      for (const r of publishRetries.values()) clearTimeout(r.timer);
      publishRetries.clear();
      cardCommits.clear();
      stalePublishes.clear();
      tracker.clear();
      engine.dispose();
    },

    async start(params) {
      if (disposed) fail("unsupported", "The pipeline was disposed.");
      const chatId = str(params.chatId);
      const messageId = str(params.messageId);
      const swipeIndex = Number(params.swipeIndex);
      if (!chatId || !messageId || !Number.isSafeInteger(swipeIndex) || swipeIndex < 0) fail("bad-request", "chatId, messageId and swipeIndex are required.");
      const planKey = illustrationMessageKey(toHistoryMessageId(messageId, swipeIndex));
      if (messageBusy(chatId, planKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.busy));
      // The swipe index is the host's, after any deletion it already did: wait until our data has moved the same way.
      await dropsSettled(chatId);
      const messages = await loadMessages(services.host, chatId);
      if (!isIllustratableMessage(findMessage(messages, messageId).view, swipeIndex)) throw new RpcFailure(labelError("not-found", PIPELINE_TEXT.messageMissing));
      // Checked again: another start (or the automatic run, or a deletion) may have begun while the messages loaded.
      if (messageBusy(chatId, planKey) || messageLocked(chatId, messageId, planKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.busy));
      const job = startMessageJob({ chatId, messageId, swipeIndex }, planKey, {
        automatic: false,
        ...(params.attemptKind ? { attemptKind: params.attemptKind } : {}),
        ...(params.countPolicy ? { countPolicy: params.countPolicy } : {}),
      });
      return { jobId: job.snapshot.jobId, messageKey: planKey };
    },

    cancel(params) {
      if (!params.jobId && !params.chatId && !params.messageKey) fail("bad-request", "jobId, chatId or messageKey is required.");
      if (params.jobId?.startsWith("stream:")) {
        const genId = params.jobId.slice("stream:".length);
        const snap = streamingJobs.get(genId);
        chatAnalysis.onHostEvent("GENERATION_STOPPED", { generationId: genId }, snap?.chatId ?? params.chatId ?? "");
        return;
      }
      const list = [...jobs.values()].filter(
        (j) =>
          (j.snapshot.status === "queued" || j.snapshot.status === "running") &&
          (params.jobId ? j.snapshot.jobId === params.jobId : (!params.chatId || j.target.chatId === params.chatId) && (!params.messageKey || j.planKey === params.messageKey)),
      );
      for (const job of list) job.controller.abort("user-cancelled");
    },

    async retry(jobId) {
      const job = jobs.get(jobId) ?? fail("not-found", `Job not found: ${jobId}`);
      if (job.snapshot.status === "queued" || job.snapshot.status === "running") throw new RpcFailure(labelError("busy", PIPELINE_TEXT.busy));
      // Dismissed only once the retry is accepted: a refused retry keeps the failed job (and its Retry button) listed.
      if (job.kind === "regenerate") {
        const next = await api.regenerateSlot({ chatId: job.target.chatId, messageKey: job.planKey, slotId: job.slotId!, ...(job.regenerate?.entryId ? { entryId: job.regenerate.entryId } : {}), ...(job.regenerate?.overrides ? { overrides: job.regenerate.overrides } : {}) });
        job.dismissed = true;
        return next;
      }
      if (messageBusy(job.target.chatId, job.planKey) || messageLocked(job.target.chatId, job.target.messageId, job.planKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.busy));
      job.dismissed = true;
      const next = job.kind === "revision" && job.revision
        ? startMessageJob(job.target, job.planKey, { automatic: false, attemptKind: "regenerate", revision: job.revision }, "revision")
        : startMessageJob(job.target, job.planKey, { automatic: false, attemptKind: "retry" });
      return { jobId: next.snapshot.jobId };
    },

    async restart(jobId) {
      const job = jobs.get(jobId) ?? fail("not-found", `Job not found: ${jobId}`);
      if (messageBusy(job.target.chatId, job.planKey) || messageLocked(job.target.chatId, job.target.messageId, job.planKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.busy));
      // The job's own run first (what its Restart button offered), else the message's snapshot (AM `ee`). AM 0.9.91 also
      // hands the restart the original run's analysis preparation (179676), so the analyzer stays the one it failed with.
      const from = job.retryFrom?.settings ? job.retryFrom : retryMemory.get(k(job.target.chatId, job.planKey));
      const snapshot = from?.settings;
      if (!snapshot) throw new RpcFailure(labelError("conflict", PIPELINE_TEXT.noRestartSnapshot));
      job.dismissed = true;
      const next = startMessageJob(job.target, job.planKey, {
        automatic: false,
        attemptKind: "reroll",
        settings: snapshot,
        ...(from?.analysisConfig !== undefined ? { analysisConfig: from.analysisConfig } : {}),
      });
      return { jobId: next.snapshot.jobId };
    },

    dismiss(jobId) {
      const job = jobs.get(jobId);
      if (!job) return;
      if (job.snapshot.status === "queued" || job.snapshot.status === "running") job.dismissed = true;
      else jobs.delete(jobId);
    },

    listActive(chatId) {
      const activeStreams = [...streamingJobs.values()]
        .filter((s) => !chatId || s.chatId === chatId)
        .map((s) => jsonClone(s));
      return [
        ...activeStreams,
        ...[...jobs.values()]
          .filter((j) => !j.dismissed && (!chatId || j.target.chatId === chatId) && (j.snapshot.status === "queued" || j.snapshot.status === "running" || j.snapshot.canRetry))
          .map((j) => jsonClone(j.snapshot)),
      ];
    },

    async regenerateSlot(params) {
      const chatId = str(params.chatId);
      // The slot is resolved after any message / swipe deletion in flight has moved the chat's keys.
      await dropsSettled(chatId);
      const doc = await services.storage.loadChatData(chatId);
      const resolved = resolveHistorySlot(doc.history, { slotId: params.slotId, messageKey: params.messageKey });
      if (!resolved) fail("not-found", `Image History slot not found: ${params.slotId}`);
      if (params.entryId && !resolved.entries.some((e) => e.entryId === params.entryId)) fail("not-found", `Image History entry not found: ${params.entryId}`);
      const target = resolved.message.mode === "illustration" ? targetOfKey(chatId, resolved.message.messageKey) : (() => {
        const p = parseHistoryMessageId(resolved.message.messageId) ?? fail("bad-request", "Invalid message id.");
        return { chatId, messageId: p.messageId, swipeIndex: p.swipeIndex };
      })();
      const slotKey = k(chatId, params.slotId);
      if (slotJobs.has(slotKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.regenerationRunning));
      if (messageJobs.has(k(chatId, resolved.message.messageKey)) || messageLocked(chatId, target.messageId, resolved.message.messageKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.busy));
      const job = createJob({ target, planKey: resolved.message.messageKey, kind: "regenerate", attemptKind: "regenerate", slotId: params.slotId, requestedCount: 1 });
      job.regenerate = { ...(params.entryId ? { entryId: params.entryId } : {}), ...(params.overrides ? { overrides: params.overrides } : {}) };
      slotJobs.set(slotKey, job);
      emitProgress(job);
      job.done = runRegenerate(job);
      return { jobId: job.snapshot.jobId };
    },

    async getHistory(chatId, messageKeys) {
      const doc = await services.storage.loadChatData(chatId);
      const plans: Record<string, IllustrationPlan> = {};
      const keys = new Set([...Object.keys(doc.plans), ...Object.values(doc.history.messagesByKey).filter((m) => m.mode === "illustration").map((m) => m.messageKey)]);
      for (const key of keys) {
        if (messageKeys?.length && !messageKeys.includes(key)) continue;
        const plan = findPlan(doc, key);
        if (plan) plans[key] = plan;
      }
      if (!messageKeys?.length) return { tree: doc.history, plans };
      const wanted = new Set(messageKeys);
      const slotsById = Object.fromEntries(Object.entries(doc.history.slotsById).filter(([, s]) => wanted.has(s.messageKey)));
      return {
        tree: {
          chatKey: doc.history.chatKey,
          messagesByKey: Object.fromEntries(Object.entries(doc.history.messagesByKey).filter(([key]) => wanted.has(key))),
          slotsById,
          entriesById: Object.fromEntries(Object.entries(doc.history.entriesById).filter(([, e]) => !!slotsById[e.slotId])),
        },
        plans,
      };
    },

    async selectEntry(chatId, slotId, entryId) {
      let messageKey = "";
      await services.storage.updateChatData(chatId, (doc) => {
        const resolved = resolveHistorySlot(doc.history, { slotId });
        if (!resolved) fail("not-found", `Image History slot not found: ${slotId}`);
        if (!resolved.entries.some((e) => e.entryId === entryId)) fail("not-found", `Image History entry not found: ${entryId}`);
        messageKey = resolved.message.messageKey;
        if (resolved.defaultEntry.entryId === entryId) return doc;
        const tree = mutateHistoryTree(doc.history, [{ type: "set-default-entry", messageKey, revisionId: resolved.revision.revisionId, slotId, entryId }]);
        storePlanAndTree(doc, findPlan({ ...doc, history: tree }, messageKey), tree);
        return doc;
      });
      if (messageKey.startsWith("illustration:")) await publish(chatId, messageKey);
      emitChanged(chatId, [messageKey]);
    },

    async selectRevision(chatId, messageKey, revisionId) {
      await services.storage.updateChatData(chatId, (doc) => {
        const message = doc.history.messagesByKey[messageKey];
        if (!message || !message.revisions.some((r) => r.revisionId === revisionId)) fail("not-found", `Image History revision not found: ${revisionId}`);
        if (message.activeRevisionId === revisionId) return doc;
        const tree = mutateHistoryTree(doc.history, [{ type: "set-active-revision", messageKey, revisionId }]);
        storePlanAndTree(doc, findPlan({ ...doc, history: tree }, messageKey), tree);
        return doc;
      });
      if (messageKey.startsWith("illustration:")) await publish(chatId, messageKey);
      emitChanged(chatId, [messageKey]);
    },

    async deleteEntry(chatId, entryId) {
      let before: HistoryTree | null = null;
      let messageKey = "";
      let fallbackEntryId: string | null = null;
      const written = await services.storage.updateChatData(chatId, (doc) => {
        const entry = doc.history.entriesById[entryId];
        if (!entry) fail("not-found", `Image History entry not found: ${entryId}`);
        if (entry.kind !== "generated") fail("bad-request", "Image History original entries cannot be deleted.");
        const slot = doc.history.slotsById[entry.slotId];
        messageKey = slot?.messageKey ?? "";
        if (slotJobs.has(k(chatId, entry.slotId)) || messageJobs.has(k(chatId, messageKey))) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.deleteBusy));
        before = doc.history;
        const tree = deleteGeneratedEntry(doc.history, entryId);
        fallbackEntryId = resolveHistorySlot(tree, { slotId: entry.slotId })?.defaultEntry.entryId ?? null;
        storePlanAndTree(doc, findPlan({ ...doc, history: tree }, messageKey), tree);
        return doc;
      });
      const removed = removedFrom(before!, written.history, [entryId]);
      await updateSidecar(services.storage, chatId, () => undefined, written.history).catch(() => undefined);
      if (messageKey.startsWith("illustration:")) await publish(chatId, messageKey);
      const { cleanup } = await cleanupImages(chatId, removed, written.history);
      emitChanged(chatId, [messageKey]);
      return { fallbackEntryId, cleanup };
    },

    async prepareSlotDeletion(chatId, messageKey, slotId) {
      if (messageBusy(chatId, messageKey) || deletionLocks.has(k(chatId, messageKey))) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.deleteBusy));
      const target = targetOfKey(chatId, messageKey);
      if (tracker.isStreaming(chatId, target.messageId)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.deleteBusy));
      const doc = await services.storage.loadChatData(chatId);
      const message = doc.history.messagesByKey[messageKey];
      const resolved = message ? resolveHistorySlot(doc.history, { slotId, messageKey, revisionId: message.activeRevisionId }) : null;
      if (!message || !resolved) fail("not-found", `Image History slot not found: ${slotId}`);
      const previewToken = nextId("slot-delete");
      previews.set(previewToken, {
        chatId,
        messageKey,
        slotId,
        revisionId: resolved.revision.revisionId,
        slotIndex: resolved.slot.slotIndex,
        membership: JSON.stringify(resolved.revisionSlot.entryIds),
        createdAt: now(),
      });
      for (const [token, p] of previews) if (now() - p.createdAt > 10 * 60_000) previews.delete(token);
      return {
        previewToken,
        chatId,
        messageKey,
        slotId,
        imageCount: resolved.entries.length,
        revisionNumber: message.revisions.findIndex((r) => r.revisionId === resolved.revision.revisionId) + 1,
        lastSlot: Object.keys(resolved.revision.slotsById).length === 1,
      };
    },

    async deleteSlot(previewToken) {
      const preview = previews.get(previewToken) ?? fail("not-found", "The slot deletion preview expired. Open the dialog again.");
      const lockKey = k(preview.chatId, preview.messageKey);
      if (deletionLocks.has(lockKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.deleteRunning));
      if (messageBusy(preview.chatId, preview.messageKey)) throw new RpcFailure(labelError("busy", PIPELINE_TEXT.deleteBusy));
      deletionLocks.add(lockKey);
      try {
        let before: HistoryTree | null = null;
        let entryIds: string[] = [];
        const written = await services.storage.updateChatData(preview.chatId, (doc) => {
          const resolved = resolveHistorySlot(doc.history, { slotId: preview.slotId, messageKey: preview.messageKey, revisionId: preview.revisionId });
          if (!resolved || JSON.stringify(resolved.revisionSlot.entryIds) !== preview.membership)
            fail("conflict", "The slot changed after the deletion preview. Open the dialog again.");
          before = doc.history;
          entryIds = [...resolved.revisionSlot.entryIds];
          const tree = mutateHistoryTree(doc.history, [{ type: "delete-slot", messageKey: preview.messageKey, revisionId: preview.revisionId, slotIndex: preview.slotIndex }]);
          storePlanAndTree(doc, findPlan({ ...doc, history: tree }, preview.messageKey), tree);
          return doc;
        });
        previews.delete(previewToken);
        await updateSidecar(services.storage, preview.chatId, () => undefined, written.history).catch(() => undefined);
        const published = await publish(preview.chatId, preview.messageKey).catch(() => "missing" as const);
        const { cleanup, failed } = await cleanupImages(preview.chatId, removedFrom(before!, written.history, entryIds), written.history);
        const cleanupId = nextId("cleanup");
        if (failed.length) cleanups.set(cleanupId, { chatId: preview.chatId, imageIds: failed });
        emitChanged(preview.chatId, [preview.messageKey]);
        return { cleanup, cleanupId, ...(published !== "published" ? { projectionWarning: "The message text could not be updated yet (the message is missing or still streaming)." } : {}) };
      } finally {
        deletionLocks.delete(lockKey);
      }
    },

    async retryCleanup(cleanupId) {
      const record = cleanups.get(cleanupId) ?? fail("not-found", "No pending image cleanup for this id.");
      const doc = await services.storage.loadChatData(record.chatId);
      const { cleanup, failed } = await cleanupImages(record.chatId, record.imageIds, doc.history);
      if (failed.length) cleanups.set(cleanupId, { ...record, imageIds: failed });
      else cleanups.delete(cleanupId);
      return { cleanup };
    },

    getZoomDetails: (chatId, slotId, entryId) => zoomDetails(chatId, slotId, entryId),

    async saveDraft(chatId, slotId, overrides) {
      await updateDraft(chatId, slotId, (current) => ({ ...(current ?? {}), ...jsonClone(overrides) }));
      return zoomDetails(chatId, slotId);
    },

    async clearDraft(chatId, slotId, part) {
      await updateDraft(chatId, slotId, (current) => {
        if (!current || part === "all") return undefined;
        const next = { ...current };
        if (part === "prompts") {
          delete next.positivePrompt;
          delete next.negativePrompt;
          delete next.sections;
        } else {
          delete next.centers;
          delete next.excludedCharacterIndexes;
        }
        return next;
      });
      return zoomDetails(chatId, slotId);
    },

    async importViewed(chatId, slotId, entryId, what) {
      const record = (await recordFor(chatId, entryId)) ?? fail("not-found", "The viewed image has no stored generation record.");
      await updateDraft(chatId, slotId, (current) => {
        const next: RegenerationOverrides = { ...(current ?? {}) };
        if (what === "seed") Object.assign(next, { seed: record.seed, seedFixed: true });
        else
          Object.assign(next, {
            positivePrompt: record.positivePrompt,
            negativePrompt: record.negativePrompt,
            sections: sectionsOf(record, undefined).map((s) => ({ id: s.id, value: s.value, negativeValue: s.negativeValue })),
          });
        return next;
      });
      return zoomDetails(chatId, slotId);
    },

    async requestAiPromptEdit(chatId, slotId, entryId, request) {
      const instruction = str(request.instruction);
      if (!instruction) throw new RpcFailure(labelError("bad-request", PIPELINE_TEXT.editInstructionEmpty));
      if (instruction.length > 2000) throw new RpcFailure(rpcError("bad-request", "The AI image edit request must be 2,000 characters or less.", { messageKo: "AI 이미지 수정 요청은 2,000자 이하여야 합니다." }));
      const doc = await services.storage.loadChatData(chatId);
      const resolved = resolveHistorySlot(doc.history, { slotId });
      if (!resolved || !resolved.entries.some((e) => e.entryId === entryId)) fail("not-found", `Image History entry not found: ${entryId}`);
      if (resolved.message.mode !== "illustration") fail("unsupported", "AI prompt edit is available for illustration messages only.");
      const record = await recordFor(chatId, entryId);
      if (!record) throw new RpcFailure(rpcError("unsupported", "Could not load the regeneration settings of the selected image.", { messageKo: "선택한 이미지의 재생성 설정을 불러오지 못했습니다." }));
      if (request.imageToImage && record.engineProvider !== "novelai")
        throw new RpcFailure(rpcError("unsupported", "i2i is available for NovelAI images only.", { messageKo: "i2i는 NovelAI 이미지에서만 사용할 수 있습니다." }));
      const proposalId = nextId("ai-edit");
      proposals.set(proposalId, { chatId, slotId, entryId, request: { ...request, instruction }, createdAt: now() });
      while (proposals.size > 32) proposals.delete(proposals.keys().next().value!);
      // Asset Maid's proposal (zxe `Dt` 162148) is the instruction + seed + i2i options; the analyzer revises the prompts
      // when the proposal is applied (revision run, AM `Fr` 173977).
      return {
        proposalId,
        positivePrompt: record.positivePrompt,
        negativePrompt: record.negativePrompt,
        sections: sectionsOf(record, undefined),
        explanation: `The analyzer will revise this image with the instruction: "${instruction}".`,
      };
    },

    async applyAiPromptEdit(chatId, slotId, proposalId) {
      const proposal = proposals.get(proposalId);
      if (!proposal || proposal.chatId !== chatId || proposal.slotId !== slotId) fail("not-found", "The AI edit proposal expired. Create it again.");
      await dropsSettled(chatId);
      const doc = await services.storage.loadChatData(chatId);
      const resolved = resolveHistorySlot(doc.history, { slotId });
      if (!resolved || !resolved.entries.some((e) => e.entryId === proposal.entryId))
        throw new RpcFailure(rpcError("conflict", "The image or prompt target changed before the AI edit was applied.", { messageKo: "AI 수정 요청을 적용하기 전에 이미지 또는 prompt 대상이 변경되었습니다." }));
      const planKey = resolved.message.messageKey;
      if (messageBusy(chatId, planKey)) throw new RpcFailure(rpcError("busy", "Another image operation is running.", { messageKo: "다른 이미지 작업이 진행 중입니다." }));
      const target = targetOfKey(chatId, planKey);
      const record = await recordFor(chatId, proposal.entryId);
      if (!record) throw new RpcFailure(rpcError("unsupported", "Could not load the regeneration settings of the selected image."));
      const entry = resolved.entries.find((e) => e.entryId === proposal.entryId)!;
      const imageId = imageIdFromResultUrl(entry.savedPath) ?? record.imageId;
      // Image-gen results live at /api/v1/image-gen/results/<id> (not necessarily a spindle.images id): fetch that URL.
      const imageRef = entry.savedPath?.startsWith("/api/") ? { url: entry.savedPath } : imageId ? { url: imageResultUrl(imageId) } : { imageId };
      const draft = (await readSidecar(services.storage, chatId)).drafts[slotId]?.overrides;
      const req = proposal.request;
      const revision: RevisionInput = {
        slotId,
        revisionId: resolved.revision.revisionId,
        sourceEntryId: proposal.entryId,
        direction: req.instruction,
        currentPrompt: channelsOf(record),
        seed: record.seed,
        seedFixed: !!draft?.seedFixed,
        evidenceKey: [proposal.entryId, entry.assetName, record.positivePrompt.length.toString(36)].join(":"),
        image: async () => ({ type: "image" as const, ...(await services.imageBytes.getImage(imageRef)) }),
        ...(req.imageToImage
          ? {
              imageToImage: async () => (await services.imageBytes.getImage(imageRef)).data,
              imageToImageStrength: Math.min(1, Math.max(0.4, Number(req.strength) || 0.4)),
              imageToImageNoise: Math.min(1, Math.max(0, Number(req.noise) || 0)),
            }
          : {}),
      };
      // Checked again after the reads above: a run started meanwhile (or the same proposal applied twice, or a deletion)
      // keeps the message.
      if (messageBusy(chatId, planKey) || messageLocked(chatId, target.messageId, planKey)) throw new RpcFailure(rpcError("busy", "Another image operation is running.", { messageKo: "다른 이미지 작업이 진행 중입니다." }));
      proposals.delete(proposalId);
      const job = startMessageJob(target, planKey, { automatic: false, attemptKind: "regenerate", revision }, "revision");
      return { jobId: job.snapshot.jobId };
    },

    async getMessageStates(chatId, messageIds) {
      const [messages, stored] = await Promise.all([loadMessages(services.host, chatId), services.storage.loadChatData(chatId)]);
      // A plan left "generating" with no job (its error or cancel write failed) shows as interrupted, as recover() stores it.
      const stale = Object.values(stored.plans).filter((p) => p.status === "generating" && !messageJobs.has(k(chatId, p.key)));
      const doc = stale.length
        ? { ...stored, plans: { ...stored.plans, ...Object.fromEntries(stale.map((p) => [p.key, { ...p, status: "error" as const, error: PIPELINE_TEXT.interrupted.en }])) } }
        : stored;
      const wanted = messageIds?.length ? new Set(messageIds) : null;
      const regenerating = new Set([...slotJobs.values()].filter((j) => j.target.chatId === chatId).map((j) => j.slotId!));
      const out: ChatMessageUiState[] = [];
      for (const m of messages) {
        if (m.role !== "assistant") continue;
        if (wanted ? !wanted.has(m.id) : !isIllustratableMessage(m)) continue;
        const planKey = illustrationMessageKey(toHistoryMessageId(m.id, m.swipeId));
        const messageJob = messageJobs.get(k(chatId, planKey));
        const running = messageJob ?? [...slotJobs.values()].find((j) => j.target.chatId === chatId && j.planKey === planKey);
        const latest = running ?? [...jobs.values()].reverse().find((j) => j.target.chatId === chatId && j.planKey === planKey && !j.dismissed);
        const lastError = lastErrors.get(k(chatId, planKey));
        // An RPC can overtake the edit notification. Bridge only the
        // projection that is eligible for this exact card-only rewrite.
        const card = cardCommits.get(k(chatId, planKey));
        const content = card?.published && card.expires > now() && (card.repairs < 3 || card.expected === m.content) &&
          card.revisionId === doc.history.messagesByKey[planKey]?.activeRevisionId &&
          !tracker.isStreaming(chatId, m.id) && changedCardLayer(card, m.content)
          ? card.published : m.content;
        out.push(
          messageUiState(doc, {
            chatId,
            messageId: m.id,
            swipeIndex: m.swipeId,
            eligible: isIllustratableMessage(m),
            content,
            ...(latest ? { job: jsonClone(latest.snapshot) } : {}),
            busy: !!messageJob && (messageJob.snapshot.status === "queued" || messageJob.snapshot.status === "running"),
            regeneratingSlotIds: regenerating,
            ...(lastError ? { lastError } : {}),
          }),
        );
      }
      return { messages: out };
    },
  };
  return api;
}
