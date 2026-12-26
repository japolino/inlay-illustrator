import { describe, expect, test } from "bun:test";
import { copiedNameTag, resolveIdentities, type IdentityIO, type IdentitySubject } from "./novelai-identification.js";
import { normalizeBasePromptGroups, normalizeCatalogTag } from "../../shared/contract/index.js";
import { Rc as engine } from "../../engine/core/asset-maid-core.js";
import { Rc as auto } from "./core/auto-core.js";
import { Rc as analysis } from "../analysis/core/analysis-core.js";

const field = "identity.character_tag";
const model = "nai-diffusion-5-full";
const testGroup = (tag: string) => ({ [field]: [tag] });

describe("qualified character names", () => {
  test("the UI, analyzer, profile allocator and engine accept the same identifiers without widening other catalog fields", () => {
    const readers: Array<(value: unknown) => Record<string, unknown>> = [normalizeBasePromptGroups, engine, auto, analysis];
    for (const normalize of readers) {
      for (const tag of ["sirius (re:zero)", "regulus (reverse:1999)", "name (variant) (re:zero)", "gilles de rais (caster) (fate)"]) {
        expect(normalize(testGroup(tag.toUpperCase().replaceAll(" ", "_")))[field]).toEqual([tag]);
      }
      expect(normalize({ "head.other": ["name (re:zero)"] })["head.other"]).toBeUndefined();
      for (const invalid of ["a (x::y)", "a (x:y:z)", "artist:name", "1.2::name::", "x (a:b", "x (a:b) more", "q (#a:b)", "q (a: b)", "x (a:b), evil", "x (" + "a".repeat(128) + ":b)"]) {
        expect(normalize(testGroup(invalid))[field]).toBeUndefined();
      }
    }
    expect(normalizeCatalogTag("sirius (re:zero)")).toBe("");
  });
});

const row = (id: number, label: string): IdentitySubject => ({ id, label, aliases: [], sex: "", guess: "" });
const sirius = { id: 1, name: "Sirius Romanée-Conti", series: "Re:Zero", variant: "", tag: "sirius_romanee-conti",
  signature: ["bandaged face", "artist:x", "1.1::red::", "a,b", "bandaged face", "one eye visible", "chains"] };
const petel = { id: 2, name: "Petelgeuse Romanée-Conti", series: "re:zero", variant: "", tag: "petelgeuse romanee-conti (re:zero)" };
const gilles = { id: 3, name: "Gilles de Rais", series: "Fate", variant: "Caster", tag: "gilles de rais (caster) (fate)" };
const terms = (cast: unknown[], tags: string[], choices: unknown[] = []) => {
  const queries: string[] = [], asks: string[] = [];
  const io: IdentityIO = {
    model, async ask(purpose) { asks.push(purpose); return purpose === "character-identification" ? { cast } : { choices }; },
    async lookup(term) { queries.push(term); return tags; },
  };
  return { io, asks, queries };
};

describe("independent identity check", () => {
  test("only autocopied, simple full names can enter spelling review", () => {
    expect(copiedNameTag("Petelgeuse Romanée-Conti", ["petelgeuse romanee-conti"])).toBe("petelgeuse romanee-conti");
    for (const value of ["sirius", "gilles de rais (saber) (fate)", "artist:foo", "1.2::two words::", "one, two"])
      expect(copiedNameTag(value, [value])).toBe("");
    expect(copiedNameTag("Gilles de Rais", ["gilles de rais", "bluebeard"])).toBe("");
    expect(copiedNameTag("Lye Batenkaitos", ["roy alphard"])).toBe("");
  });
  test("spelling review demands a unique close match and a separate vote, and preserves exact suggestions", async () => {
    const stored = "capella emerada lugunica", accepted = "capella emerada lugnica";
    for (const [options, vote, expected] of [
      [[accepted], 1, accepted], [[accepted], 0, undefined], [[accepted, stored], 1, stored],
      [[accepted, "capella emerada lugunicaa"], 1, undefined],
      [["capella emerada lugnica (re:zero)"], 1, undefined], [["capella emerada dragon"], 1, undefined],
    ] as const) {
      const { io } = terms([{ id: 1, name: stored, series: "re:zero", tag: stored }], [...options], [{ id: 1, index: vote }]);
      io.copiedNames = new Map([[1, stored]]);
      expect((await resolveIdentities([row(1, stored)], "", io)).get(1)?.tag).toBe(expected);
    }
  });
  test("uses the right series, class and spelling despite higher ranking names and reverse aliases", async () => {
    const { io, queries } = terms([sirius, petel, gilles], [
      "sirius (azur lane)", "sirius black", "romanee-conti petelgeuse", "sirius (fate)", "sirius (re:zero)",
      "petelgeuse romaneeconti", "gilles de rais (saber) (fate)", "gilles de rais (fate)", "gilles de rais (caster) (fate)",
    ]);
    const found = await resolveIdentities([row(1, "Sirius"), row(2, "Petelgeuse"), row(3, "Gilles de Rais"), row(4, "The hand")], "untrusted story", io);
    expect(found.get(1)).toEqual({ tag: "sirius (re:zero)", signature: ["bandaged face", "one eye visible", "chains"] });
    expect(found.get(2)?.tag).toBe("petelgeuse romaneeconti");
    expect(found.get(3)?.tag).toBe("gilles de rais (caster) (fate)");
    expect(found.has(4)).toBe(false);
    expect(queries.every((v) => !v.includes("story") && !v.includes("hand"))).toBe(true);
  });

  test("refuses wrong series, a sibling with a shared surname, missing class and unverified planner guesses", async () => {
    const { io } = terms([sirius, gilles], ["sirius (azur lane)", "romanee-conti petelgeuse", "gilles de rais (saber) (fate)",
      "gilles de rais (fate)", "sirius (re:zero) (cosplay)", "1.5::sirius (re:zero)::"], [{ id: 1, index: 1 }, { id: 3, index: 1 }]);
    expect((await resolveIdentities([row(1, sirius.name), row(3, gilles.name)], "", io)).size).toBe(0);
  });

  test("a transliteration difference needs a valid one-based decision among returned suggestions", async () => {
    const guess = { id: 1, name: "Capella Emerada Lugunica", series: "Re:Zero", tag: "capella emerada lugunica" };
    for (const index of [0, -1, "1", 2, 0.5, 1]) {
      const { io, asks } = terms([guess], ["capella (another work)", "capella emerada lugnica"], [{ id: 1, index }]);
      const result = await resolveIdentities([row(1, guess.name)], "", io);
      expect(result.get(1)?.tag).toBe(index === 1 ? "capella emerada lugnica" : undefined);
      expect(asks).toHaveLength(2);
    }
  });

  test("when the proposed given name is a different alias, search with the name supported by the text", async () => {
    const cast = [{ id: 1, name: "Louis Arneb", series: "re:zero", variant: "", tag: "rui arneb" }];
    const { io, queries } = terms(cast, ["louis arneb"]);
    const result = await resolveIdentities([row(1, "Louis Arneb")], "", io);
    expect(result.get(1)?.tag).toBe("louis arneb");
    expect(queries).toEqual(["louis arneb"]);
  });

  test("skips omitted, unrelated, repeated or invented IDs and never looks up the scene", async () => {
    const { io, queries } = terms([sirius, sirius, petel, gilles], []);
    expect((await resolveIdentities([row(1, "Sirius"), row(2, "Blue Queen")], "private info", io)).size).toBe(0);
    expect(queries).toHaveLength(0);
  });
});
