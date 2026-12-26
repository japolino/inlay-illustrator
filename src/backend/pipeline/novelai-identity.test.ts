import { describe, expect, test } from "bun:test";
import { createFakeServices } from "../testing/fake-services.js";
import { createIdentityDirector, identityFor, type IdentityDirector, type VerifiedIdentity } from "./novelai-identity.js";
import { identifyPrompt, type Composition } from "./novelai-composition.js";
import { consistentSetting } from "./novelai-refine.js";
import { readFormOwners } from "./form-awareness.js";

const field = "identity.character_tag";
const model = "nai-diffusion-5-full";
const tag = "sirius (re:zero)";
const known = { id: 1, name: "Sirius", series: "re:zero", tag, signature: ["bandaged face", "one eye visible", "chains"] };
const proposal = (label = "Sirius") => ({
  candidateKey: "free_1", label, sex: "female",
  profile: { recognitionKeys: [label], formLabel: label, basePromptGroups: { [field]: ["wrong"], "hair.color": ["silver hair"] } },
});
const reply = (props = [proposal()], key = "free_1") => {
  const parsed = { generated_actor_proposals: props, illustrations: [{ actor_roster: [{ actorId: "actor_1", candidateKey: key }] }] };
  return { parsed, raw: JSON.stringify(parsed) };
};
const make = (context: unknown = {}, assertTarget = async () => {}) => {
  const fx = createFakeServices({ config: { novelai: { artDirection: true, artDirectionIdentity: true } } });
  const calls: string[] = [];
  fx.services.imageBytes.suggestNovelAITags = async (_, term) => { calls.push(term); return ["sirius (azur lane)", tag]; };
  const ctrl = new AbortController();
  const req = { config: fx.config.value, assertTarget };
  const director = createIdentityDirector(fx.services, req, context, model, ctrl.signal)!;
  return { fx, req, calls, ctrl, director };
};

describe("identity director boundaries", () => {
  test("the feature is opt-in and scoped to recognized NovelAI V5 models", () => {
    const { fx, req, ctrl } = make();
    const build = (value: string) => createIdentityDirector(fx.services, req, {}, value, ctrl.signal);
    expect(build("nai-diffusion-4-5-full")).toBeUndefined();
    expect(build("nai-diffusion-5-unknown")).toBeUndefined();
    req.config.novelai.artDirection = false;
    expect(build(model)).toBeUndefined();
    req.config.novelai.artDirection = true;
    delete req.config.novelai.artDirectionIdentity;
    expect(build(model)).toBeUndefined();
  });

  test("applies lookup to new proposals without mutating upstream data or revealing the story to autocomplete", async () => {
    const { director, calls, fx } = make();
    fx.llmReplies.push({ cast: [known] });
    const before = reply(), original = structuredClone(before);
    const after = await director.review(before, ["Chapter", "private text"]);
    expect(before).toEqual(original);
    expect(JSON.parse(after.raw)).toEqual(after.parsed);
    expect(JSON.parse(after.raw).generated_actor_proposals[0].profile.basePromptGroups).toEqual({ [field]: [tag], "hair.color": ["silver hair"] });
    expect(director.verified.get("free_1")?.tag).toBe(tag);
    expect(calls).toEqual([tag]);
    expect(fx.llmRequests).toHaveLength(1);
  });

  test("a disguised profile or conflicting tag list cannot be rebound by a direct planner hit", async () => {
    for (const kind of ["cosplay", "look-alike", "original character", "two competing tags"]) {
      const { director, fx, calls } = make();
      const p = proposal();
      if (kind === "two competing tags") p.profile.basePromptGroups[field] = [tag, "sirius (azur lane)"];
      else p.profile.formLabel = kind;
      fx.llmReplies.push({ cast: [known] });
      const result = await director.review(reply([p]), "Sirius waves.");
      expect(JSON.parse(result.raw).generated_actor_proposals[0].profile.basePromptGroups[field]).toBeUndefined();
      expect(fx.llmRequests).toHaveLength(0);
      expect(calls).toHaveLength(0);
    }
  });

  test("a new uninspectable roster member invalidates a class-only hit from an earlier block", async () => {
    const { fx, req, ctrl } = make();
    const cache = new Map();
    const build = () => createIdentityDirector(fx.services, req, {}, model, ctrl.signal, cache)!;
    const p = proposal("Archer EMIYA");
    p.profile.recognitionKeys = ["EMIYA", "Archer"];
    p.profile.basePromptGroups[field] = ["archer (fate)"];
    const first = { cast: [{ id: 1, name: "EMIYA", series: "fate", variant: "archer", tag: "archer (fate)" }] };
    fx.llmReplies.push(first, { choices: [{ id: 1, index: 1, bearer: "EMIYA" }] }, first);
    let calls = 0;
    fx.services.imageBytes.suggestNovelAITags = async () => { calls++; return ["archer (fate)"]; };
    const one = await build().review(reply([p]), "Archer EMIYA moves.");
    expect(JSON.parse(one.raw).generated_actor_proposals[0].profile.basePromptGroups[field]).toEqual(["archer (fate)"]);
    const second = reply([p]);
    second.parsed.illustrations[0]!.actor_roster.push({ actorId: "actor_2", candidateKey: "unresolved" });
    const two = await build().review(second, "Archer EMIYA moves. Another servant appears.");
    expect(JSON.parse(two.raw).generated_actor_proposals[0].profile.basePromptGroups[field]).toBeUndefined();
    expect(calls).toBe(1);
    expect(fx.llmRequests).toHaveLength(3);
  });

  test("the same name does not transfer the prior body to a vessel, a persona, or a new form proposal", async () => {
    const { director, calls, fx } = make();
    const vessel = await director.review(reply([proposal("Sirius — young woman vessel")]), "");
    expect(JSON.parse(vessel.raw).generated_actor_proposals[0].profile.basePromptGroups[field]).toBeUndefined();
    const persona = reply([], "persona");
    expect(await director.review(persona, "")).toBe(persona);
    const restart = reply();
    Object.assign(restart.parsed, { form_proposals: [{ label: "After transformation" }] });
    const checkedRestart = await director.review(restart, "");
    expect(JSON.parse(checkedRestart.raw).form_proposals).toEqual([{ label: "After transformation" }]);
    expect(JSON.parse(checkedRestart.raw).generated_actor_proposals[0].profile.basePromptGroups[field]).toBeUndefined();
    expect(calls).toEqual([]);
    expect(fx.llmRequests).toHaveLength(0);
  });

  test("a saved profile is a read-only binding, with no changes to a manual, custom-tagged, or multi-form actor", async () => {
    const body = { formId: "main", label: "silver hair", gender: "female", outfits: [], basePromptGroups: { "hair.color": ["silver hair"] } };
    for (const variant of ["eligible", "manual", "tagged", "multi"]) {
      const actor = {
        characterName: "Sirius", key: "library-a", lorebookPromptKey: "library-a", source: "lorebook",
        ...(variant !== "manual" && { origin: "ai-auto" }), defaultFormId: "main", gender: "female",
        appearanceForms: variant === "multi" ? [body, { ...body, formId: "second" }]
          : variant === "tagged" ? [{ ...body, basePromptGroups: { ...body.basePromptGroups, [field]: ["custom"] } }] : [body],
      };
      const context = { actorCandidates: [actor] }, before = structuredClone(context);
      const owner = [...readFormOwners(context).values()][0]!;
      expect(owner.identityKey).toBe("library-a");
      const { director, fx, calls } = make(context);
      fx.llmReplies.push({ cast: [known] });
      const input = reply([], owner.candidateKey);
      expect(await director.review(input, "story")).toBe(input);
      expect(context).toEqual(before);
      expect(fx.llmRequests.length).toBe(variant === "eligible" ? 1 : 0);
      expect(calls).toHaveLength(variant === "eligible" ? 1 : 0);
      if (variant === "eligible") expect(director.verified.get(owner.candidateKey)).toMatchObject({ tag, formId: "main", identityKey: "library-a" });
    }
  });

  test("the spelling of a copied full name can be corrected for this render only, including on cache hits", async () => {
    const prior = "capella emerada lugunica", canonical = "capella emerada lugnica";
    const body = { formId: "main", label: "blonde hair", gender: "female", outfits: [], basePromptGroups: { [field]: [prior] } };
    const actor = { characterName: "Capella Emerada Lugunica", key: "c", lorebookPromptKey: "c", source: "lorebook",
      origin: "ai-auto", defaultFormId: "main", gender: "female", appearanceForms: [body] };
    const context = { actorCandidates: [actor] }, original = structuredClone(context);
    const key = [...readFormOwners(context).values()][0]!.candidateKey;
    const { fx, req, ctrl, director } = make(context);
    fx.services.imageBytes.suggestNovelAITags = async (_, q) => q === prior ? [canonical] : [];
    const target = { id: 1, name: actor.characterName, series: "re:zero", tag: prior };
    fx.llmReplies.push({ cast: [target] }, { choices: [{ id: 1, index: 1 }] });
    const plan = reply([], key);
    for (let i = 0; i < 2; i++) {
      const d = i ? createIdentityDirector(fx.services, req, context, model, ctrl.signal)! : director;
      expect(await d.review(plan, "chapter")).toBe(plan);
      expect(d.verified.get(key)).toMatchObject({ previousTag: prior, tag: canonical, identityKey: "c", formId: "main" });
    }
    expect(fx.llmRequests).toHaveLength(2);
    expect(context).toEqual(original);
  });

  test("service failures leave descriptive traits usable and unverified guesses out", async () => {
    for (const failure of ["lookup", "planner"]) {
      const { director, fx } = make();
      fx.llmReplies.push(failure === "planner" ? new Error("offline") : { cast: [known] });
      fx.services.imageBytes.suggestNovelAITags = async () => { throw new Error("timeout"); };
      const result = await director.review(reply(), "");
      expect(JSON.parse(result.raw).generated_actor_proposals[0].profile.basePromptGroups).toEqual({ "hair.color": ["silver hair"] });
      expect(director.verified.size).toBe(0);
    }
  });

  test("only an unchanged auto-generated form on the same service reuses a verified match", async () => {
    const { fx, req, ctrl, director } = make();
    fx.llmReplies.push({ cast: [known] });
    await director.review(reply(), "the story");
    const form = { id: "form_default", label: "bandaged face", gender: "female", basePromptGroups: { [field]: [tag] } };
    director.prepared!([{ candidateKey: "free_1", identityKey: "saved", forms: { forms: [form] } }]);
    const actor = { characterName: "Sirius", key: "saved", lorebookPromptKey: "saved", source: "lorebook", origin: "ai-auto",
      defaultFormId: "form_default", gender: "female", appearanceForms: [{ ...form, formId: form.id, outfits: [] }] };
    for (const [current, service, expectReuse] of [
      [actor, fx.services, true],
      [{ ...actor, characterName: "Different" }, fx.services, false],
      [actor, make().fx.services, false],
      [{ ...actor, appearanceForms: [{ ...actor.appearanceForms[0], basePromptGroups: { [field]: ["manual"] } }] }, fx.services, false],
    ] as const) {
      const ctx = { actorCandidates: [current] };
      const key = [...readFormOwners(ctx).values()][0]!.candidateKey;
      const next = createIdentityDirector(service, req, ctx, model, ctrl.signal)!;
      await next.review(reply([], key), "after the first chapter");
      expect(next.verified.has(key)).toBe(expectReuse);
    }
    expect(fx.llmRequests).toHaveLength(1);
  });

  test("propagates cancellations and rejects a stale target even when the optional service fails", async () => {
    const { director, ctrl, fx } = make();
    fx.llmReplies.push({ cast: [known] });
    fx.services.imageBytes.suggestNovelAITags = async () => { ctrl.abort(); return []; };
    await expect(director.review(reply(), "")).rejects.toMatchObject({ name: "AbortError" });
    let checks = 0;
    const stale = make({}, async () => { if (++checks > 1) throw new Error("stale"); });
    stale.fx.llmReplies.push(new Error("offline"));
    await expect(stale.director.review(reply(), "")).rejects.toThrow("stale");
  });
});

describe("projection", () => {
  const identity: VerifiedIdentity = { key: "free_1", tag, signature: known.signature };
  const director: IdentityDirector = { verified: new Map([[identity.key, identity]]), review: async (reply) => reply };
  const actor = { kind: "character", actorId: "actor_1", identityKey: "id", selectedFormId: "form_default" };
  const graph = { presentationMode: "single-frame", actors: [{ actorId: actor.actorId, candidateKey: identity.key, formId: actor.selectedFormId }] };
  const item = (changes = {}, plan = {}) => ({
    decision: { v5_interaction_led: { normalizedGraph: graph } },
    actors: [{ ...actor, ...changes }], promptPlan: { characters: [actor], ...plan },
  } as unknown as Composition);
  test("rejects suppressed, replaced or mismatched actors and preserves remove-tag policies", () => {
    expect(identityFor(item(), 0, director)).toBe(identity);
    for (const diff of [{ identityKey: "another" }, { actorId: "actor_2" }, { selectedFormId: "other" },
      { identitySuppressed: true }, { kind: "persona" }]) expect(identityFor(item(diff), 0, director)).toBeUndefined();
    expect(identityFor(item({}, { removeTags: [tag] }), 0, director)).toBeUndefined();
  });
  test("only an unambiguous placement can inherit a panel's verified appearance", () => {
    const actorId = actor.actorId, candidateKey = identity.key;
    const bind = () => {
      const placed = { actorId, placementIndex: 1, panelId: "near" };
      const panel = { panelId: "near", visibleActorIds: [actorId], instruction: "A close portrait." };
      const normalizedGraph = { ...graph, presentationMode: "multi-frame", framePlacement: [placed], location: { comicPanels: [panel] } };
      const character = { ...actor, candidateKey, placementIndex: 1 };
      const ledger = [0, 1].map((placementIndex) => ({ placementIndex, destination: { actorId } }));
      const executedPromptPlan = { characters: [{ ...character }], ledger };
      const page = { ...item(), promptPlan: { characters: [character] }, decision: { v5_interaction_led: { normalizedGraph, executedPromptPlan } } };
      return { placed, panel, normalizedGraph, executedPromptPlan, get: () => identityFor(page as unknown as Composition, 0, director) };
    };
    const good = bind();
    expect(good.get()?.panel).toEqual({ instruction: good.panel.instruction, ledger: [good.executedPromptPlan.ledger[1]] });
    const duplicate = bind();
    duplicate.normalizedGraph.framePlacement.push(duplicate.placed);
    expect(duplicate.get()).toBeUndefined();
    const absent = bind();
    absent.panel.visibleActorIds = [];
    expect(absent.get()).toBeUndefined();
    const conflicting = bind();
    conflicting.executedPromptPlan.characters[0]!.candidateKey = "free_2";
    expect(conflicting.get()).toBeUndefined();
    const insert = bind();
    insert.placed.panelId = "bell";
    expect(insert.get()).toBeUndefined();
  });
  test("retains outfit offsets, sex, manual weights, links and prose during a hug from behind", () => {
    const start = "female, silver hair, 1.2::scar::, ", outfit = "white mantle, round glasses";
    const rest = ", source#hug from behind, looking left\nHands clasped around the chair.";
    const before = { start: start.length, end: start.length + outfit.length };
    const ledger = [{ destination: { actorId: "a" }, status: "applied", value: "silver hair", semanticId: "base.hair.color" }];
    const applied = identifyPrompt(start + outfit + rest, before, identity, ledger, "a")!;
    expect(applied.prompt).toStartWith("girl, " + tag + ", bandaged face, one eye visible, chains, 1.2::scar::");
    expect(applied.prompt.slice(applied.segment!.start, applied.segment!.end)).toBe(outfit);
    expect(applied.prompt.endsWith(rest)).toBe(true);
    expect(identifyPrompt(start + outfit + rest, before, identity, [...ledger, { ...ledger[0], semanticId: "base.identity.character_tag", value: "manual" }], "a")).toBeUndefined();
    expect(identifyPrompt(start + outfit + ", back view", before, identity, ledger, "a")!.prompt).not.toContain("bandaged face");
  });
  test("corrects only the old, unweighted base field with matching provenance", () => {
    const previousTag = "capella emerada lugunica", tag = "capella emerada lugnica";
    const match = { ...identity, key: "saved", identityKey: "c", formId: "main", previousTag, tag, signature: [] };
    const head = "female, " + previousTag + ", blonde hair, ", outfit = "white mantle";
    const range = { start: head.length, end: head.length + outfit.length };
    const ledger = [{ destination: { actorId: "a" }, status: "applied", value: previousTag, semanticId: "base.identity.character_tag" }];
    const result = identifyPrompt(head + outfit, range, match, ledger, "a")!;
    expect(result.prompt).toBe("girl, " + tag + ", blonde hair, white mantle");
    expect(result.prompt.slice(result.segment!.start, result.segment!.end)).toBe(outfit);
    expect(identifyPrompt(head + outfit, range, match, ledger, "b")).toBeUndefined();
    expect(identifyPrompt(head + outfit, undefined, match, ledger, "a")).toBeUndefined();
    expect(identifyPrompt(head + outfit, range, match, [], "a")).toBeUndefined();
    expect(identifyPrompt(head + outfit, range, match, [...ledger, ...ledger], "a")).toBeUndefined();
    expect(identifyPrompt(head + outfit + ", " + previousTag, range, match, ledger, "a")).toBeUndefined();
    expect(identifyPrompt("female, 1.2::" + previousTag + "::, " + outfit, range, match, ledger, "a")).toBeUndefined();
  });
  test("a refiner cannot turn an indoor night scene into an outdoor daytime one", () => {
    expect(consistentSetting(["day", "outdoors", "night", "stone floor", "overhead view"], ["indoors", "night", "polished wooden floor"]))
      .toEqual(["night", "overhead view"]);
  });
});

describe("NovelAI checks across accepted generated-profile spellings", () => {
  test("keeps sibling fields when a verified tag replaces an alias in a fresh profile", async () => {
    for (const groupName of ["basePromptGroups", "base_prompt_groups", "appearanceGroups"]) {
      const { director, fx } = make();
      fx.llmReplies.push({ cast: [known] });
      const original = reply();
      const p = original.parsed.generated_actor_proposals[0]!.profile;
      const { basePromptGroups, ...rest } = p;
      const supplied = { ...rest, [groupName]: { identity_character_tag: ["wrong"], "hair.color": ["silver hair"], "eyes.color": ["purple eyes"] } };
      const before = { ...original.parsed, generated_actor_proposals: [{ ...proposal(), profile: supplied }] };
      const snapshot = structuredClone(before);
      const answer = await director.review({ parsed: before, raw: JSON.stringify(before) }, "Sirius from Re:Zero");
      const profile = JSON.parse(answer.raw).generated_actor_proposals[0].profile;
      expect(profile[groupName]).toEqual({ [field]: [tag], "hair.color": ["silver hair"], "eyes.color": ["purple eyes"] });
      if (groupName !== "basePromptGroups") expect(profile.basePromptGroups).toBeUndefined();
      expect(before).toEqual(snapshot);
    }
  });
  test("nested alternate keys and singletons cannot pass through an unverified character tag", async () => {
    for (const key of ["candidate_key", "id"]) {
      const { director, calls } = make();
      const profile = { base_prompt_groups: { identity_character_tag: ["wrong"], "hair.color": ["silver hair"] } };
      const inner = { [key]: "free_1", name: "Sirius", character_profile: profile };
      const body = { result: { data: { freeActors: inner } }, notes: { identity_character_tag: ["untouched"] } };
      const result = await director.review({ parsed: body, raw: JSON.stringify(body) }, "");
      const parsed = JSON.parse(result.raw);
      expect(parsed.result.data.freeActors.character_profile.base_prompt_groups).toEqual({ "hair.color": ["silver hair"] });
      expect(parsed.notes).toEqual(body.notes);
      expect(profile.base_prompt_groups.identity_character_tag).toEqual(["wrong"]);
      expect(calls).toEqual([]);
    }
  });
  test("two spellings of the same free key fail closed before lookup", async () => {
    const { director, calls } = make();
    const body = reply().parsed;
    const alt = { candidate_key: "free_1", characterProfile: { appearanceGroups: { [field]: ["other"] } } };
    const parsed = { ...body, generated_actor_proposals: [proposal(), alt] };
    const result = await director.review({ parsed, raw: JSON.stringify(parsed) }, "");
    const rows = JSON.parse(result.raw).generated_actor_proposals;
    expect(rows[0].profile.basePromptGroups[field]).toBeUndefined();
    expect(rows[1].characterProfile.appearanceGroups[field]).toBeUndefined();
    expect(calls).toEqual([]);
  });
});
