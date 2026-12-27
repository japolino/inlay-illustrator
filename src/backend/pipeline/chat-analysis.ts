/**
 * Asset Maid 0.9.94 simultaneous chat analysis & streaming pre-generation for Lumiverse.
 *
 * Lifecycle:
 * 1. `syncDisplayRegex(enabled)`: keeps an extension-owned global `target: "display"` regex script in
 *    `spindle.regex_scripts` so inline `[[AM-SLOT]]...[[/AM-SLOT]]` blocks are hidden live during streaming
 *    without mutating raw stored responses before settlement.
 * 2. `interceptRequest(messages, context)`: strips baked blocks, prior `[[AM-SLOT]]` blocks and prior
 *    `[Asset Maid V5 ...]` prompts; when simultaneous mode (`autoGenerationEnabled && illustrationSource === "chat"`)
 *    is active for a real chat turn, builds the V5 chat-analysis contract (`s5e_94`), renders `{ specification, turn }`
 *    (`L4t`), injects them into `messages` with Prompt Breakdown attribution, and opens an active turn keyed by
 *    the matching generation ID (from the context or Lumiverse's deferred STARTED event).
 * 3. `onHostEvent(event, payload, chatId)`: accumulates `STREAM_TOKEN_RECEIVED` chunks, extracts closed
 *    `[[AM-SLOT]]` blocks (`ZK_94` / `iMe`), and schedules preview generation on `StreamingImageBatch` (`Iht_94`)
 *    via `engine.run({ chatAnalysis, streamingImages: { batch, preview: true, collectResults: false } })`.
 * 4. `settleReply(...)`: aligns streamed blocks (or raw `view.content` when streaming is off) to the final reply
 *    (`N4t`), aligns batch slot tokens, persists the settled analysis in `chats/<chatId>/chat-analysis.json` for
 *    restart-safe retries, and hands the live batch to `generateMessageIllustrations` so pre-generated images are
 *    reused by fingerprint without regenerating.
 */
import type { InterceptorBreakdownEntryDTO, InterceptorContextDTO, InterceptorResultDTO, LlmMessageDTO } from "lumiverse-spindle-types";
import {
  applyAtelierOverlay,
  buildRuntimeConfig,
  chatKeyForChat,
  effectiveAnalysisExecution,
  resolveEffectiveConfig,
  illustrationMessageKey,
  jsonClone,
  supportsV5References,
  toHistoryMessageId,
  type CharacterDocument,
  type ChatImageGenerationSettings,
  type CountPolicy,
  type EffectiveCharxSettings,
  type IllustrationPreview,
  type InlayConfig,
  type RpcError,
} from "../../shared/contract/index.js";
import {
  alignChatAnalysisToFinalReply,
  buildChatAnalysisAnchors,
  buildSlotAnchors,
  buildV5ChatAnalysisContract,
  ChatAnalysisParseError,
  filterContinuationIllustrations,
  getLatestContinuityCheckpointSnapshot,
  parseChatAnalysisSlots,
  rebuildContinuityAtMessage,
  remapChatAnalysisSlots,
  renderV5ChatAnalysisPrompt,
  resolveAnalysisDirections,
  resolveImageSize,
  resolveV5UserDirections,
  StreamingImageBatch,
  validateChatAnalysisCharacters,
  type ChatAnalysisContract,
  type ChatAnalysisExtraction,
  type ImageProviderId,
  type StreamingBatchProgress,
  type StreamingImageBatchLike,
  type V5ResolvedAnalysis,
  type V5RuleRuntime,
} from "../../engine/index.js";
import { extractSimultaneousSlots } from "../../engine/v5/chat-analysis.js";
import { CHAT_ANALYSIS_HIDE_REGEX, crossesSlotBoundary } from "./slot-boundaries.js";
import type { ContinuityChatStore } from "../../engine/continuity/index.js";
import type { IllustrationSlot, NativeAssetDetector } from "../../engine/text/index.js";
import { BUNDLED_COMFY_WORKFLOW_PROFILE } from "../../engine/compose/index.js";
import { getSharedV5RuleRuntime } from "../../engine/v5/runtime.js";
import {
  buildAnalyzerContextInputs,
  resolveNovelAIRunConfig,
  resolveOutfitCreationMode,
  resolveSourceFixedRating,
  resolveSourceGenerationSettings,
  withCustomCharacterMembers,
  type AssetMaidConfig,
  type CharacterSource,
  type ContinuityState as ContextContinuityState,
} from "../../engine/context/index.js";
import { atelierServiceOf } from "../services/atelier.js";
import type { BackendModules } from "../rpc/types.js";
import { toRpcError } from "../rpc/errors.js";
import type { BackendServices, ChatInfo, ResolvedImageTarget } from "../services/types.js";
import { openAutoGeneration } from "./auto.js";
import type { EnginePort } from "./engine-port.js";
import {
  continuityLookbackIds,
  engineProviderFor,
  mergeCharacterPrompts,
  nativeDetectorsFor,
  personaRecord,
  speakingCharacterId,
} from "./generate.js";
import { loadMessages, type ChatMessageView } from "./host-chat.js";
import { formatLabel, labelError, PIPELINE_TEXT } from "./labels.js";
import { cleanMessageContent, messageSlots, stripForInterceptor } from "./markup.js";
import { cleanInlayText } from "../inlay-content.js";
import { createAnimaDirector } from "./anima-director.js";
import { chatLimits, estimateChatInput } from "./chat-budget.js";
import { chatArtContract, prepareChatArt, startChatArt, type ChatArt } from "./novelai-stream.js";

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const str = (v: unknown): string => (v == null ? "" : String(v).trim());

export { CHAT_ANALYSIS_HIDE_REGEX };
export const CHAT_ANALYSIS_REGEX_SCRIPT_ID = "inlay_illustrator_hide_am_slot";
const CHAT_ANALYSIS_REGEX_FOLDER = "Inlay Illustrator";
const CHAT_ANALYSIS_REGEX_VERSION = "0.9.94";

const INTERCEPTABLE_GENERATION_TYPES = new Set(["", "normal", "regenerate", "swipe", "continue"]);
const MAX_ACTIVE_TURNS = 12;
const MAX_STORED_PER_CHAT = 32;
const TURN_TIMEOUT_MS = 10 * 60_000;
// Only for simultaneous requests missing both an ID and their queued host event.
const START_GRACE_MS = 120;

export interface StoredChatAnalysisContinuation {
  messageId: string;
  revisionId: string;
  newSlots: number[];
}

export interface StoredChatAnalysisEntry {
  historyId: string;
  raw: { illustrations: Array<{ slot_number: number; [key: string]: unknown }>; [key: string]: unknown };
  snapshot: unknown;
  slotAnchors: Record<string, string>;
  characters?: Array<Record<string, unknown>>;
  continuation?: StoredChatAnalysisContinuation;
  updatedAt: number;
}

interface PreviousReply {
  historyId: string;
  prefix: string;
  revisionId?: string;
  occupied: Set<number>;
  analysis?: { raw: unknown; snapshot: unknown; characters: Record<string, unknown>[] };
}

/** Lumiverse streams only the appended text. Anchor those blocks in the complete reply even
 * when a paragraph is repeated verbatim. The saved reply supplies the actual final separator. */
function withPreviousText(extraction: ChatAnalysisExtraction, previous?: PreviousReply): ChatAnalysisExtraction {
  if (!previous?.prefix) return extraction;
  const prefix = previous.prefix + "\n\n";
  return {
    ...extraction,
    body: prefix + extraction.body,
    blocks: extraction.blocks.map((block) => ({ ...block, offset: block.offset + prefix.length })),
  };
}

function newPositions(previous: PreviousReply | undefined, blocks: readonly { slot: number }[]): StoredChatAnalysisContinuation | undefined {
  if (!previous?.revisionId) return;
  const newSlots = new Set(blocks.map((block) => block.slot));
  for (const slot of previous.occupied) newSlots.delete(slot);
  return { messageId: previous.historyId, revisionId: previous.revisionId, newSlots: [...newSlots] };
}

interface StoredChatAnalysisFile {
  version: 1;
  byHistoryId: Record<string, StoredChatAnalysisEntry>;
}

function chatAnalysisPath(chatId: string): string {
  return `chats/${encodeURIComponent(chatId)}/chat-analysis.json`;
}

/** Use the executor's real token. Each pass plans the whole prefix again,
 * but the provider runs only for slots still missing from the batch. */
class PreviewBatch extends StreamingImageBatch {
  constructor(limit: number, private readonly received: (token: string, result: Rec) => void) {
    super(limit);
  }

  override generate(preview: boolean, token: string, key: string, run: () => Promise<unknown>) {
    if (!preview) return super.generate(false, token, key, run);
    return super.generate(true, token, key, async () => {
      const result = await run();
      this.received(token, rec(result));
      return result;
    });
  }
}

export interface ActiveChatAnalysisTurn {
  suppressNativeAssets: boolean;
  generationId: string;
  chatId: string;
  characterId: string;
  generationType: string;
  messageId: string;
  swipeIndex: number;
  countPolicy: CountPolicy;
  settings: ChatImageGenerationSettings;
  config: InlayConfig;
  runtime: Rec;
  analysisConfig: unknown;
  contract: ChatAnalysisContract;
  chatArt?: ChatArt;
  detectors: NativeAssetDetector[];
  sourceWithCustom: CharacterSource | null;
  imageTarget: ResolvedImageTarget;
  engineProvider: ImageProviderId;
  chat: ChatInfo;
  messages: ChatMessageView[];
  chatData: Awaited<ReturnType<BackendServices["storage"]["loadChatData"]>>;
  analyzerContextInputs: ReturnType<typeof buildAnalyzerContextInputs>;
  contractInput: Rec;
  execution: ReturnType<typeof effectiveAnalysisExecution>;
  ne: ReturnType<typeof resolveSourceGenerationSettings>;
  fixedRating: ReturnType<typeof resolveSourceFixedRating>;
  idLabel: (key: string) => string;
  previous?: PreviousReply;
  streamText: string;
  lastSeq: number;
  streamGap?: boolean;
  projection?: ChatAnalysisExtraction;
  lastPreviewKey?: string;
  batch?: StreamingImageBatchLike;
  previewImageIds: Set<string>;
  previewFrames: Map<string, IllustrationPreview>;
  progress?: StreamingBatchProgress;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

export type SettleReplyResult =
  | { status: "not-active" }
  | { status: "discarded" }
  | { status: "missing"; error: RpcError }
  | { status: "error"; error: RpcError }
  | {
      status: "settled";
      generationId: string;
      /** Prose used to align the final plans, before any late card callbacks. */
      source: string;
      scopeKey: string;
      chatArt?: ChatArt;
      analysis: { raw: unknown; snapshot: unknown };
      batch?: StreamingImageBatchLike;
      previewImageIds: Set<string>;
      previewFrames: IllustrationPreview[];
      detectors: NativeAssetDetector[];
      slots: IllustrationSlot[];
      analysisConfig: unknown;
      continuation?: StoredChatAnalysisContinuation;
    };

export interface ChatAnalysisCallbacks {
  onWaitingChat?(turn: ActiveChatAnalysisTurn): void;
  onPreviewProgress?(turn: ActiveChatAnalysisTurn): void;
  onPreviewCancelled?(turn: ActiveChatAnalysisTurn): void;
  cleanupPreviewImages?(chatId: string, imageIds: readonly string[]): Promise<void>;
}

export interface ChatAnalysisManager {
  /** Ensure the global display regex matches whether simultaneous chat mode is currently active. */
  syncDisplayRegex(enabled?: boolean): Promise<void>;
  /**
   * Main LLM request interceptor: always strips baked blocks & prior `[[AM-SLOT]]` / `[Asset Maid V5 ...]` prompts.
   * When simultaneous chat mode is enabled, injects V5 specification + turn instructions and returns breakdown metadata.
   */
  interceptRequest(
    messages: LlmMessageDTO[],
    context?: InterceptorContextDTO,
  ): Promise<LlmMessageDTO[] | InterceptorResultDTO>;
  /** Handle host streaming / cancellation / mutation events. */
  onHostEvent(event: string, payload: Rec, chatId: string): void;
  /** Settle a finished chat reply into a persisted V5 chat-analysis payload + live pre-generation batch. */
  settleReply(input: {
    chatId: string;
    generationId: string;
    messageId: string;
    swipeIndex: number;
    content: string;
    generationType: string;
  }): Promise<SettleReplyResult>;
  /** Load a previously settled chat-analysis payload for Retry (remapped onto current slots). */
  loadStoredAnalysis(
    chatId: string,
    historyId: string,
    slots: readonly IllustrationSlot[],
  ): Promise<{ analysis: { raw: unknown; snapshot: unknown }; continuation?: StoredChatAnalysisContinuation } | null>;
  /** Remove stored chat-analysis records for a deleted message or swipe. */
  clearForMessage(chatId: string, messageId: string, swipe?: number): Promise<void>;
  /** Whether an active simultaneous turn is currently open for this chat / generationId. */
  hasActiveTurn(chatId: string, generationId?: string): boolean;
  dispose(): void;
}

/** Keep a single extension-owned display regex script in sync with simultaneous mode. */
export async function syncChatAnalysisDisplayRegex(
  services: BackendServices,
  enabled: boolean,
): Promise<void> {
  const api = services.host.regex_scripts;
  if (!api?.list || !api?.create || !api?.update) {
    if (enabled) throw new Error("Simultaneous mode requires the Lumiverse display regex API");
    return;
  }
  const userId = services.userId;
  // The host normalizes script ids and paginates at 50 by default. Look up
  // the managed entry by metadata as well, including older normalized ids.
  let existing: Awaited<ReturnType<typeof api.list>>["data"][number] | undefined;
  for (let offset = 0; ; ) {
    const listed = await api.list({ scope: "global", target: "display", limit: 200, offset, ...(userId ? { userId } : {}) });
    existing = listed.data.find(s => s.can_mutate !== false && (
      (s.script_id === CHAT_ANALYSIS_REGEX_SCRIPT_ID && s.folder === CHAT_ANALYSIS_REGEX_FOLDER) ||
      (rec(s.metadata).managedBy === "inlay-illustrator" && rec(s.metadata).kind === "chat-analysis-display")
    ));
    offset += listed.data.length;
    if (existing || !listed.data.length || offset >= listed.total) break;
  }
  if (!existing) {
    if (!enabled) return;
    await api.create(
      {
        script_id: CHAT_ANALYSIS_REGEX_SCRIPT_ID,
        name: "Hide simultaneous illustration slots",
        description: "Hides inline [[AM-SLOT]] analysis blocks emitted during simultaneous chat illustration.",
        folder: CHAT_ANALYSIS_REGEX_FOLDER,
        folder_version: CHAT_ANALYSIS_REGEX_VERSION,
        scope: "global",
        target: "display",
        placement: ["ai_output"],
        find_regex: CHAT_ANALYSIS_HIDE_REGEX,
        replace_string: "",
        flags: "gi",
        disabled: false,
        metadata: { managedBy: "inlay-illustrator", kind: "chat-analysis-display" },
      },
      userId,
    );
    return;
  }
  // Host releases return either the single target or an array of targets.
  const targets: unknown[] = Array.isArray(existing.target) ? existing.target : [existing.target];
  const needsUpdate =
    existing.disabled !== !enabled ||
    existing.find_regex !== CHAT_ANALYSIS_HIDE_REGEX ||
    existing.flags !== "gi" || existing.replace_string !== "" ||
    existing.placement?.length !== 1 || existing.placement[0] !== "ai_output" ||
    targets.length !== 1 || targets[0] !== "display" ||
    existing.folder !== CHAT_ANALYSIS_REGEX_FOLDER ||
    existing.folder_version !== CHAT_ANALYSIS_REGEX_VERSION;
  if (!needsUpdate) return;
  await api.update(
    existing.id,
    {
      find_regex: CHAT_ANALYSIS_HIDE_REGEX,
      replace_string: "",
      flags: "gi",
      target: "display",
      placement: ["ai_output"],
      folder: CHAT_ANALYSIS_REGEX_FOLDER,
      folder_version: CHAT_ANALYSIS_REGEX_VERSION,
      disabled: !enabled,
    },
    userId,
  );
}

export function createChatAnalysisManager(deps: {
  services: BackendServices;
  engine: EnginePort;
  getModules?: () => BackendModules;
  callbacks?: ChatAnalysisCallbacks;
}): ChatAnalysisManager {
  const { services, engine, getModules, callbacks } = deps;
  const turns = new Map<string, ActiveChatAnalysisTurn>();
  // On some Lumiverse builds the generation ID is sent with STARTED but
  // omitted from the interceptor DTO. Only bind the current foreground
  // generation in this user's chat. Never guess from an unrelated token.
  const starts = new Map<string, {
    id: string; kind: string; at: number; sessionId: string;
    messageId: string; swipeIndex: number; background: boolean; discarded?: boolean;
  }>();
  // Lumiverse schedules event-bus listeners on the next timer tick. Its
  // interceptor RPC can arrive first, notably on fast, cached requests.
  const waiting = new Map<string, Set<() => void>>();
  const releaseWaiters = (chatId: string) => {
    for (const done of waiting.get(chatId) ?? []) done();
  };
  function waitForStart(chatId: string, signal?: AbortSignal) {
    return new Promise<void>(resolve => {
      const listeners = waiting.get(chatId) ?? new Set<() => void>();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        listeners.delete(done);
        if (!listeners.size) waiting.delete(chatId);
        resolve();
      };
      const timer = setTimeout(done, START_GRACE_MS);
      listeners.add(done);
      waiting.set(chatId, listeners);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  const rememberTarget = (payload: Rec, previousSwipe = 0) => {
    const index = payload.targetSwipeId ?? payload.swipeId;
    return { messageId: str(payload.targetMessageId), swipeIndex: Number.isSafeInteger(index) && Number(index) >= 0 ? Number(index) : previousSwipe };
  };
  let lastSyncedRegexEnabled: boolean | null = null;
  let syncTail: Promise<void> = Promise.resolve();
  let disposed = false;

  const log = (level: "info" | "warn" | "error", message: string, data?: unknown) => {
    try {
      services.log.append(level, "chat-analysis", message, data);
    } catch {
      /* ignore */
    }
  };

  const cleanupTurnImages = (turn: ActiveChatAnalysisTurn) => {
    if (!turn.previewImageIds.size) return;
    const ids = [...turn.previewImageIds];
    turn.previewImageIds.clear();
    void callbacks?.cleanupPreviewImages?.(turn.chatId, ids).catch((e) =>
      log("warn", "Failed to clean up preview images", toRpcError(e)),
    );
  };

  const cancelTurn = (turnKey: string) => {
    const turn = turns.get(turnKey);
    if (!turn) return;
    turns.delete(turnKey);
    clearTimeout(turn.timer);
    turn.batch?.cancel();
    turn.chatArt?.early?.cancel();
    turn.controller.abort("chat-analysis-cancelled");
    cleanupTurnImages(turn);
    callbacks?.onPreviewCancelled?.(turn);
  };

  const findTurn = (chatId: string, generationId?: string): [string, ActiveChatAnalysisTurn] | undefined => {
    if (generationId) {
      const exact = turns.get(generationId);
      return exact && (!chatId || exact.chatId === chatId) ? [generationId, exact] : undefined;
    }
    if (!chatId) return undefined;
    const matching = [...turns.entries()].filter(([, t]) => t.chatId === chatId);
    return matching.length === 1 ? matching[0] : undefined;
  };

  const readStoredFile = async (chatId: string): Promise<StoredChatAnalysisFile> => {
    const raw = await services.storage.readJson<StoredChatAnalysisFile>(chatAnalysisPath(chatId), { version: 1, byHistoryId: {} });
    if (!raw || typeof raw !== "object" || !raw.byHistoryId || typeof raw.byHistoryId !== "object") {
      return { version: 1, byHistoryId: {} };
    }
    return raw;
  };

  const saveStoredEntry = async (chatId: string, entry: StoredChatAnalysisEntry): Promise<void> => {
    await services.storage.updateJson<StoredChatAnalysisFile>(
      chatAnalysisPath(chatId),
      { version: 1, byHistoryId: {} },
      (current) => {
        const map = { ...(current?.byHistoryId ?? {}) };
        map[entry.historyId] = entry;
        const keys = Object.keys(map).sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0));
        while (keys.length > MAX_STORED_PER_CHAT) {
          const oldest = keys.shift();
          if (oldest) delete map[oldest];
        }
        return { version: 1, byHistoryId: map };
      },
    );
  };

  const syncDisplayRegex = async (explicitEnabled?: boolean): Promise<void> => {
    if (disposed) return;
    let enabled = explicitEnabled;
    if (enabled === undefined) {
      const [config, settings] = await Promise.all([
        services.storage.loadConfig(),
        services.storage.loadChatImageGenerationSettings(),
      ]);
      enabled =
        (config as { enabled?: boolean }).enabled !== false &&
        settings.autoGenerationEnabled &&
        settings.illustrationSource === "chat";
    }
    const desired = enabled;
    syncTail = syncTail.then(async () => {
      if (disposed || lastSyncedRegexEnabled === desired) return;
      try {
        await syncChatAnalysisDisplayRegex(services, desired);
        lastSyncedRegexEnabled = desired;
      } catch (e) {
        log("warn", "Could not sync chat-analysis display regex script", toRpcError(e));
      }
    });
    await syncTail;
  };

  const schedulePreview = (turn: ActiveChatAnalysisTurn) => {
    if (disposed || turn.controller.signal.aborted || !turn.projection?.blocks.length) return;
    if (turn.batch && !turn.batch.accepting) return;

    const previewMessageId = turn.messageId || `stream-${turn.generationId}`;
    const planKey = illustrationMessageKey(toHistoryMessageId(previewMessageId, turn.swipeIndex));
    let parsed;
    try {
      parsed = parseChatAnalysisSlots(withPreviousText(turn.projection, turn.previous), planKey, turn.detectors, true);
    } catch {
      return;
    }
    if (!parsed.blocks.length) return;
    const key = JSON.stringify(parsed.blocks);
    if (key === turn.lastPreviewKey) return;
    turn.lastPreviewKey = key;

    const isNewBatch = !turn.batch;
    const batch = (turn.batch ??= new PreviewBatch(turn.countPolicy.max, (token, result) => {
      const imageId = str(rec(result.providerMetadata).imageId);
      if (!imageId || !token.startsWith("slot:")) return;
      if (turn.controller.signal.aborted || turn.batch?.signal.aborted) return;
      turn.previewImageIds.add(imageId);
      const frame = turn.previewFrames.get(token.slice(5));
      if (!frame) return;
      turn.previewFrames.set(frame.slotId, {
        ...frame,
        imageId,
        width: Number(result.width) || frame.width,
        height: Number(result.height) || frame.height,
      });
      if (turns.get(turn.generationId) === turn) callbacks?.onPreviewProgress?.(turn);
    }));
    if (isNewBatch) {
      batch.observeProgress((progress: StreamingBatchProgress) => {
        turn.progress = progress;
        if (turns.get(turn.generationId) === turn) callbacks?.onPreviewProgress?.(turn);
      });
      turn.controller.signal.addEventListener("abort", () => batch.cancel(), { once: true });
    }

    batch.schedule(async (signal: AbortSignal) => {
      batch.alignPreview(buildChatAnalysisAnchors(parsed));
      if (!batch.accepting || signal.aborted) return;

      const raw = turn.contract.combine(parsed.blocks, turn.previous?.analysis);
      const illustrations = filterContinuationIllustrations(raw.illustrations, newPositions(turn.previous, parsed.blocks));
      if (!illustrations.length) return;

      const art = turn.chatArt && await prepareChatArt(
        services, turn.chatArt, { raw: { ...raw, illustrations }, snapshot: turn.contract.snapshot },
        turn.contractInput.context, {
          slots: parsed.slots, config: turn.config, signal,
          assertTarget: async () => {
            signal.throwIfAborted();
            turn.controller.signal.throwIfAborted();
          },
        }, turn.imageTarget,
      );
      if (!batch.accepting || signal.aborted) return;
      const combined = art ? art.raw as typeof raw : { ...raw, illustrations };
      const hasProposals = !!(combined.generated_actor_proposals || combined.generated_outfit_proposals);
      const previewConfig = { value: jsonClone(turn.runtime) as Rec };
      let auto: Awaited<ReturnType<typeof openAutoGeneration>> | null = null;
      if (hasProposals) {
        try {
          auto = await openAutoGeneration(services, getModules, turn.characterId);
        } catch {
          auto = null;
        }
      }
      try {
        const preparation = auto
          ? {
              prepareCharacters: turn.ne.freeCharacterGenerationEnabled
                ? async (input: Rec) => {
                    const prepared = await auto!.autoCharacter.prepare({
                      ...input,
                      sourceId: turn.characterId,
                      owner: batch,
                      streaming: { batch, preview: true },
                      outfitTagsOnly: !auto!.imagesAvailable || resolveOutfitCreationMode(previewConfig.value as unknown as AssetMaidConfig) === "tags-only",
                    });
                    art?.direction.identities?.prepared?.(prepared);
                    const cp = rec(previewConfig.value.characterPrompt);
                    previewConfig.value = {
                      ...previewConfig.value,
                      characterPrompt: {
                        ...cp,
                        characterForms: {
                          ...rec(cp.characterForms),
                          ...Object.fromEntries(prepared.flatMap((p) => (p.forms ? [[p.identityKey, p.forms]] : []))),
                        },
                      },
                    };
                    return prepared;
                  }
                : undefined,
              prepareOutfits: async ({ actors, signal: s }: Rec) =>
                auto!.autoOutfit.prepareActors({
                  actors: Array.isArray(actors) ? actors : [],
                  source: turn.sourceWithCustom,
                  sourceId: turn.characterId,
                  signal: s as AbortSignal | undefined,
                  streaming: { batch, preview: true },
                  previewConfig,
                  creationMode: auto!.imagesAvailable ? resolveOutfitCreationMode(previewConfig.value as unknown as AssetMaidConfig) : "tags-only",
                }),
            }
          : undefined;

        for (let q = hasProposals ? 1 : illustrations.length; q <= illustrations.length; q += 1) {
          if (!batch.accepting || signal.aborted || turn.controller.signal.aborted) break;
          const targetSlot = parsed.slots[illustrations[q - 1]!.slot_number];
          if (q < illustrations.length && (!targetSlot || batch.has(`slot:${targetSlot.slotId}`))) continue;
          const slice = q === illustrations.length ? combined : { ...combined, illustrations: combined.illustrations.slice(0, q) };
          const candidateSlots = parsed.slots.map((slot) => ({
            slot_id: slot.slotId,
            slot_number: slot.index,
            before: slot.beforeText,
            after: slot.afterText,
          }));
          const chatKey = chatKeyForChat(turn.chatId);
          const comfyTimeout = Number(rec(turn.runtime.runtime).comfyuiCompletionTimeoutMs) || 600000;

          const engineInput: Rec = {
            chatAnalysis: { raw: slice, snapshot: turn.contract.snapshot },
            ...(art && { artDirection: art.direction, refineNovelAI: art.refine }),
            streamingImages: {
              batch,
              preview: true,
              collectResults: false,
              ...(preparation ? { preparation } : {}),
            },
            directAnimaBatch:
              turn.engineProvider === "comfy-ui"
                ? createAnimaDirector(
                    services,
                    {
                      chatId: turn.chatId,
                      chat: turn.chat,
                      messages: turn.messages,
                      target: turn.messages.length,
                      swipeIndex: turn.swipeIndex,
                      historyId: toHistoryMessageId(previewMessageId, turn.swipeIndex),
                      planKey,
                      clean: turn.projection?.body ?? "",
                      slots: parsed.slots,
                      countPolicy: turn.countPolicy,
                      attemptKind: "automatic",
                      automatic: true,
                      revisionId: `preview:${turn.generationId}`,
                      existingEntries: [],
                      deletedSlotIndices: [],
                      jobId: `preview:${turn.generationId}`,
                      activityLabel: "Chat",
                      config: turn.config,
                      settings: turn.settings,
                      chatData: turn.chatData,
                      signal,
                      assertTarget: async () => {
                        if (signal.aborted || disposed) throw new DOMException("Cancelled", "AbortError");
                      },
                    },
                    turn.analysisConfig,
                    turn.ne,
                    turn.idLabel,
                    turn.imageTarget.previewSize,
                    turn.imageTarget.sceneLayoutEnabled,
                  )
                : undefined,
            onBatchPlanned: (items: readonly unknown[]) => {
              if (turns.get(turn.generationId) !== turn) return;
              for (const item of items) {
                const idx = Number(rec(rec(item).decision).slot_number);
                const slot = parsed.slots.find((s) => s.index === idx);
                if (!slot) continue;
                const size = resolveImageSize(rec(rec(item).promptPlan).sizeId, turn.config.runtime.customImageSizes as never) ?? turn.execution.resolution;
                const width = turn.imageTarget.previewSize?.width ?? size?.width ?? 832;
                const height = turn.imageTarget.previewSize?.height ?? size?.height ?? 1216;
                if (!turn.previewFrames.has(slot.slotId)) {
                  turn.previewFrames.set(slot.slotId, {
                    slotId: slot.slotId,
                    slotIndex: slot.index,
                    before: slot.beforeText.slice(-120),
                    after: slot.afterText.slice(0, 120),
                    width,
                    height,
                  });
                }
              }
              callbacks?.onPreviewProgress?.(turn);
            },
            automaticRetryManaged: true,
            imageRetryCount: turn.config.runtime.generationAutoRetryCount,
            generationType: "chat-auto",
            cancelPrevious: false,
            sessionContext: {
              chatKey,
              messageId: `id:${previewMessageId}`,
              workKey: `preview:${turn.generationId}`,
              responseKey: turn.generationId,
              activityManagedExternally: true,
              displayName: "Chat",
              slotIds: parsed.slots.map((s) => s.slotId),
            },
            generationProvider: turn.engineProvider,
            analysisConfig: turn.config.analysis,
            customImageSizes: turn.config.runtime.customImageSizes ?? [],
            novelAIConfig: {
              ...resolveNovelAIRunConfig(previewConfig.value as unknown as AssetMaidConfig, { sourceId: turn.characterId }),
              apiKey: "lumiverse-connection",
            },
            ...(turn.execution.resolution
              ? {
                  requestedSizeId: turn.execution.resolution.id,
                  requestedSize:
                    resolveImageSize(turn.execution.resolution.id, (turn.config.runtime.customImageSizes ?? []) as never) ?? {
                      ...turn.execution.resolution,
                    },
                }
              : {}),
            forceAiChoiceCoordinates: turn.execution.aiCoordinates !== true,
            forceRating: turn.fixedRating,
            comfyUI: {
              endpoint: "",
              workflowProfileId: BUNDLED_COMFY_WORKFLOW_PROFILE.id,
              completionTimeoutMs: comfyTimeout,
              animaPositivePrefix: turn.ne.animaPositivePrompt,
              animaNegativePrefix: turn.ne.animaNegativePrompt,
            },
            analyzerInput: {
              checkpointContext: { chatKey, messageId: previewMessageId, purpose: "generation" },
              context: {
                ...rec(turn.contractInput.context),
                candidateSlots,
                rosterSelectionEnabled: false,
              },
            },
            v5PromptContext: turn.analyzerContextInputs.v5PromptContext,
            references: turn.analyzerContextInputs.references,
            seedSetting: turn.analyzerContextInputs.seedSetting,
            previousCharacterStateMap: turn.analyzerContextInputs.previousCharacterStateMap,
            previousContinuitySnapshot: turn.contractInput.continuitySnapshot,
            advanceContinuityTurn: true,
            signal,
            assertAssetPersistenceAvailable: async () => {
              if (signal.aborted || disposed) throw new DOMException("Cancelled", "AbortError");
            },
          };

          try {
            await engine.run(
              engineInput as never,
              {
                engineProvider: turn.engineProvider,
                scopeKey: `stream:${turn.generationId}`,
                purpose: "chat",
                connectionId: turn.imageTarget.connectionId,
                model: turn.imageTarget.model,
                ownerChatId: turn.chatId,
                ownerCharacterId: turn.characterId,
                comfyuiWorkflowId: turn.imageTarget.comfyuiWorkflowId,
                forceRating: () => turn.fixedRating,
                analysisConfig: turn.analysisConfig,
                // A provider may finish after stop. The dispatcher can reject
                // the aborted result before it gets back to PreviewBatch.
                onImageGenerated: ({ imageId }) => {
                  turn.previewImageIds.add(imageId);
                  if (turn.controller.signal.aborted || batch.signal.aborted) cleanupTurnImages(turn);
                },
              },
              turn.config,
            );
          } catch (e) {
            if (!signal.aborted) log("warn", "Streaming preview step skipped", toRpcError(e));
            if (q === illustrations.length) break;
          }
        }
      } finally {
        art?.refine?.close();
        auto?.dispose();
      }
    });
  };

  return {
    syncDisplayRegex,

    async interceptRequest(messages, context) {
      const stripped = stripForInterceptor(messages as unknown as Parameters<typeof stripForInterceptor>[0]) as unknown as LlmMessageDTO[];
      if (disposed || !context || context.isDryRun || rec(context).dryRun === true || context.signal?.aborted) return stripped;
      const genType = str(context.generationType).toLowerCase();
      if (!INTERCEPTABLE_GENERATION_TYPES.has(genType)) return stripped;
      const chatId = str(context.chatId);
      if (!chatId) return stripped;
      const atEntry = starts.get(chatId);
      const explicitId = str(context.generationId);

      const [config, settings] = await Promise.all([
        services.storage.loadConfig(),
        services.storage.loadChatImageGenerationSettings(),
      ]);
      const chatMode =
        (config as { enabled?: boolean }).enabled !== false &&
        settings.autoGenerationEnabled &&
        settings.illustrationSource === "chat";
      // Prompting for a hidden block before the display rule exists can
      // expose raw scene JSON on the first streamed reply after enabling.
      await syncDisplayRegex(chatMode);
      if (!chatMode || lastSyncedRegexEnabled !== true || disposed || context.signal?.aborted) return stripped;

      if (!explicitId && !atEntry && !starts.has(chatId)) await waitForStart(chatId, context.signal);
      const started = starts.get(chatId);
      if (disposed || context.signal?.aborted || (atEntry && started !== atEntry)) return stripped;
      const pending = started && (!explicitId || explicitId === started.id) && Date.now() - started.at < TURN_TIMEOUT_MS ? started : undefined;
      const generationId = explicitId || pending?.id;
      if (!generationId || pending?.background || pending?.discarded ||
          (pending?.kind && genType && pending.kind !== genType) ||
          (pending?.sessionId && context.frontendSessionId && pending.sessionId !== context.frontendSessionId)) return stripped;

      try {
        const [chat, hostMessages, chatData, imageTarget, personas, activePersonaInfo, limits, priorFile] = await Promise.all([
          services.sources.getChat(chatId),
          loadMessages(services.host, chatId),
          services.storage.loadChatData(chatId),
          services.images.resolveTarget(),
          services.sources.listPersonas(),
          services.sources.getActivePersona(chatId),
          chatLimits(services, context),
          genType === "continue" ? readStoredFile(chatId) : undefined,
        ]);
        const lastAssistant = [...hostMessages].reverse().find((m) => m.role === "assistant");
        const primaryId = await speakingCharacterId(services, chat, lastAssistant);
        if (!primaryId) return stripped;

        const memberIds = [...new Set([primaryId, ...chat.groupCharacterIds].filter(Boolean))];
        const docs = new Map<string, CharacterDocument>();
        for (const id of memberIds) docs.set(id, await services.storage.loadCharacterDocument(id));
        const primaryDoc = docs.get(primaryId) ?? null;
        const character = await services.sources.getCharacter(primaryId);
        const rawSources: CharacterSource[] = [];
        for (const id of memberIds) {
          rawSources.push((await services.sources.buildSource(id, docs.get(id)!, { chatId })) as unknown as CharacterSource);
        }
        const primarySource = rawSources[0]!;
        const seenMembers = new Set<string>();
        const source: CharacterSource = {
          ...primarySource,
          members: rawSources.flatMap((s) => s.members).filter((m) => (seenMembers.has(m.key) ? false : (seenMembers.add(m.key), true))),
        };
        const customCharacters = [...docs.values()].flatMap((d) => d.customCharacters);
        const sourceWithCustom = withCustomCharacterMembers(source, customCharacters as unknown[]);

        let atelier: Awaited<ReturnType<ReturnType<typeof atelierServiceOf>["runtimeOverlay"]>> | null = null;
        try {
          atelier = await atelierServiceOf(services).runtimeOverlay(config);
        } catch {
          atelier = null;
        }
        const engineProvider = engineProviderFor(imageTarget);
        const baseRuntime = buildRuntimeConfig(config, primaryDoc, { resolvedImageModel: imageTarget.model }) as unknown as Rec;
        const runtime = jsonClone(baseRuntime);
        const novelai = rec(runtime.novelai);
        runtime.novelai = {
          ...novelai,
          naiModel: imageTarget.model,
          characterReferenceEnabled: imageTarget.isNovelAIV5
            ? supportsV5References(imageTarget.model) && config.novelai.v5ReferenceEnabled === true
            : config.novelai.characterReferenceEnabled,
        };
        const otherPrompts = memberIds.slice(1).map((id) => rec(docs.get(id)?.characterPrompt));
        runtime.characterPrompt = mergeCharacterPrompts(rec(runtime.characterPrompt), otherPrompts);
        runtime.runtime = { ...rec(runtime.runtime), generationProvider: engineProvider };
        runtime.chatImageGenerationSettings = jsonClone(settings);
        if (atelier) {
          applyAtelierOverlay(
            runtime as Rec & { runtime: unknown },
            atelier,
            resolveSourceGenerationSettings(runtime as unknown as AssetMaidConfig, primaryId) as Pick<
              EffectiveCharxSettings,
              "fixedResolution" | "forceAiChoiceCoordinates"
            >,
          );
        }

        const amConfig = runtime as unknown as AssetMaidConfig;
        const ne = resolveSourceGenerationSettings(amConfig, primaryId);
        const fixedRating = resolveSourceFixedRating(amConfig, primaryId);
        const execution = effectiveAnalysisExecution(
          config.runtime,
          ne as Pick<EffectiveCharxSettings, "fixedResolution" | "forceAiChoiceCoordinates">,
        );

        const chatKey = chatKeyForChat(chatId);
        const targetIndex = hostMessages.length;
        const nextHistoryId = toHistoryMessageId(`turn-${generationId}`, 0);
        const liveIds = continuityLookbackIds(hostMessages, targetIndex, nextHistoryId);
        const continuity = rebuildContinuityAtMessage(chatData.store as unknown as ContinuityChatStore, chatKey, liveIds, nextHistoryId);
        const personaRecords = personas.map(personaRecord);
        const activePersona = activePersonaInfo ? personaRecord(activePersonaInfo) : null;

        const requestMessages = stripped.flatMap((m) => {
          if (m.role === "system") return [];
          const text =
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("")
                : "";
          return text.trim() ? [{ role: m.role === "assistant" ? "assistant" : "user", content: text }] : [];
        });

        const ft = buildAnalyzerContextInputs({
          config: amConfig,
          getConfig: () => amConfig,
          continuity: continuity as unknown as ContextContinuityState,
          chatKey,
          messages: requestMessages,
          content: "",
          imageTokens: [],
          character: { name: character.name, description: character.description },
          source: sourceWithCustom,
          activePersona,
          personaRecords,
        });

        const prepared = engine.prepareAnalysisFor?.(runtime);
        const v5Runtime =
          ((prepared?.analyzer as { runtime?: V5RuleRuntime } | undefined)?.runtime) ?? getSharedV5RuleRuntime();
        const resolvedAnalysis = (prepared?.analysis as V5ResolvedAnalysis | undefined) ?? resolveAnalysisDirections(runtime);
        const userDirections = resolveV5UserDirections({
          novelAIConfig: { v5UserDirections: resolvedAnalysis.directions },
          customImageSizes: resolvedAnalysis.customSizes?.length ? resolvedAnalysis.customSizes : (config.runtime.customImageSizes ?? []),
          requestedSize: (resolvedAnalysis.execution.resolution as { id: number; width: number; height: number } | undefined) ?? execution.resolution ?? undefined,
        });

        const countPolicy = settings.countPolicy;
        const continuitySnapshot = getLatestContinuityCheckpointSnapshot(continuity, chatKey, "novelai-v5");
        const contractInput: Rec = {
          config: config.analysis,
          checkpointContext: { chatKey, messageId: generationId, purpose: "generation" },
          continuitySnapshot,
          userDirections,
          context: {
            scope: "paragraph-slot-illustration",
            candidateSlots: [],
            targetImageCount: countPolicy.max,
            imageCountConstraint: countPolicy,
            freeCharacterGenerationEnabled: ne.freeCharacterGenerationEnabled,
            freeOutfitGenerationEnabled: ne.freeOutfitGenerationEnabled,
            referenceSelection: ft.referenceSelection,
            actorCandidates: ft.analyzerIdentityCandidates,
            personaCandidates: ft.analyzerPersonaCandidates,
            outfitCandidates: ft.analyzerOutfitCandidates,
            v5PersonaCatalogCandidates: ft.v5PersonaCatalogCandidates,
            v5OutfitCatalogCandidates: ft.v5OutfitCatalogCandidates,
            personaPromptKey: ft.analyzerPersonaPromptKey,
            visualContinuity: ft.visualContinuity,
          },
        };

        const contract = buildV5ChatAnalysisContract(v5Runtime, contractInput);
        const chatArt = engineProvider === "novelai"
          ? startChatArt(config, imageTarget, rec(userDirections).scenePresetId, primaryDoc?.characterPrompt.selectedArtistId)
          : undefined;
        const { specification, turn: turnPrompt } = renderV5ChatAnalysisPrompt(
          chatArt ? chatArtContract(contract, chatArt, contractInput.context, requestMessages) : contract,
        );

        // Exact AM K4t.inject placement:
        // - specification before first non-system message
        // - turn right before the last non-system message (or end if none)
        const firstNonSystem = stripped.findIndex((m) => m.role !== "system");
        let turnPos = stripped.length;
        if (firstNonSystem >= 0) {
          while (turnPos > 0 && stripped[turnPos - 1]!.role === "system") turnPos -= 1;
          const prevRole = turnPos > 0 ? String(stripped[turnPos - 1]!.role) : "";
          if (turnPos > 0 && prevRole !== "function" && prevRole !== "tool") {
            turnPos -= 1;
          }
        }
        const injected = [...stripped];
        const specPos = firstNonSystem < 0 ? stripped.length : firstNonSystem;
        injected.splice(turnPos, 0, { role: "system", content: turnPrompt });
        injected.splice(specPos, 0, { role: "system", content: specification });
        const finalTurnIdx = specPos <= turnPos ? turnPos + 1 : turnPos;
        const breakdown: InterceptorBreakdownEntryDTO[] = [
          { messageIndex: specPos, name: "Inlay Illustrator: V5 Specification" },
          { messageIndex: finalTurnIdx, name: "Inlay Illustrator: Scene Target" },
        ];

        // The user may have stopped or replaced this request while context was loading.
        if (disposed || context.signal?.aborted || pending?.discarded || (pending && starts.get(chatId) !== pending)) return stripped;
        // Cancel any earlier open turn for the same chat or generationId.
        for (const [k, existing] of [...turns.entries()]) {
          if (k === generationId || existing.chatId === chatId) cancelTurn(k);
        }

        // Lumiverse clips history before interceptors. Budget the complete candidate including both
        // hidden messages. Mark this one generation text-only so ENDED cannot start a missing-plan job.
        if (limits?.maxContext) {
          const inputTokens = estimateChatInput(injected);
          if (inputTokens + limits.maxResponse > limits.maxContext) {
            const start = starts.get(chatId);
            if (start?.id === generationId) start.discarded = true;
            else if (!start) {
              starts.set(chatId, { id: generationId, kind: genType, at: Date.now(), sessionId: str(context.frontendSessionId),
                messageId: "", swipeIndex: 0, background: false, discarded: true });
              if (starts.size > MAX_ACTIVE_TURNS) starts.delete(starts.keys().next().value!);
            }
            const notice = "Skipped illustrations for this reply to keep it within the chat context limit.";
            log("info", notice, { inputTokens, ...limits });
            services.host.toast?.info?.(notice, { title: "Inlay Illustrator", userId: services.userId });
            return stripped;
          }
        }

        const idLabel = (key: string): string => {
          if (key.startsWith("persona::")) return personas.find((p) => p.personaId === key.slice(9))?.name ?? "";
          for (const m of sourceWithCustom?.members ?? []) {
            if (m.key === key) return m.name;
            for (const l of m.lorebooks) if ((l.runtimePromptKey || `${m.key}::lore::${l.id}`) === key) return l.title;
          }
          return "";
        };

        const detectors = nativeDetectorsFor(primaryId, character.name, primaryDoc, memberIds);
        let previous: PreviousReply | undefined;
        if (genType === "continue" && lastAssistant) {
          const historyId = toHistoryMessageId(lastAssistant.id, lastAssistant.swipeId);
          const key = illustrationMessageKey(historyId);
          const msg = chatData.history.messagesByKey[key];
          const revision = msg?.revisions.find((r) => r.revisionId === msg.activeRevisionId);
          const occupied = new Set<number>();
          for (const slotId of Object.keys(revision?.slotsById ?? {})) {
            const slot = chatData.history.slotsById[slotId];
            if (slot && revision?.slotsById[slotId]?.entryIds.length) occupied.add(slot.slotIndex);
          }
          const prior = messageSlots(key, lastAssistant.content, detectors, true);
          const entry = priorFile?.byHistoryId[historyId];
          previous = { historyId, prefix: prior.clean.trimEnd(), revisionId: revision?.revisionId, occupied };
          if (entry) {
            previous.analysis = {
              ...remapChatAnalysisSlots({ raw: entry.raw, snapshot: entry.snapshot, slotAnchors: entry.slotAnchors }, prior.slots),
              characters: validateChatAnalysisCharacters(entry.characters),
            };
          }
        }
        const controller = new AbortController();
        const turn: ActiveChatAnalysisTurn = {
          generationId,
          chatId,
          characterId: primaryId,
          suppressNativeAssets: resolveEffectiveConfig(config, { characterId: primaryId, document: primaryDoc }).nativeAssetVisibility === "hidden",
          generationType: genType || "normal",
          messageId: pending?.messageId ?? "",
          swipeIndex: pending?.swipeIndex ?? 0,
          countPolicy,
          settings: jsonClone(settings),
          config,
          runtime,
          analysisConfig: runtime,
          contract,
          chatArt,
          detectors,
          sourceWithCustom,
          imageTarget,
          engineProvider,
          chat,
          messages: hostMessages,
          chatData,
          analyzerContextInputs: ft,
          contractInput,
          execution,
          ne,
          fixedRating,
          idLabel,
          previous,
          streamText: "",
          lastSeq: -1,
          previewImageIds: new Set<string>(),
          previewFrames: new Map<string, IllustrationPreview>(),
          controller,
          timer: setTimeout(() => cancelTurn(generationId), TURN_TIMEOUT_MS),
        };
        turns.set(generationId, turn);
        if (pending) callbacks?.onWaitingChat?.(turn);
        while (turns.size > MAX_ACTIVE_TURNS) {
          const oldest = turns.keys().next().value;
          if (!oldest || oldest === generationId) break;
          cancelTurn(oldest);
        }

        return { messages: injected, breakdown };
      } catch (e) {
        log("warn", "Simultaneous chat analysis preparation failed; sending chat without injection", toRpcError(e));
        return stripped;
      }
    },

    onHostEvent(event, payload, chatId) {
      if (disposed) return;
      const generationId = str(payload.generationId);
      if (event === "GENERATION_STARTED" && chatId && generationId) {
        const previous = starts.get(chatId);
        if (previous?.id === generationId && previous.discarded) return;
        if (previous && previous.id !== generationId && !payload.backgroundSwipe) cancelTurn(previous.id);
        if (payload.backgroundSwipe && previous && !previous.background) return;
        starts.delete(chatId);
        starts.set(chatId, { id: generationId, kind: str(payload.generationType).toLowerCase(), at: Date.now(),
          ...rememberTarget(payload), sessionId: str(payload.frontendSessionId), background: !!payload.backgroundSwipe });
        releaseWaiters(chatId);
        if (starts.size > MAX_ACTIVE_TURNS) starts.delete(starts.keys().next().value!);
      }
      if (event === "CHAT_CHANGED" || event === "CHAT_SWITCHED") {
        for (const key of starts.keys()) if (chatId && key !== chatId) starts.delete(key);
        for (const [k, turn] of [...turns.entries()]) {
          if (chatId && turn.chatId !== chatId) cancelTurn(k);
        }
        return;
      }
      // Saving a staged reply (and its metrics) emits MESSAGE_EDITED just
      // before ENDED. Regeneration emits MESSAGE_SWIPED with action "updated".
      // Both are ordinary writes, not a signal that the user left the reply.
      if (event === "MESSAGE_EDITED" || event === "SWIPE_EDITED") {
        const message = rec(payload.message);
        const content = payload.content ?? message.content;
        const id = str(payload.messageId) || str(message.id);
        for (const turn of turns.values()) {
          if (turn.chatId !== chatId || !id || turn.messageId !== id || !turn.chatArt?.early) continue;
          const swipe = payload.swipeId ?? message.swipe_id;
          if (Number.isSafeInteger(swipe) && swipe !== turn.swipeIndex) continue;
          if (typeof content === "string" && !content.startsWith(turn.streamText)) turn.chatArt.early.cancel();
        }
        return;
      }
      if (event === "MESSAGE_DELETED" || event === "MESSAGE_SWIPED") {
        if (!chatId) return;
        const message = rec(payload.message);
        const ids = [payload.messageId, message.id, ...(Array.isArray(payload.messageIds) ? payload.messageIds : [])].map(str).filter(Boolean);
        const action = str(payload.action);
        const swipe = Number(payload.swipeId ?? message.swipe_id);
        for (const [k, turn] of turns) {
          if (turn.chatId !== chatId || !turn.messageId || !ids.includes(turn.messageId)) continue;
          const invalid = event === "MESSAGE_DELETED" ||
            (action === "deleted" && (!Number.isSafeInteger(swipe) || swipe <= turn.swipeIndex)) ||
            (action === "navigated" && swipe !== turn.swipeIndex);
          if (!invalid) continue;
          const pending = starts.get(chatId);
          if (pending?.id === k) pending.discarded = true;
          cancelTurn(k);
        }
        return;
      }

      if (event === "GENERATION_STOPPED") {
        if (!generationId || starts.get(chatId)?.id === generationId) starts.delete(chatId);
        releaseWaiters(chatId);
        const hit = findTurn(chatId, generationId);
        if (hit) cancelTurn(hit[0]);
        return;
      }

      const hit = findTurn(chatId, generationId);
      if (!hit) return;
      const [, turn] = hit;

      if (event === "GENERATION_STARTED" || event === "GENERATION_IN_PROGRESS") {
        if (payload.backgroundSwipe) return;
        const target = rememberTarget(payload, turn.swipeIndex);
        if ((target.messageId && turn.messageId && turn.messageId !== target.messageId) ||
          turn.swipeIndex !== target.swipeIndex) turn.chatArt?.early?.cancel();
        if (target.messageId) turn.messageId = target.messageId;
        turn.swipeIndex = target.swipeIndex;
        callbacks?.onWaitingChat?.(turn);
        return;
      }

      if (event === "STREAM_TOKEN_RECEIVED") {
        if (turn.streamGap || payload.type === "reasoning" || typeof payload.token !== "string") return;
        if (typeof payload.seq === "number") {
          if (payload.seq <= turn.lastSeq) return;
          turn.lastSeq = payload.seq;
        }
        const offset = Number.isSafeInteger(payload.offset) ? Number(payload.offset) : turn.streamText.length;
        const overlap = turn.streamText.length - offset;
        if (offset < 0 || overlap < 0 ||
          (overlap && turn.streamText.slice(offset, offset + payload.token.length) !== payload.token.slice(0, overlap))) {
          // Don't join two noncontiguous JSON fragments. The saved reply is authoritative.
          turn.streamGap = true;
          turn.chatArt?.early?.cancel();
          if (!turn.progress) callbacks?.onWaitingChat?.(turn);
          return;
        }
        const chunk = payload.token.slice(overlap);
        if (!chunk) return;
        const first = !turn.streamText;
        const tail = turn.streamText.slice(-64) + chunk;
        turn.streamText += chunk;
        if (first) callbacks?.onWaitingChat?.(turn);
        if (turn.chatArt?.early) {
          const id = str(payload.targetMessageId) || str(payload.messageId);
          const swipe = payload.targetSwipeId ?? payload.swipeId;
          if (payload.backgroundSwipe || generationId !== turn.generationId || chatId !== turn.chatId ||
            (id && turn.messageId && id !== turn.messageId) || (Number.isSafeInteger(swipe) && swipe !== turn.swipeIndex)) {
            turn.chatArt.early.cancel();
          } else turn.chatArt.early.consider(services, turn, tail, () => !disposed && turns.get(generationId) === turn);
        }
        // Do not reparse a growing chapter on every token.
        if (!crossesSlotBoundary(tail, chunk)) return;
        const extracted = extractSimultaneousSlots(turn.streamText, turn.countPolicy.max, true);
        if (extracted.blocks.length > (turn.projection?.blocks.length ?? 0)) {
          turn.projection = extracted;
          schedulePreview(turn);
        }
      }
    },

    async settleReply(input) {
      const hit = findTurn(input.chatId, input.generationId);
      // With no generation ID, a late end for another message must not
      // cancel the current turn or consume its pending start.
      if (!input.generationId && hit?.[1].messageId &&
          (hit[1].messageId !== input.messageId || hit[1].swipeIndex !== input.swipeIndex)) {
        return { status: "discarded" };
      }
      const start = starts.get(input.chatId);
      if (start && (!input.generationId || start.id === input.generationId)) {
        starts.delete(input.chatId);
        if (start.discarded || start.background) return { status: "discarded" };
      }
      if (!hit) return { status: "not-active" };
      const [turnKey, turn] = hit;
      if (turn.messageId && (turn.messageId !== input.messageId || turn.swipeIndex !== input.swipeIndex)) {
        cancelTurn(turnKey);
        return { status: "discarded" };
      }
      turns.delete(turnKey);
      clearTimeout(turn.timer);
      if (turn.streamGap || !input.content.startsWith(turn.streamText)) turn.chatArt?.early?.cancel();

      const historyId = toHistoryMessageId(input.messageId, input.swipeIndex);
      const planKey = illustrationMessageKey(historyId);
      const previous = input.generationType.toLowerCase() === "continue" ? turn.previous : undefined;
      const discard = (): SettleReplyResult => {
        turn.chatArt?.early?.cancel();
        turn.batch?.cancel();
        cleanupTurnImages(turn);
        callbacks?.onPreviewCancelled?.(turn);
        return { status: "discarded" };
      };
      if (previous && previous.historyId !== historyId) return discard();

      // Prefer the entire persisted reply, including any last block missed by the stream.
      // Remove baked pictures before computing positions. Only the stream needs its old prefix back.
      const saved = extractSimultaneousSlots(previous ? cleanInlayText(input.content) : input.content, turn.countPolicy.max, false);
      const streamed = turn.streamGap ? undefined : extractSimultaneousSlots(turn.streamText, turn.countPolicy.max, true);
      const extraction = !saved.blocks.length && streamed?.blocks.length ? withPreviousText(streamed, previous) : saved;
      if (!extraction.blocks.length) {
        if (previous?.occupied.size) return discard();
        turn.chatArt?.early?.cancel();
        turn.batch?.cancel();
        cleanupTurnImages(turn);
        callbacks?.onPreviewCancelled?.(turn);
        return {
          status: "missing",
          error: labelError("provider-error", PIPELINE_TEXT.missingChatAnalysis, { retryable: false }),
        };
      }

      const cleanReply = cleanMessageContent(input.content);
      let aligned: ReturnType<typeof alignChatAnalysisToFinalReply> | undefined;
      let raw: StoredChatAnalysisEntry["raw"];
      let characters: Array<Record<string, unknown>> | undefined;
      let continuation: StoredChatAnalysisContinuation | undefined;

      try {
        aligned = extraction.blocks.length
          ? alignChatAnalysisToFinalReply(extraction, planKey, turn.detectors, cleanReply)
          : undefined;
        const blocks = aligned?.blocks ?? [];
        const previousForCombine = previous?.analysis;
        continuation = newPositions(previous, blocks);
        if (continuation && !continuation.newSlots.length) return discard();
        const usedChars = previousForCombine?.characters?.length ? new Set<string>() : undefined;
        raw = turn.contract.combine(blocks, previousForCombine, usedChars);
        const keptChars = previousForCombine?.characters?.filter((c) => usedChars?.has(String(c.candidateKey ?? "")));
        characters = keptChars?.length ? keptChars : undefined;
      } catch (e) {
        turn.chatArt?.early?.cancel();
        turn.batch?.cancel();
        cleanupTurnImages(turn);
        callbacks?.onPreviewCancelled?.(turn);
        const dupIdx =
          aligned?.blocks.findIndex((b, idx, list) => list.findIndex((x) => x.slot === b.slot) < idx) ?? -1;
        if (e instanceof ChatAnalysisParseError) {
          return {
            status: "error",
            error: { code: "provider-error", message: e.message, retryable: false },
          };
        }
        if (dupIdx >= 0) {
          return {
            status: "error",
            error: labelError("provider-error", formatLabel(PIPELINE_TEXT.chatAnalysisDuplicateSlot, { n: dupIdx + 1 }), { retryable: false }),
          };
        }
        return {
          status: "error",
          error: labelError("provider-error", PIPELINE_TEXT.chatAnalysisRestoreFailed, { retryable: false }),
        };
      }

      const slots = aligned?.slots ?? [];
      const storedEntry: StoredChatAnalysisEntry = {
        historyId,
        raw,
        snapshot: turn.contract.snapshot,
        slotAnchors: buildSlotAnchors(slots),
        ...(characters ? { characters } : {}),
        ...(continuation ? { continuation } : {}),
        updatedAt: Date.now(),
      };
      await saveStoredEntry(input.chatId, storedEntry).catch((e) =>
        log("warn", "Failed to persist settled chat analysis", toRpcError(e)),
      );

      let activeBatch = turn.batch;
      if (activeBatch && !activeBatch.signal.aborted) {
        if (aligned) activeBatch.alignSlots(aligned.moves, aligned.anchors);
      } else {
        activeBatch?.cancel();
        activeBatch = undefined;
      }

      // A staged reply may have had no message ID, or the host may have
      // moved paragraph boundaries. Use the same alignment for visible
      // previews as the batch uses when committing its finished images.
      const frames = [...turn.previewFrames.values()];
      const previewFrames = frames.map(frame => {
        const moved = aligned?.moves.get("slot:" + frame.slotId) ??
          aligned?.moves.get("slot:" + planKey + ":slot:" + frame.slotIndex);
        const slot = moved ? slots.find(s => "slot:" + s.slotId === moved) : slots[frame.slotIndex];
        if (!slot || slot.slotId === frame.slotId) return frame;
        return { ...frame, slotId: slot.slotId, slotIndex: slot.index,
          before: slot.beforeText.slice(-120), after: slot.afterText.slice(0, 120) };
      });
      if (previewFrames.length && (turn.messageId !== input.messageId || previewFrames.some((p, i) => p !== frames[i]))) {
        callbacks?.onPreviewProgress?.({
          ...turn, messageId: input.messageId, swipeIndex: input.swipeIndex,
          previewFrames: new Map(previewFrames.map(frame => [frame.slotId, frame])),
        });
      }

      const finalRaw = continuation
        ? { ...raw, illustrations: filterContinuationIllustrations(raw.illustrations, continuation) }
        : raw;

      return {
        status: "settled",
        generationId: turn.generationId,
        source: cleanReply,
        scopeKey: `stream:${turn.generationId}`,
        chatArt: turn.chatArt,
        analysis: { raw: finalRaw, snapshot: turn.contract.snapshot },
        ...(activeBatch ? { batch: activeBatch } : {}),
        previewImageIds: turn.previewImageIds,
        previewFrames: previewFrames.sort((a, b) => a.slotIndex - b.slotIndex),
        detectors: turn.detectors,
        slots,
        analysisConfig: turn.analysisConfig,
        ...(continuation ? { continuation } : {}),
      };
    },

    async loadStoredAnalysis(chatId, historyId, slots) {
      const file = await readStoredFile(chatId);
      const entry = file.byHistoryId[historyId];
      if (!entry?.raw || !entry.snapshot) return null;
      const filtered = entry.continuation
        ? { ...entry, raw: { ...entry.raw, illustrations: filterContinuationIllustrations(entry.raw.illustrations, entry.continuation) } }
        : entry;
      const remapped = remapChatAnalysisSlots(filtered as unknown as Record<string, unknown>, slots) as unknown as StoredChatAnalysisEntry;
      return {
        analysis: { raw: remapped.raw, snapshot: remapped.snapshot },
        ...(entry.continuation ? { continuation: entry.continuation } : {}),
      };
    },

    async clearForMessage(chatId, messageId, swipe) {
      await services.storage
        .updateJson<StoredChatAnalysisFile>(
          chatAnalysisPath(chatId),
          { version: 1, byHistoryId: {} },
          (current) => {
            const map = { ...(current?.byHistoryId ?? {}) };
            let changed = false;
            for (const key of Object.keys(map)) {
              const at = key.lastIndexOf("@");
              if (at <= 0) continue;
              const mid = key.slice(0, at);
              const sw = Number(key.slice(at + 1));
              if (mid !== messageId) continue;
              if (swipe === undefined || sw === swipe) {
                delete map[key];
                changed = true;
              }
            }
            return changed ? { version: 1, byHistoryId: map } : current;
          },
        )
        .catch(() => undefined);
    },

    hasActiveTurn(chatId, generationId) {
      return !!findTurn(chatId, generationId);
    },

    dispose() {
      disposed = true;
      starts.clear();
      for (const chatId of waiting.keys()) releaseWaiters(chatId);
      for (const k of [...turns.keys()]) cancelTurn(k);
    },
  };
}
