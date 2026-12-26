/**
 * Keep explicitly named library identities available to the illustrator even
 * when the roster vote falls short. The upstream selector, its probabilities and
 * the locked plan remain intact. Only already eligible AM bindings can reappear.
 */
import { v5 } from "../../engine/index.js";

type Rec = Record<string, unknown>;
type NamedActor = { candidateKey: string; name: string; [key: string]: unknown };
type Entry = "actor_candidates" | "actor_candidate_overlay";
const lanes: Entry[] = ["actor_candidates", "actor_candidate_overlay"];
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const rec = (v: unknown): Rec => v && typeof v === "object" && !Array.isArray(v) ? v as Rec : {};
const key = (v: unknown): string => typeof v === "string" ? v.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase() : "";

export interface NamedRoster {
  actors: Array<{ lane: Entry; actor: NamedActor }>;
  outfits: Set<string>;
  slots: Record<string, unknown>;
}

function mentions(source: string, alias: string): boolean {
  if (alias.length > 96 || !/\p{L}/u.test(alias) || !source.includes(alias)) return false;
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(alias)) return [...alias].length >= 2;
  if (alias.length < 3) return false;
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp("(?:^|[^\\p{L}\\p{N}])" + escaped + "(?![\\p{L}\\p{N}])", "u").test(source);
}

/** Definite descriptions often shorten after introduction. Resolve “the
 * tournament host” → “the host” only if that shorter form is unambiguous.
 * A possessive or a prepositional phrase may describe a different subject. */
function definiteRole(name: string): string {
  const match = /^the (?:[\p{L}-]+ ){1,4}([\p{L}-]{3,})$/u.exec(name);
  return match && !/\b(?:of|for|in|on|with|from|at|by|and|or|to|under|over)\b/u.test(name) ? "the " + match[1] : "";
}

export function sceneMatches(source: string, actors: readonly unknown[]) {
  const byName = new Map<string, Set<string>>();
  const named = new Set<string>();
  const allowed = new Set<string>();
  const shortNames = new Map<string, Set<string>>();
  for (const c of actors.map(rec)) {
    const meta = rec(c.identityMetadata), aliases = rec(meta.aliasSources);
    const id = c.lorebookPromptKey || c.key;
    if (typeof id !== "string") continue;
    const activation = rec(meta.loreActivation);
    if (activation.useRegex !== true && activation.selective !== true) allowed.add(id);
    const title = key(meta.canonicalName) || key(c.characterName);
    const short = definiteRole(title);
    if (short) {
      if (!shortNames.has(short)) shortNames.set(short, new Set());
      shortNames.get(short)!.add(id);
    }
    for (const v of [c.characterName, meta.canonicalName, ...list(aliases.activationKeys), ...list(aliases.customMatchingKeys)]) {
      const alias = key(v);
      if (!alias) continue;
      if (!byName.has(alias)) byName.set(alias, new Set());
      byName.get(alias)!.add(id);
    }
  }
  // An exact name or a user-specified alias takes priority over inferred titles.
  for (const [alias, ids] of shortNames) if (!byName.has(alias)) byName.set(alias, ids);
  const scene = key(source);
  for (const [alias, ids] of byName) {
    const [id] = ids;
    if (ids.size === 1 && id && allowed.has(id) && mentions(scene, alias)) named.add(id);
  }
  return { byName, named };
}

export function namedRoster(context: unknown): NamedRoster | undefined {
  const ctx = rec(context);
  if (!ctx.rosterSelectionEnabled || !list(ctx.actorCandidates).length) return;
  const source = rec(ctx.chatContext).latest_assistant_response;
  if (typeof source !== "string" || !source) return;
  const { byName, named } = sceneMatches(source, list(ctx.actorCandidates));
  if (!named.size) return;
  // Use the same compact representation as AM. No source biographies, IDs,
  // image references or local-only fields are copied into the LLM request.
  const { request, candidates } = v5.buildV5AnalyzerRequest({ context: context as v5.V5AnalyzerContext });
  const wire = v5.toV5WirePayload(request.payload);
  const actors: NamedRoster["actors"] = [];
  for (const lane of lanes) {
    for (const a of list(wire[lane]).map(rec)) {
      if (typeof a.candidateKey !== "string" || typeof a.name !== "string" || a.kind === "persona") continue;
      if (!named.has(candidates.sourceKeyByCandidateKey[a.candidateKey])) continue;
      if ((byName.get(key(a.name))?.size ?? 0) > 1) continue;
      actors.push({ lane, actor: a as NamedActor });
    }
  }
  return actors.length ? {
    actors, slots: rec(wire.slot_hints),
    outfits: new Set(list(wire.outfit_creation_candidates).filter((s): s is string => typeof s === "string")),
  } : undefined;
}

/** Mutates only a freshly parsed wire message. This is availability, not attendance. */
export function restoreNames(body: Rec, roster: NamedRoster): number {
  if (!Array.isArray(body.actor_candidates) && !Array.isArray(body.actor_candidate_overlay)) return 0;
  const existing = lanes.flatMap((k) => list(body[k]).map(rec));
  const keys = new Set(existing.map((v) => v.candidateKey));
  const names = new Set(existing.map((v) => key(v.name)));
  const restored = new Set<string>();
  for (const { lane, actor } of roster.actors) {
    if (keys.has(actor.candidateKey) || names.has(key(actor.name))) continue;
    body[lane] = [...list(body[lane]), actor];
    if (roster.outfits.has(actor.candidateKey) && Array.isArray(body.outfit_creation_candidates))
      body.outfit_creation_candidates = [...new Set([...body.outfit_creation_candidates, actor.candidateKey])];
    keys.add(actor.candidateKey);
    names.add(key(actor.name));
    restored.add(actor.candidateKey);
  }
  if (restored.size) {
    const hints = rec(body.slot_hints);
    for (const [n, hintsForSlot] of Object.entries(roster.slots)) {
      const matches = list(hintsForSlot).filter((s) => typeof s === "string" && restored.has(s));
      if (matches.length && /^\d+$/u.test(n)) hints[n] = [...new Set([...list(hints[n]), ...matches])];
    }
    if (Object.keys(hints).length) body.slot_hints = hints;
  }
  return restored.size;
}
