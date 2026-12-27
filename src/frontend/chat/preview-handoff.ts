import type { ChatMessageUiState } from "../../shared/contract/chat-dom.js";
import type { GenerationJobSnapshot, IllustrationPreview } from "../../shared/contract/rpc.js";
import { historyIdOfKey } from "./dom.js";

export type PreviewJob = Pick<GenerationJobSnapshot, "jobId" | "chatId" | "messageKey" | "attemptKind"> & Partial<GenerationJobSnapshot>;

/** Progress is not a replacement for a rendered frame. A successor may
 * start with no slots, return slots in pieces, or re-align a slot ID. */
export function mergeFrames(previous: PreviewJob | undefined, next: GenerationJobSnapshot): GenerationJobSnapshot {
  if (!previous || previous.chatId !== next.chatId ||
      (historyIdOfKey(previous.messageKey) !== historyIdOfKey(next.messageKey) && !previous.messageKey.startsWith("stream:"))) {
    return next;
  }
  const frames = new Map(previous.previews?.filter(p => p.imageId).map(p => [p.slotId, p]));
  for (const p of next.previews ?? []) {
    if (!p.imageId && frames.get(p.slotId)?.imageId) continue;
    if (p.imageId) for (const [id, old] of frames) {
      if (old.imageId === p.imageId && id !== p.slotId) frames.delete(id);
    }
    frames.set(p.slotId, p);
  }
  return {
    ...next,
    suppressNativeAssets: next.suppressNativeAssets ?? previous.suppressNativeAssets,
    previews: [...frames.values()].sort((a, b) => a.slotIndex - b.slotIndex),
  };
}

/** The history response is authoritative only for entries still baked
 * into this swipe. A display script can replace their HTML at any time.
 * No entry, revision or manually removed picture is revived from history. */
export function publishedFrames(state: ChatMessageUiState): PreviewJob | undefined {
  if (!state.activeRevisionId || !state.eligible) return;
  const previews: IllustrationPreview[] = [];
  for (const slot of state.slots) {
    if (!slot.placement) continue;
    const selected = slot.entries.find(e => e.entryId === slot.selectedEntryId);
    if (!selected?.imageId || selected.width <= 0 || selected.height <= 0) continue;
    previews.push({
      ...slot.placement, slotId: slot.slotId, slotIndex: slot.slotIndex, imageId: selected.imageId,
      width: selected.width, height: selected.height,
    });
  }
  if (!previews.length) return;
  return {
    chatId: state.chatId, messageKey: state.messageKey, jobId: "published:" + state.activeRevisionId,
    attemptKind: "automatic", suppressNativeAssets: state.suppressNativeAssets, previews,
  };
}
