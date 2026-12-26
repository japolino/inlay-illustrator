import { describe, expect, test } from "bun:test";
import type { BatchItem } from "../../engine/compose/batch.js";
import { directIllustrations, identifyPrompt, previewComposition, span } from "./novelai-composition.js";
import { ArtDirection } from "./novelai-direction.js";
import type { IdentityDirector } from "./novelai-identity.js";

const tag = "gilles de rais (saber) (fate)";
const signature = ["shoulder-length brown hair", "swept-back hair", "pronounced brow ridge", "deep-set eyes"];
const match = { key: "free_1", tag, signature, mature: true };
const director: IdentityDirector = { verified: new Map([[match.key, match]]), review: async (reply) => reply };
const art = "1.2::artist:first, artist:second::";
const mantle = "silver plate armor, blue mantle";
const source = "male, " + tag + ", brown hair, angular jaw, prominent nose, high cheekbones, 1.2::gold trim::, ";
const note = "\nSteps across the threshold with one foot forward and both arms relaxed.";

function make(action = "portrait, looking at viewer", outfit = mantle) {
  const actorId = "actor_1";
  const characters = [{ actorId, prompt: source + outfit + ", source#showing key, " + action + note, uc: "", centerX: 0.35, centerY: 0.66 }];
  const ledger = [
    ["base.identity.character_tag", tag], ["base.hair.color", "brown hair"],
    ["base.head.other", "angular jaw"], ["base.head.other", "prominent nose"], ["base.head.other", "high cheekbones"],
  ].map(([semanticId, value]) => ({ status: "applied", destination: { kind: "actor", actorId }, semanticId, value }));
  const item = {
    decision: { slot_number: 1, v5_interaction_led: {
      normalizedGraph: { presentationMode: "single-frame", actors: [{ actorId, candidateKey: match.key, formId: "form_default" }] },
      executedPromptPlan: { ledger },
    } },
    actors: [{ actorId, kind: "character", selectedFormId: "form_default" }],
    providerRef: { providerId: "novelai" },
    promptPlan: { globalPositive: "1boy, " + art, negativePrompt: "text", characters },
    promptSegments: { outfits: { actor_1: { start: source.length, end: source.length + outfit.length } } },
    createNovelAIConfig: (seed: string) => ({ seed, useCoords: true, characterPrompts: characters }),
    prepareProviderPrompt: () => ({ characterPrompts: characters }),
  } as unknown as BatchItem;
  const run = new ArtDirection(false, undefined, undefined, director);
  return { item, run, ledger };
}

describe("first-pass verified faces without group refinement", () => {
  test("preserves at most two applied marks, prompt boundaries and actual provider output", () => {
    const { item, run } = make();
    const before = structuredClone(item.promptPlan);
    const preview = previewComposition(item, run)!;
    const result = directIllustrations(run, [item], () => {})[0] as BatchItem;
    expect(result.actors).toBe(item.actors);
    expect(item.promptPlan).toEqual(before);
    expect(result.promptPlan).toEqual(preview.promptPlan);
    const prompt = result.promptPlan.characters[0]!.prompt;
    expect(prompt).toContain("angular jaw, prominent nose, 1.2::gold trim::");
    expect(prompt).not.toContain("high cheekbones");
    expect(prompt).toEndWith(mantle + ", source#showing key, portrait, looking at viewer" + note);
    const segment = span(result.promptSegments?.outfits.actor_1, prompt)!;
    expect(prompt.slice(segment.start, segment.end)).toBe(mantle);
    const cfg = result.createNovelAIConfig("123");
    expect(cfg.characterPrompts?.[0]).toMatchObject({ prompt, centerX: 0.35, centerY: 0.66 });
    const output = result.prepareProviderPrompt({ provider: "novelai", novelAIConfig: cfg, comfyUIProfile: {}, outfitReferenceEnabled: false });
    expect(output.characterPrompts[0]!.prompt).toBe(prompt);
    expect(output.globalPositivePrompt).toBe("1boy, " + art);
  });

  test("neither a global portrait nor a vague local pose supplies visibility", () => {
    const { item, run } = make("standing, looking down");
    run.shots.set(1, { focus: ["portrait"], tags: ["face focus"], caption: "His face is clearly visible." });
    expect(previewComposition(item, run)!.promptPlan.characters[0]!.prompt).not.toContain("angular jaw");
  });

  test("existing hidden-view exclusions still suppress signature emphasis", () => {
    for (const action of ["cropped head", "from behind", "face hidden", "head out of frame", "closed visor"]) {
      const { item, run } = make(action);
      expect(previewComposition(item, run)!.promptPlan.characters[0]!.prompt).not.toContain("pronounced brow ridge");
    }
  });

  test("a rear view, covered head or body-part crop vetoes extra marks without undoing the verified signature", () => {
    for (const cue of ["2::facing away::", "hand focus", "masked", "silver helmet", "closed ridged visor"]) {
      const { item, run } = make("portrait, looking at viewer, " + cue);
      const prompt = previewComposition(item, run)!.promptPlan.characters[0]!.prompt;
      expect(prompt).toContain("shoulder-length brown hair");
      expect(prompt).not.toContain("angular jaw");
      expect(prompt).not.toContain("prominent nose");
    }
  });

  test("tower frame five keeps the same verified identities as the earlier views", () => {
    const tail = ", 2::facing away::, foreground, at the arch, standing, looking afar\nStands still at the arch.";
    for (const example of [
      { sex: "male", identity: match, provisional: "blonde hair", field: "base.hair.color", outfit: mantle },
      { sex: "female", identity: { key: "free_2", tag: "sirius (re:zero)", signature: ["bandaged head", "bandaged face", "single exposed eye", "purple eye"] },
        provisional: "yellow eyes", field: "base.eyes.color", outfit: "white head bandages, black robe" },
    ]) {
      const { sex, identity, provisional, field, outfit } = example;
      const base = [sex, identity.tag, provisional, "freckles"].join(", ") + ", ";
      const ledger = [[field, provisional], ["base.head.other", "freckles"], ["base.identity.character_tag", identity.tag]]
        .map(([semanticId, value]) => ({ status: "applied", destination: { actorId: "a" }, semanticId, value }));
      const result = identifyPrompt(base + outfit + tail, { start: base.length, end: base.length + outfit.length },
        identity, ledger, "a", { shared: [], negative: "" })!;
      expect(result.prompt).toContain(identity.signature.join(", "));
      expect(result.prompt).not.toContain(provisional);
      expect(result.prompt).not.toContain("freckles");
      expect(result.prompt).toEndWith(outfit + tail);
    }
  });

  test("respects actor negatives, suppression and removal policies, with no change to stock renders", () => {
    const { item, run } = make();
    item.promptPlan.characters[0]!.uc = "angular jaw";
    expect(previewComposition(item, run)!.promptPlan.characters[0]!.prompt).not.toContain("angular jaw");
    for (const policy of [{ removeTags: ["angular jaw"] }, { identitySuppressedActorSlots: ["primary" as const] }]) {
      const blocked = { ...item, promptPlan: { ...item.promptPlan, ...policy } };
      expect(previewComposition(blocked, run)!.promptPlan.characters[0]!.prompt).toBe(item.promptPlan.characters[0]!.prompt);
    }
    expect(previewComposition(item, new ArtDirection(false))).toBeUndefined();
    const unrelated = new ArtDirection(false, undefined, undefined, { ...director, verified: new Map([["free_2", match]]) });
    expect(previewComposition(item, unrelated)!.promptPlan.characters[0]!.prompt).toBe(item.promptPlan.characters[0]!.prompt);
  });
});
