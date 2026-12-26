/**
 * One optional NovelAI session per reply. AM recovers the whole prefix every
 * time a block closes. Share only planning decisions across these passes.
 * Never reuse a prepared BatchItem: its callbacks belong to one engine run.
 */
import type { ChatAnalysisContract } from "../../engine/index.js";
import type { InlayConfig } from "../../shared/contract/index.js";
import { supportsTagLookup } from "../../shared/contract/bridge.js";
import type { BackendServices, ResolvedImageTarget } from "../services/types.js";
import type { GenerateMessageRequest } from "./generate.js";
import { sceneMatches } from "./novelai-cast.js";
import { inkStyle } from "./novelai-composition.js";
import { ArtDirection, directChatContract } from "./novelai-direction.js";
import { EarlyIdentity, verificationMode } from "./novelai-early.js";
import type { IdentityResult } from "./novelai-identification.js";
import { createIdentityDirector } from "./novelai-identity.js";
import type { PlanningCache } from "./novelai-planning.js";
import { createRefiner } from "./novelai-refine.js";

type Rec = Record<string, unknown>;
type ChatPlan = NonNullable<GenerateMessageRequest["chatAnalysis"]>;
type Request = Pick<GenerateMessageRequest, "config" | "slots" | "assertTarget" | "signal">;
const rec = (v: unknown): Rec => v && typeof v === "object" && !Array.isArray(v) ? v as Rec : {};

export interface ChatArt {
  model: string;
  connection: string;
  monochrome: boolean;
  nearby: boolean;
  checks?: PlanningCache<IdentityResult>;
  early?: EarlyIdentity;
  frames?: PlanningCache<Rec>;
}

export function startChatArt(config: InlayConfig, target: ResolvedImageTarget, scene: unknown, artistId?: string): ChatArt | undefined {
  const options = config.novelai;
  if (!target.isNovelAIV5 || target.lumiverseProvider !== "novelai" || options.artDirection !== true
    || [scene, options.v5UserDirections.scene.presetId].some((id) => id === "comic" || id === "pov")) return;
  const medium = config.characterPrompt.artistPrompts.find((entry) => entry.id === artistId)?.prompt ?? "";
  return {
    model: target.model,
    connection: target.connectionId,
    monochrome: inkStyle(medium),
    nearby: options.artDirectionContext === true,
    ...(options.artDirectionIdentity === true && supportsTagLookup(target.model) ? {
      checks: new Map(), ...(options.artDirectionEarly === true && { early: new EarlyIdentity() }),
    } : {}),
    ...(options.artDirectionRefine === true ? { frames: new Map() } : {}),
  };
}

/** Simultaneous already receives the unfiltered candidate catalog. Resolve
 * mentions against that exact snapshot instead of inventing another roster.
 * The chat has its own history. Never recopy user text into a system message. */
export function chatArtContract(
  contract: ChatAnalysisContract, art: ChatArt, context: unknown, messages: readonly { role: string; content: string }[],
): ChatAnalysisContract {
  const candidates = rec(context).actorCandidates;
  const hints: string[] = [];
  if (Array.isArray(candidates) && candidates.length) {
    let lastUser = messages.length - 1;
    while (lastUser >= 0 && messages[lastUser]?.role !== "user") lastUser--;
    const user = messages[lastUser]?.content.slice(-8000) ?? "";
    const previous = art.nearby && user.length < 8000
      ? messages.slice(0, lastUser < 0 ? messages.length : lastUser).reverse().find((m) => m.role === "assistant")?.content.slice(user.length - 8000) : "";
    const { named } = sceneMatches([previous, user].filter(Boolean).join("\n"), candidates);
    const sources = rec(rec(contract.snapshot).candidateSourceKeys);
    for (const [key, source] of Object.entries(sources)) {
      if (typeof source === "string" && named.has(source)) hints.push(key);
    }
  }
  return directChatContract(contract, {
    monochrome: art.monochrome, verify: !!art.checks, nearby: art.nearby, named: hints,
  });
}

export async function prepareChatArt(
  services: BackendServices, art: ChatArt, analysis: ChatPlan, context: unknown, req: Request, target: ResolvedImageTarget,
) {
  const { signal, config } = req;
  if (config.novelai.artDirection !== true || art.model !== target.model || art.connection !== target.connectionId ||
    target.lumiverseProvider !== "novelai" || !target.isNovelAIV5) {
    art.early?.cancel();
    return;
  }
  signal.throwIfAborted();
  const early = art.early;
  if (early && (config.novelai.artDirectionEarly !== true || config.novelai.artDirectionIdentity !== true)) early.cancel();
  const identities = art.checks ? createIdentityDirector(services, req, context, target.model, signal, art.checks,
    early ? {
      async allowed() {
        const mode = await verificationMode(services, config, art);
        if (mode !== "early") early.cancel();
        return !!mode;
      },
      claim: (request, stop) => early.claim(services, request, stop),
    } : undefined) : undefined;
  const direction = new ArtDirection(art.monochrome, undefined, undefined, identities);
  // The combined payload has real paragraph numbers, including on Continue
  // and after alignment. Extract art notes before AM validates the scene.
  const original = { parsed: analysis.raw, raw: "" };
  const checked = identities
    ? await identities.review(original, req.slots.map((slot) => slot.beforeText), signal)
    : original;
  signal.throwIfAborted();
  const raw = direction.collect(checked).parsed;
  const refine = art.frames ? createRefiner(services, req, direction, signal, undefined, art.frames) : undefined;
  return { direction, refine, raw };
}
