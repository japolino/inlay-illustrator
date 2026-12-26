/** Leave streaming and AM parsing authoritative. A complete, canonical first
 * roster can pay the latency of one private planner call while AM finishes
 * describing the shot. It cannot cause a lookup, image, or library write. */
import type { InlayConfig } from "../../shared/contract/index.js";
import type { BackendServices, LlmCompleteRequest, LlmCompleteResult } from "../services/types.js";
import type { ActiveChatAnalysisTurn as Turn } from "./chat-analysis.js";
import { firstIdentityCall } from "./novelai-identity.js";

type Rec = Record<string, unknown>;
const object = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const short = (v: unknown, max: number) => typeof v === "string" && !!v.trim() && v.length <= max && !/[\p{C}]/u.test(v);

export function firstRoster(text: string) {
  if (text.length > 14000 || text.includes("[[/AM-")) return;
  // Accept a single, plain paragraph and an unambiguous AM slot. Never
  // reconstruct a truncated tag or use the rest of the user's conversation.
  const marker = "[[AM-SLOT]]";
  text = text.replace(/\r\n/gu, "\n");
  const n = text.indexOf(marker);
  if (n <= 0 || n > 2600 || n !== text.lastIndexOf(marker)) return;
  const prose = text.slice(0, n).trim();
  if (!prose || /[\p{Cc}[\]{}<>]/u.test(prose) || !text.startsWith(prose + "\n\n" + marker + "\n")) return;
  const line = text.slice(n + marker.length + 1);
  if (!line.startsWith('{"generated_actor_proposals":[')) return;
  const end = line.indexOf('],"interaction":');
  if (end < 0 || end > 11000) return;
  const head = line.slice(0, end + 1);
  if (!head.includes('],"illustrations":[{"actor_roster":[')) return;
  const raw = head + "}]}";
  let body: unknown;
  try {
    body = JSON.parse(raw);
    // A canonical compact round trip rejects duplicate keys and ambiguous escapes.
    if (!object(body) || JSON.stringify(body) !== raw || Object.keys(body).length !== 2) return;
  } catch { return; }
  const group = body.generated_actor_proposals, frames = body.illustrations;
  if (!Array.isArray(group) || group.length < 1 || group.length > 4 || !Array.isArray(frames) || frames.length !== 1) return;
  const first = frames[0];
  if (!object(first) || Object.keys(first).length !== 1 || !Array.isArray(first.actor_roster) || first.actor_roster.length !== group.length) return;
  let tagged = false;
  for (const [i, proposal] of group.entries()) {
    const id = "free_" + (i + 1), actor = first.actor_roster[i];
    if (!object(proposal) || proposal.candidateKey !== id || !short(proposal.label, 112) || !short(proposal.sex, 20) ||
      Object.keys(proposal).some((k) => !["candidateKey", "label", "tags", "sex", "instruction", "profile"].includes(k))) return;
    if (!object(actor) || actor.candidateKey !== id || actor.actorId !== "actor_" + (i + 1) || Object.keys(actor).length !== 2) return;
    const profile = proposal.profile;
    if (!object(profile) || !Array.isArray(profile.recognitionKeys) || !object(profile.basePromptGroups) ||
      profile.recognitionKeys.length > 5 || !profile.recognitionKeys.every((s) => short(s, 96))) return;
    if (Object.keys(profile).some((k) => !["recognitionKeys", "formLabel", "humanlike", "basePromptGroups", "defaultOutfit"].includes(k)) ||
      Object.keys(profile.basePromptGroups).some((k) => /^identity[._-]character_tag$/iu.test(k.normalize("NFKC").trim()) &&
        k !== "identity.character_tag")) return;
    const tags = profile.basePromptGroups["identity.character_tag"];
    if (tags === undefined) continue;
    if (!Array.isArray(tags) || tags.length !== 1 || !short(tags[0], 96) ||
      !/^[a-z0-9][a-z0-9_ '!.():-]*$/iu.test(tags[0]) ||
      /::|\b(?:cosplay|costume|original|oc|unknown|unidentified|unspecified)\b/iu.test(tags[0].replace(/_/gu, " "))) return;
    tagged = true;
  }
  if (tagged) return { prose, body };
}

function enabled(config: InlayConfig) {
  const n = config.novelai;
  return config.enabled !== false && n.artDirection === true && n.artDirectionIdentity === true && n.artDirectionEarly === true;
}

type Destination = { model: string; connection: string };

/** Re-read preferences before disclosing unfinished text and before a later
 * public lookup. The turn's snapshot alone cannot authorize a new request. */
export async function verificationMode(services: BackendServices, snapshot: InlayConfig, art: Destination) {
  const [config, mode, image] = await Promise.all([
    services.storage.loadConfig(), services.storage.loadChatImageGenerationSettings(), services.images.resolveTarget(),
  ]);
  if (config.enabled === false || config.novelai.artDirection !== true || config.novelai.artDirectionIdentity !== true ||
    !mode.autoGenerationEnabled || mode.illustrationSource !== "chat" ||
    !image.isNovelAIV5 || image.lumiverseProvider !== "novelai" || image.model !== art.model || image.connectionId !== art.connection ||
    JSON.stringify(config.analysis) !== JSON.stringify(snapshot.analysis)) return;
  return enabled(config) ? "early" : "ordinary";
}

async function plannerRoute(services: BackendServices, request: LlmCompleteRequest) {
  const target = await services.llm.analyzerTarget(request.settings);
  let connection = request.settings?.connectionId;
  if (!connection) {
    const choices = await services.llm.listConnections();
    connection = (choices.find((c) => c.isDefault) ?? choices[0])?.id;
  }
  if (!connection || !target.provider || !target.model) throw new Error("Unknown verification route");
  return { connection, model: target.model, provider: target.provider };
}

/** Scope all state to one reply. No shared cache can see unconfirmed results. */
export class EarlyIdentity {
  private readonly controller = new AbortController();
  private started = false;
  private claimed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private entry?: {
    owner: BackendServices["llm"];
    request: string;
    target: Awaited<ReturnType<typeof plannerRoute>>;
    life: AbortSignal;
    pending: Promise<LlmCompleteResult | undefined>;
  };

  private clearDeadline() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  cancel() {
    this.clearDeadline();
    this.controller.abort();
    this.entry = undefined;
  }

  consider(services: BackendServices, turn: Turn, tail: string, active: () => boolean) {
    const art = turn.chatArt;
    if (this.started || this.claimed || this.controller.signal.aborted || turn.controller.signal.aborted ||
      turn.generationType !== "normal" || turn.streamGap || turn.previous || turn.projection || turn.contract.comic ||
      !turn.messageId || !art?.checks || !enabled(turn.config) || !tail.includes('"interaction":')) return;
    const partial = firstRoster(turn.streamText);
    if (!partial) return;
    this.started = true;
    const request = firstIdentityCall(turn.config, turn.contractInput.context, art.model, partial.body, partial.prose);
    if (!request) return;
    const signal = AbortSignal.any([this.controller.signal, turn.controller.signal]);
    // Check live consent and routing just before the speculative disclosure.
    // If the block closes first, the ordinary request wins.
    void Promise.all([verificationMode(services, turn.config, art), plannerRoute(services, request)]).then(([mode, target]) => {
      if (mode !== "early" || signal.aborted || this.claimed || !active() || turn.streamGap || turn.projection) return;
      // Only the planner has a deadline. A finished answer remains valid
      // for this turn while the chat model writes the rest of a long shot.
      this.timer = setTimeout(() => this.cancel(), request.settings?.timeoutMs ?? 40000);
      this.entry = {
        owner: services.llm, request: JSON.stringify(request), target, life: signal,
        pending: services.llm.complete(request, { signal }).catch(() => undefined).finally(() => this.clearDeadline()),
      };
    }).catch(() => this.cancel());
  }

  async claim(services: BackendServices, request: LlmCompleteRequest, signal: AbortSignal) {
    if (this.claimed) return;
    this.claimed = true;
    const entry = this.entry;
    this.entry = undefined;
    if (!entry || entry.owner !== services.llm || entry.request !== JSON.stringify(request) || signal.aborted) {
      this.cancel();
      return;
    }
    const stop = AbortSignal.any([signal, entry.life]);
    if (stop.aborted) { this.cancel(); return; }
    let done!: () => void;
    const cancelled = new Promise<undefined>((resolve) => { done = () => resolve(undefined); });
    stop.addEventListener("abort", done, { once: true });
    try {
      // The same LLM service can resolve to another default model mid-turn.
      const check = async () => {
        const target = await plannerRoute(services, request);
        if (target.provider !== entry.target.provider || target.model !== entry.target.model || target.connection !== entry.target.connection) return;
        const answer = await entry.pending;
        if (stop.aborted || !answer || answer.model !== target.model ||
          answer.connectionId !== target.connection ||
          !object(answer.parsed) || !Array.isArray(answer.parsed.cast)) return;
        return answer;
      };
      return await Promise.race([check(), cancelled]);
    } catch {
      return;
    } finally {
      stop.removeEventListener("abort", done);
      this.cancel();
    }
  }
}
