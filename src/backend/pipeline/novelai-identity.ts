/** One identity pass for the cast actually chosen by the planner. Allocation,
 * persistence and the image queue still belong to Asset Maid. */
import type { AnalyzerClientLike, BackendServices } from "../services/types.js";
import type { GenerateMessageRequest } from "./generate.js";
import type { Composition } from "./novelai-composition.js";
import { readFormOwners } from "./form-awareness.js";
import { copiedNameTag, resolveIdentities, type IdentitySubject, type IdentityResult } from "./novelai-identification.js";
import { supportsTagLookup } from "../../shared/contract/bridge.js";
import { planOnce, type PlanningCache } from "./novelai-planning.js";

type Rec = Record<string, unknown>;
type Reply = Awaited<ReturnType<AnalyzerClientLike["complete"]>>;
const rec = (v: unknown): Rec => v && typeof v === "object" && !Array.isArray(v) ? v as Rec : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
const field = "identity.character_tag";
const formsKey = (s: unknown) => str(s).toLowerCase();
const names = (v: unknown) => list(v).map(str).filter(Boolean).slice(0, 5).map((s) => s.slice(0, 96));
const otherBody = /\b(?:possessed|body swap|borrowed body|occup(?:ied|ying) (?:a |the )?(?:new |other )?body|(?:woman|man|new|female|male|human|young|another|temporary|borrowed|other|old|different) vessel)\b/iu;

type Source = { key: string; identityKey?: string; formId?: string; previousTag?: string };
type Target = Source & { subject: IdentitySubject; fingerprint?: string };
export type VerifiedIdentity = Source & IdentityResult;

// Reuse only an unchanged automatic form on this user's service. A name is
// never a cache key. No extension storage writes or shared cross-user rows.
type Entry = { result: IdentityResult; expires: number };
const memory = new WeakMap<BackendServices["imageBytes"], Map<string, Entry>>();
const stamp = (model: string, key: string, label: string, form: Rec) =>
  JSON.stringify([model, key, label, form.formId ?? form.id, form.label, form.gender, form.humanlike, form.basePromptGroups]);

function gather(context: unknown, body: Rec, model: string, savedMatches: Map<string, Entry>, verified: Map<string, VerifiedIdentity>): Target[] {
  const cast = new Set(list(body.illustrations).flatMap((v) => list(rec(v).actor_roster).map((a) => str(rec(a).candidateKey))).filter(Boolean));
  const fresh = list(body.generated_actor_proposals).map(rec);
  const candidates = list(rec(context).actorCandidates).map(rec);
  const owners = candidates.length ? readFormOwners(context) : new Map();
  const targets: Target[] = [];
  for (const key of cast) {
    if (targets.length >= 12) break;
    const owner = owners.get(formsKey(key));
    const matching = fresh.filter((p) => p.candidateKey === key);
    const id = targets.length + 1;
    if (!owner && matching.length === 1 && /^free_\d+$/u.test(key)) {
      const proposal = matching[0]!, profile = rec(proposal.profile);
      const label = str(proposal.label).slice(0, 112), aliases = names(profile.recognitionKeys);
      if (!label || !Object.keys(profile).length || otherBody.test([label, ...aliases, str(profile.formLabel)].join(" "))) continue;
      const guess = names(rec(profile.basePromptGroups)[field])[0] ?? "";
      targets.push({ key, subject: { id, label, aliases, sex: str(proposal.sex).slice(0, 20), guess } });
      continue;
    }
    // Only single-form automatic actors. A verbatim, unqualified full name
    // is eligible for a narrow spelling check. Chosen aliases stay locked.
    if (!owner || owner.candidateKey !== key || owner.forms.length !== 1 || matching.length) continue;
    const registered = candidates.filter((c) => (c.lorebookPromptKey || c.key) === owner.identityKey);
    const saved = registered[0];
    if (registered.length !== 1 || saved?.origin !== "ai-auto" || list(saved.appearanceForms).length !== 1) continue;
    const form = rec(list(saved.appearanceForms)[0]);
    if (!form.formId || form.formId !== owner.forms[0]?.formId) continue;
    const label = str(saved.characterName).slice(0, 112);
    const aliases = names(rec(rec(saved.identityMetadata).aliasSources).activationKeys);
    if (!label || otherBody.test([label, ...aliases, str(form.label)].join(" "))) continue;
    const fingerprint = stamp(model, owner.identityKey, label, form);
    const groups = rec(form.basePromptGroups);
    const previousTag = copiedNameTag(label, groups[field]);
    const cached = savedMatches.get(fingerprint);
    if (cached && cached.expires > Date.now()) {
      verified.set(key, { ...cached.result, key, identityKey: owner.identityKey, formId: str(form.formId),
        ...(previousTag && { previousTag }) });
      continue;
    }
    if (field in groups && !previousTag) continue;
    targets.push({ key, identityKey: owner.identityKey, formId: str(form.formId), fingerprint,
      ...(previousTag && { previousTag }),
      subject: { id, label, aliases, sex: str(saved.gender).slice(0, 20), guess: previousTag } });
  }
  return targets;
}

/** Reuse only the text sent to this analysis. Keep the private cast, IDs,
 * metadata, library descriptions, and optional previous turn out of lookup. */
function evidence(scene: unknown): string {
  const text = Array.isArray(scene) ? scene.map(str).join("\n") : str(scene);
  return text.length > 24000 ? text.slice(0, 12000) + "\n[…]\n" + text.slice(-12000) : text;
}

function withVerifiedTags(reply: Reply, tags: ReadonlyMap<string, VerifiedIdentity>) {
  const body = rec(reply.parsed);
  if (!Array.isArray(body.generated_actor_proposals)) return reply;
  let changed = false;
  const proposals = body.generated_actor_proposals.map((value) => {
    const p = rec(value), key = str(p.candidateKey), profile = rec(p.profile);
    if (!/^free_\d+$/u.test(key) || !Object.keys(profile).length) return value;
    const groups = { ...rec(profile.basePromptGroups) };
    const match = tags.get(key);
    if (match && !match.identityKey) groups[field] = [match.tag];
    else if (field in groups) delete groups[field];
    else return value;
    changed = true;
    return { ...p, profile: { ...profile, basePromptGroups: groups } };
  });
  if (!changed) return reply;
  const parsed = { ...body, generated_actor_proposals: proposals };
  return { ...reply, parsed, raw: JSON.stringify(parsed) };
}

export interface IdentityDirector {
  verified: ReadonlyMap<string, VerifiedIdentity>;
  review(reply: Reply, scene: unknown, session?: unknown): Promise<Reply>;
  prepared?(actors: readonly { candidateKey: string; identityKey: string; forms?: unknown }[]): void;
}

/** Resolve by AM's immutable candidate, source and selected form, never by a
 * display name, array position across frames or the nearest matching tag. */
export function identityFor(item: Composition, index: number, director?: IdentityDirector): VerifiedIdentity | undefined {
  if (!director?.verified.size || item.promptPlan.removeTags?.length || item.promptPlan.identitySuppressedActorSlots?.length) return;
  const prompt = item.promptPlan.characters[index], actor = item.actors[index];
  if (!prompt?.actorId || !actor || actor.identitySuppressed || actor.actorId !== prompt.actorId) return;
  const graph = rec(rec(item.decision.v5_interaction_led).normalizedGraph);
  const rows = list(graph.actors).map(rec).filter((v) => v.actorId === actor.actorId);
  if (rows.length !== 1 || graph.presentationMode !== "single-frame") return;
  const binding = rows[0]!;
  const match = director.verified.get(str(binding.candidateKey));
  const source = rec(prompt).identityKey;
  if (!match || actor.kind !== "character" || (source && source !== actor.identityKey)) return;
  if (!actor.identityKey) {
    // AM has no persistent identity key until it allocates a new automatic
    // profile. Require both the free candidate and that actor's exact emitted
    // tag. A name match alone must never attach another person's signature.
    if (match.identityKey || !/^free_[1-9]\d*$/u.test(match.key)) return;
    const ledger = rec(rec(item.decision.v5_interaction_led).executedPromptPlan).ledger;
    const applied = list(ledger).map(rec).filter((r) => r.status === "applied" &&
      rec(r.destination).actorId === actor.actorId && r.semanticId === "base.identity.character_tag");
    if (applied.length !== 1 || applied[0]?.value !== match.tag) return;
  }
  if (match.identityKey) {
    if (match.identityKey !== actor.identityKey || match.formId !== actor.selectedFormId || match.formId !== binding.formId) return;
  } else if (actor.selectedFormId !== "form_default" || binding.formId !== "form_default") return;
  return match;
}

export function createIdentityDirector(
  services: Pick<BackendServices, "llm" | "imageBytes" | "log">,
  req: Pick<GenerateMessageRequest, "config" | "assertTarget">, context: unknown, model: string, signal: AbortSignal,
  streamCache?: PlanningCache<IdentityResult>,
): IdentityDirector | undefined {
  if (!req.config.novelai.artDirection || req.config.novelai.artDirectionIdentity !== true || !supportsTagLookup(model)) return;
  const verified = new Map<string, VerifiedIdentity>();
  const fresh = new Map<string, { label: string; result: IdentityResult }>();
  const savedMatches = memory.get(services.imageBytes) ?? new Map<string, Entry>();
  memory.set(services.imageBytes, savedMatches);
  const remember = (key: string, result: IdentityResult) => {
    if (savedMatches.size >= 128) savedMatches.delete(savedMatches.keys().next().value!);
    savedMatches.set(key, { result, expires: Date.now() + 60 * 60_000 });
  };
  return {
    verified,
    prepared(actors) {
      for (const actor of actors) {
        const match = fresh.get(actor.candidateKey);
        const forms = list(rec(actor.forms).forms);
        if (!match || !actor.identityKey || forms.length !== 1) continue;
        const form = rec(forms[0]);
        if (names(rec(form.basePromptGroups)[field])[0] !== match.result.tag) continue;
        remember(stamp(model, actor.identityKey, match.label, form), match.result);
      }
    },
    async review(reply, scene, session) {
      const body = rec(reply.parsed);
      if (!Array.isArray(body.illustrations) || list(body.form_proposals ?? body.formProposals).length) return reply;
      verified.clear();
      fresh.clear();
      const stop = session instanceof AbortSignal ? AbortSignal.any([signal, session]) : signal;
      const check = async () => {
        stop.throwIfAborted();
        await req.assertTarget();
        stop.throwIfAborted();
      };
      await check();
      let unavailable = false;
      const pending = new Map<string, IdentityResult>();
      try {
        const targets = gather(context, body, model, savedMatches, verified);
        const reused = verified.size;
        // Prefixes can contain earlier cast members in a different order. Use the
        // candidate, form and proposed identity, not this request's ordinal ID.
        const checked = await planOnce(targets, streamCache, (t) => {
          const { id: _id, ...subject } = t.subject;
          return JSON.stringify([model, t.key, t.fingerprint, subject]);
        }, async (missing) => {
          stop.throwIfAborted();
          const result = await resolveIdentities(missing.map((t) => t.subject), evidence(scene), {
            model,
            copiedNames: new Map(missing.flatMap((t) => t.previousTag ? [[t.subject.id, t.previousTag] as const] : [])),
            ask: async (purpose, instruction, input) => {
              stop.throwIfAborted();
              try {
                const answer = await services.llm.complete({
                  purpose, responseMode: "json", retries: 0,
                  settings: { ...req.config.analysis, timeoutMs: Math.min(req.config.analysis.timeoutMs, 40000) },
                  messages: [{ role: "system", content: instruction }, { role: "user", content: JSON.stringify(input) }],
                }, { signal: stop });
                return answer.parsed;
              } catch {
                stop.throwIfAborted();
                unavailable = true;
                return {};
              }
            },
            async lookup(term) {
              stop.throwIfAborted();
              if (unavailable) return [];
              try {
                return await services.imageBytes.suggestNovelAITags(model, term, stop);
              } catch {
                // Finish in-flight successes, skip remaining lookups on an outage.
                stop.throwIfAborted();
                unavailable = true;
                return [];
              }
            },
          });
          return missing.map((t) => result.get(t.subject.id));
        });
        for (const [index, { subject, fingerprint, ...source }] of targets.entries()) {
          const match = checked[index];
          if (!match) continue;
          verified.set(source.key, { ...source, ...match });
          if (fingerprint) pending.set(fingerprint, match);
          else fresh.set(source.key, { label: subject.label, result: match });
        }
        const count = checked.filter(Boolean).length;
        if (reused || targets.length) services.log.append("info", "pipeline", "Character check · " + count + " verified · " +
          reused + " reused · " + (targets.length - count) + " kept descriptive");
      } catch {
        stop.throwIfAborted();
        unavailable = true;
      }
      await check();
      for (const [key, match] of pending) remember(key, match);
      if (unavailable) services.log.append("warn", "pipeline", "Character check unavailable. Using descriptive profiles for unverified new identities.");
      return withVerifiedTags(reply, verified);
    },
  };
}
