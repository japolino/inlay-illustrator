/**
 * Asset Maid 0.9.94 simultaneous chat analysis & streaming pre-generation helpers.
 * Thin typed wrappers over the verbatim sliced core in `../core/asset-maid-core.ts`.
 */
import {
  buildV5ChatAnalysisContract as coreBuildV5ChatAnalysisContract,
  recoverV5ChatAnalysis as coreRecoverV5ChatAnalysis,
  renderV5ChatAnalysisPrompt as coreRenderV5ChatAnalysisPrompt,
  extractChatAnalysisBlocks as coreExtractChatAnalysisBlocks,
  R4t as scanChatAnalysisBlock,
  stripChatAnalysisBlocks as coreStripChatAnalysisBlocks,
  stripChatAnalysisPromptMessages as coreStripChatAnalysisPromptMessages,
  parseChatAnalysisSlots as coreParseChatAnalysisSlots,
  alignChatAnalysisToFinalReply as coreAlignChatAnalysisToFinalReply,
  buildChatAnalysisAnchors as coreBuildChatAnalysisAnchors,
  buildSlotAnchors as coreBuildSlotAnchors,
  remapChatAnalysisSlots as coreRemapChatAnalysisSlots,
  filterContinuationIllustrations as coreFilterContinuationIllustrations,
  validateChatAnalysisCharacters as coreValidateChatAnalysisCharacters,
  buildChatAnalysisCandidateSlots as coreBuildChatAnalysisCandidateSlots,
  StreamingImageBatch as CoreStreamingImageBatch,
  StreamingReferenceStore as CoreStreamingReferenceStore,
  STREAMING_REFERENCE_BLOB_SYMBOL,
  ChatAnalysisParseError,
  normalizeChatAnalysisText as coreNormalizeChatAnalysisText,
  isSameChatAnalysisText as coreIsSameChatAnalysisText,
  startsWithChatAnalysisText as coreStartsWithChatAnalysisText,
  parseChatAnalysisJson as coreParseChatAnalysisJson,
} from "../core/asset-maid-core";
import type { V5RuleRuntime } from "./runtime";
import type { IllustrationSlot, NativeAssetDetector } from "../text/slots";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

export { STREAMING_REFERENCE_BLOB_SYMBOL, ChatAnalysisParseError };

export interface ChatAnalysisExtractedBlock {
  raw: string;
  offset: number;
}

export interface ChatAnalysisExtraction {
  body: string;
  blocks: ChatAnalysisExtractedBlock[];
  hadBlocks: boolean;
  incomplete?: number;
}

export interface ChatAnalysisParsedBlock {
  slot: number;
  raw: string;
  parsed: Record<string, unknown>;
}

export interface ChatAnalysisSlotParse {
  slots: IllustrationSlot[];
  blocks: ChatAnalysisParsedBlock[];
  exclusions: string[];
}

export interface ChatAnalysisAlignment extends ChatAnalysisSlotParse {
  moves: Map<string, string>;
  anchors: Map<string, string>;
}

export interface ChatAnalysisContract {
  readonly comic: boolean;
  readonly instructions: string;
  readonly inlinePayload: Record<string, unknown>;
  readonly snapshot: unknown;
  combine(
    blocks: readonly ChatAnalysisParsedBlock[],
    previous?: unknown,
    usedCharacterKeys?: Set<string>,
  ): {
    illustrations: Array<{ slot_number: number; [key: string]: unknown }>;
    generated_actor_proposals?: unknown;
    generated_outfit_proposals?: unknown;
    [key: string]: unknown;
  };
}

export interface ChatAnalysisPromptMessages {
  specification: string;
  turn: string;
}

export interface StreamingBatchProgress {
  limit: number;
  completed: number;
  failed: number;
  generating: boolean;
}

export interface StreamingImageBatchLike {
  readonly limit: number;
  readonly signal: AbortSignal;
  readonly accepting: boolean;
  readonly references: {
    get(key: string, keep?: boolean): unknown;
    failed(key: string, error: unknown): void;
    stage(key: string, image: unknown): unknown;
    saved(image: unknown, asset: unknown): void;
    bind(reference: unknown): unknown;
    fingerprint(value: unknown): string;
    restore(result: unknown): unknown;
    clear(): void;
  };
  observeProgress(callback?: (progress: StreamingBatchProgress) => void): void;
  has(token: string): boolean;
  schedule(task: (signal: AbortSignal) => Promise<void>): void;
  alignPreview(anchors: Map<string, string>): void;
  alignSlots(moves: Map<string, string>, anchors: Map<string, string>): void;
  finish(signal?: AbortSignal): Promise<void>;
  cancel(): void;
  release(token: string): void;
  discardImages(): void;
  seedAllocator(): unknown;
  generate(preview: boolean, token: string, key: string, run: () => Promise<unknown>): Promise<unknown>;
}

export const StreamingImageBatch = CoreStreamingImageBatch as unknown as new (
  limit: number,
  stage?: (bytes: Uint8Array) => Promise<{ read(): Promise<Uint8Array>; remove(): Promise<void> } | null>,
) => StreamingImageBatchLike;

export const StreamingReferenceStore = CoreStreamingReferenceStore as unknown as new () => StreamingImageBatchLike["references"];

/** Build the V5 simultaneous chat-analysis contract (`s5e_94`). */
export function buildV5ChatAnalysisContract(runtime: V5RuleRuntime, input: Record<string, unknown>): ChatAnalysisContract {
  return (coreBuildV5ChatAnalysisContract as AnyFn)(runtime, input) as ChatAnalysisContract;
}

/** Recover a chat-analysis payload against candidate slots (`m5e_94`). */
export function recoverV5ChatAnalysis(
  runtime: V5RuleRuntime,
  input: Record<string, unknown>,
  analysis: { raw: unknown; snapshot: unknown },
): { response: { illustrations: unknown[]; [key: string]: unknown }; [key: string]: unknown } {
  return (coreRecoverV5ChatAnalysis as AnyFn)(runtime, input, analysis);
}

/** Render the `{ specification, turn }` system messages injected into chat requests (`L4t`). */
export function renderV5ChatAnalysisPrompt(contract: ChatAnalysisContract): ChatAnalysisPromptMessages {
  return (coreRenderV5ChatAnalysisPrompt as AnyFn)(contract) as ChatAnalysisPromptMessages;
}

/** Extract `[[AM-SLOT]]...[[/AM-SLOT]]` (and legacy `[[AM-V5:...]]`) blocks from raw chat output (`ZK_94`). */
export function extractChatAnalysisBlocks(text: string): ChatAnalysisExtraction {
  return (coreExtractChatAnalysisBlocks as AnyFn)(String(text ?? "")) as ChatAnalysisExtraction;
}

/**
 * Some replies end a scene with a newline instead of the AM closing tag.
 * Use Asset Maid's string-aware scanner and insert a delimiter only into
 * the parser input. The raw chat and prompt are never rewritten here.
 */
export function extractSimultaneousSlots(text: string, maxScenes: number, streaming: boolean): ChatAnalysisExtraction {
  const original = extractChatAnalysisBlocks(text);
  if (!original.incomplete || text.length > 1_000_000 || !Number.isSafeInteger(maxScenes) || maxScenes < 1) return original;
  const marker = /^[ \t]*\[\[AM[-_]SLOT\]\]/gimu;
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  for (let match = marker.exec(text); match; match = marker.exec(text)) {
    if (++count > maxScenes) break;
    const start = marker.lastIndex;
    const { close, objectEnd, limit } = scanChatAnalysisBlock(text, start);
    marker.lastIndex = limit;
    if (close >= 0 || objectEnd <= start || objectEnd > limit) continue;
    // Skip code examples and wait for the next line to actually begin.
    // A split delimiter, a dangling JSON suffix or a mere pause is not prose.
    const rest = text.slice(objectEnd, limit);
    if (!/^[ \t]*(?:\r?\n|$)/u.test(rest)) continue;
    const next = rest.trimStart();
    if ((!next && streaming && limit === text.length) || /^[,}\]]|^\[(?:$|\[)|^(?:\x60{3}|~~~)/u.test(next)) continue;
    if ((text.slice(0, match.index).match(/^[ \t]*(?:\x60{3}|~~~)/gmu)?.length ?? 0) % 2) continue;
    try {
      const scene = JSON.parse(text.slice(start, objectEnd))?.illustrations;
      if (!Array.isArray(scene) || scene.length !== 1 || !scene[0]?.frame_placement ||
          typeof scene[0].frame_placement !== "object" || Array.isArray(scene[0].frame_placement)) continue;
    } catch {
      continue;
    }
    parts.push(text.slice(cursor, objectEnd), "[[/AM-SLOT]]");
    cursor = objectEnd;
  }
  if (!parts.length) return original;
  // Reuse the standard placement checks, duplicate-key detection and
  // contract validation. Never accept a repair that changes the story.
  const recovered = extractChatAnalysisBlocks(parts.join("") + text.slice(cursor));
  return recovered.body === original.body ? recovered : original;
}

/** Strip inline `[[AM-SLOT]]` / `[[AM-SETUP]]` / `[[AM-V5:...]]` blocks from text (`eF_94`). */
export function stripChatAnalysisBlocks(text: string): string {
  return (coreStripChatAnalysisBlocks as AnyFn)(String(text ?? "")) as string;
}

/** Filter out previously injected `[Asset Maid V5 ...]` chat-analysis system messages (`pMe_94`). */
export function stripChatAnalysisPromptMessages<T extends { role: string; content: unknown }>(messages: readonly T[]): T[] {
  return messages.filter((m) =>
    typeof m.content !== "string" || (coreStripChatAnalysisPromptMessages as AnyFn)([m]).length > 0,
  );
}

/** Parse extracted blocks into candidate paragraph slots (`iMe`). */
export function parseChatAnalysisSlots(
  extracted: ChatAnalysisExtraction,
  messageKey: string,
  detectors: readonly NativeAssetDetector[] = [],
  streaming = false,
): ChatAnalysisSlotParse {
  return (coreParseChatAnalysisSlots as AnyFn)(extracted, messageKey, [...detectors], streaming) as ChatAnalysisSlotParse;
}

/** Align extracted streaming blocks onto the final settled reply (`N4t`). */
export function alignChatAnalysisToFinalReply(
  extracted: ChatAnalysisExtraction,
  messageKey: string,
  detectors: readonly NativeAssetDetector[] = [],
  finalReply: string,
): ChatAnalysisAlignment {
  return (coreAlignChatAnalysisToFinalReply as AnyFn)(extracted, messageKey, [...detectors], finalReply) as ChatAnalysisAlignment;
}

export function buildChatAnalysisAnchors(parsed: ChatAnalysisSlotParse): Map<string, string> {
  return (coreBuildChatAnalysisAnchors as AnyFn)(parsed) as Map<string, string>;
}

export function buildSlotAnchors(slots: readonly IllustrationSlot[]): Record<string, string> {
  return (coreBuildSlotAnchors as AnyFn)(slots) as Record<string, string>;
}

export function remapChatAnalysisSlots<T extends Record<string, unknown>>(stored: T, slots: readonly IllustrationSlot[]): T {
  return (coreRemapChatAnalysisSlots as AnyFn)(stored, slots) as T;
}

export function filterContinuationIllustrations<T extends { slot_number: number }>(
  illustrations: readonly T[],
  continuation: { messageId: string; revisionId: string; newSlots: number[] } | undefined,
): T[] {
  return (coreFilterContinuationIllustrations as AnyFn)(illustrations, continuation) as T[];
}

export function validateChatAnalysisCharacters(characters: unknown): Array<Record<string, unknown>> {
  return (coreValidateChatAnalysisCharacters as AnyFn)(characters) as Array<Record<string, unknown>>;
}

export function buildChatAnalysisCandidateSlots(
  slots: readonly IllustrationSlot[],
  evidence?: { actorHintsBySlot: Map<string, readonly string[]> },
): Array<{ slot_id: string; slot_number: number; before: string; after: string; actor_hints?: string[] }> {
  return (coreBuildChatAnalysisCandidateSlots as AnyFn)(slots, evidence);
}

export function normalizeChatAnalysisText(text: string): string {
  return (coreNormalizeChatAnalysisText as AnyFn)(String(text ?? "")) as string;
}

export function isSameChatAnalysisText(a: string, b: string): boolean {
  return (coreIsSameChatAnalysisText as AnyFn)(a, b) as boolean;
}

export function startsWithChatAnalysisText(prefix: string, full: string): boolean {
  return (coreStartsWithChatAnalysisText as AnyFn)(prefix, full) as boolean;
}

export function parseChatAnalysisJson(raw: string): Record<string, unknown> {
  return (coreParseChatAnalysisJson as AnyFn)(raw) as Record<string, unknown>;
}
