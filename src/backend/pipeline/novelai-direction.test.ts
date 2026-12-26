import { describe, expect, test } from "bun:test";
import comic from "../../engine/__fixtures__/v5/analyzer.request.comic.json";
import { createDefaultConfig } from "../../shared/contract/index.js";
import { ArtDirection, readShot, withArtDirection } from "./novelai-direction.js";
import { restoreNames, sceneMatches, type NamedRoster } from "./novelai-cast.js";
import { composeShot, fragments, inkStyle, reconcileAccessory, selectedInkStyle } from "./novelai-composition.js";
import type { AnalyzerClientLike } from "../services/types.js";

const shot = { focus: ["single flower"], tags: ["from above", "reflection"], caption: "A flower turns in the light between two boots." };
const result = (data: unknown) => ({ raw: JSON.stringify(data), parsed: data });
const user = (data: unknown) => ({ role: "user" as const, content: JSON.stringify(data) });
const header = { role: "system" as const, content: "Original preset." };
const contract = { response_contract: { illustration: { slot_number: "int" } } };
const roster: NamedRoster = {
  actors: [{ lane: "actor_candidate_overlay", actor: { candidateKey: "lib1", name: "Nora" } }],
  outfits: new Set(["lib1"]), slots: { 19: ["lib1", "other"] },
};

describe("NovelAI planner envelope", () => {
  test("only the matching session sees direction and the optional, bounded previous turn", async () => {
    const original = [header, user({ ...contract, scene: "today" })];
    const ctx = { current_user_input: "latest input", previous_assistant_response: "x".repeat(9500), irrelevant: "do not send" };
    const on = new ArtDirection(false, ctx), other = new ArtDirection(true);
    expect(JSON.stringify(on.context)).not.toContain("do not send");
    expect(Object.values(on.context!).join("")).toHaveLength(8000);
    const log: Parameters<AnalyzerClientLike["complete"]>[1][] = [];
    const client = withArtDirection({ async complete(_c, m) {
      log.push(m);
      return result({ illustrations: [{ slot_number: 19, art_direction: shot, actor_roster: [] }] });
    } }, new Map([["a", on], ["b", other]]));
    const send = (sessionId: string, phase = "v5-interaction-led") => client.complete({}, original, { diagnostic: { sessionId, phase } });
    const [a] = await Promise.all([send("a"), send("b"), send("other"), send("a", "revision")]);
    expect(a!.parsed).toEqual({ illustrations: [{ slot_number: 19, actor_roster: [] }] });
    expect(JSON.parse(a!.raw)).toEqual(a!.parsed);
    expect(on.shots.get(19)).toEqual(shot);
    expect(JSON.stringify(log[0])).toContain("latest input");
    expect(JSON.stringify(log[1])).not.toContain("latest input");
    expect(JSON.stringify(log[1])).toContain("monochrome");
    expect(log[2]).toBe(original);
    expect(log[3]).toBe(original);
    expect(JSON.stringify(original)).not.toContain("art_direction");
  });

  test("split planning marks actual slot numbers and keeps prior turns and named matches outside the cached prefix", async () => {
    const run = new ArtDirection(false, { current_user_input: "private continuity from 72p" }, roster);
    const live = { scene: ["one", "two", "end"], slot_context: [{ slot_number: 19, before: 1 }], actor_candidate_overlay: [], outfit_creation_candidates: [] };
    const original = [header, user({ ...contract, ...live })];
    const partition = { cacheSegments: [{ messages: [header, user(contract)] }], liveMessages: [{ role: "user", content: "CURRENT V5 SCENE\n" + JSON.stringify(live) }] };
    const client = withArtDirection({ async complete(_c, m, opts) {
      const actual = opts!.cachePartition as typeof partition;
      const body = JSON.parse(String(m[1]!.content));
      expect(body.scene).toEqual(["one", "⟦19⟧ two", "end"]);
      expect(body.actor_candidate_overlay).toEqual([{ candidateKey: "lib1", name: "Nora" }]);
      expect(body.slot_hints).toEqual({ "19": ["lib1"] });
      expect(body.outfit_creation_candidates).toEqual(["lib1"]);
      expect(JSON.stringify(actual.cacheSegments)).not.toMatch(/Nora|private continuity from 72p/u);
      expect(actual.liveMessages[0]!.content).toContain("⟦19⟧ two");
      expect(actual.liveMessages[0]!.content).toContain("private continuity from 72p");
      expect(JSON.stringify(partition)).not.toContain("Nora");
      return result({ illustrations: [] });
    } }, new Map([["s", run]]));
    await client.complete({}, original, { diagnostic: { sessionId: "s", phase: "v5-split-initial" }, cachePartition: partition });
  });

  test("respects locks, does not leak previous turns to detail, and edits the structured output schema immutably", async () => {
    const run = new ArtDirection(false, { current_user_input: "initial only" });
    const schema = { properties: { illustrations: { items: { properties: { slot_number: {} } } } } };
    const data = { ...contract, assigned_slots: [10], locked_plan: { illustrations: [{ slot_number: 10, scene_intent: "the flower" }] } };
    const client = withArtDirection({ async complete(_c, m, opts) {
      expect(JSON.stringify(m)).not.toContain("initial only");
      expect(JSON.stringify(opts!.structuredOutputSchema)).toContain("art_direction");
      expect(JSON.stringify(schema)).not.toContain("art_direction");
      return result({ illustrations: [10, 11].map((slot_number) => ({ slot_number, art_direction: shot })) });
    } }, new Map([["s", run]]));
    await client.complete({}, [header, user(data)], { diagnostic: { sessionId: "s", phase: "v5-split-detail" }, structuredOutputSchema: schema });
    expect([...run.shots.keys()]).toEqual([10]);
    expect(run.beats.get(10)).toBe("the flower");
    run.collect(result({ illustrations: [{ slot_number: 10, art_direction: shot }, { slot_number: 10, art_direction: shot }] }));
    expect(run.shots.size).toBe(0);
    expect(run.beats.size).toBe(0);
  });

  test.each(["v5-interaction-led", "v5-split-detail"])("directs native comic fields in %s without changing AM's schema", async (phase) => {
    let reviews = 0;
    const run = new ArtDirection(true, undefined, undefined, {
      verified: new Map(), async review(reply) { reviews++; return reply; },
    });
    const client = withArtDirection({ async complete(_c, m, opts) {
      const cached = opts!.cachePartition as typeof comic.cachePartition;
      for (const system of [m[0]!.content, cached.cacheSegments[0]!.messages[0]!.content]) {
        expect(system).toContain("Comic page direction");
        expect(system).toContain("comicPageInstruction");
        expect(system).toContain("monochrome");
        expect(String(system).includes("Before proposing each new identity")).toBe(phase === "v5-interaction-led");
      }
      expect(m[1]!.content).toBe(comic.messages[1]!.content);
      expect(opts!.structuredOutputSchema).toBe(comic.schema);
      expect(JSON.stringify(cached)).not.toContain("art_direction");
      return result({ illustrations: [] });
    } }, new Map([["s", run]]));
    await client.complete({}, [header, { role: "user", content: comic.messages[1]!.content }], {
      diagnostic: { sessionId: "s", phase }, structuredOutputSchema: comic.schema, cachePartition: comic.cachePartition,
    });
    expect(reviews).toBe(phase === "v5-interaction-led" ? 1 : 0);
    expect(comic.cachePartition.cacheSegments[0]!.messages[0]!.content).not.toContain("Comic page direction");
    expect(run.shots.size).toBe(0);
  });

  test("comic discovery keeps the slot markers and verifies before detail", async () => {
    let reviews = 0;
    const run = new ArtDirection(false, undefined, undefined, {
      verified: new Map(), async review(reply) { reviews++; return reply; },
    });
    const body = { analyzer_catalog: { presentation: "comic" }, response_contract: {}, scene: ["wave", "hug"],
      slot_context: [{ before: 1, slot_number: 8 }] };
    const client = withArtDirection({ async complete(_c, m) {
      expect(m[0]!.content).toContain("Plan each comic page");
      expect(m[0]!.content).toContain("Before proposing each new identity");
      expect(m[0]!.content).not.toContain("art_direction");
      expect(JSON.parse(String(m[1]!.content)).scene).toEqual(["wave", "⟦8⟧ hug"]);
      return result({ illustrations: [] });
    } }, new Map([["s", run]]));
    await client.complete({}, [header, user(body)], { diagnostic: { sessionId: "s", phase: "v5-split-initial" } });
    expect(reviews).toBe(1);
  });

  test("does not duplicate an existing library name or make unavailable profiles into candidates", () => {
    const body = { actor_candidates: [{ name: "NORA", candidateKey: "different" }] };
    expect(restoreNames(body, roster)).toBe(0);
    expect(restoreNames({ scene: "Nora" }, roster)).toBe(0);
    const fresh = { actor_candidates: [] };
    expect(restoreNames(fresh, roster)).toBe(1);
    expect(restoreNames(fresh, roster)).toBe(0);
  });

  test("ignores prompt control syntax and empty notes", () => {
    expect(readShot({ ...shot, caption: "Here is a 2::weighted:: directive." })).toBeUndefined();
    expect(readShot({ ...shot, caption: "artist:someone" })).toBeUndefined();
    expect(readShot({ ...shot, focus: ["actor_1", "red flower", "1girl", "nsfw", "red flower", "rating:safe"] })?.focus).toEqual(["red flower"]);
    expect(readShot(null)).toBeUndefined();
  });
});

describe("composition without rewriting saved artist presets", () => {
  test("distinguishes positive ink style from a weighted exclusion, never splits weight groups or series names", () => {
    expect(fragments("one, 1.4::black, white::, name (book, part 1), a\\,b")).toEqual(["one", "1.4::black, white::", "name (book, part 1)", "a\\,b"]);
    expect(inkStyle("colour, -2::grayscale, monochrome::")).toBe(false);
    expect(inkStyle("3::traditional media, monochrome, screentones::")).toBe(true);
  });

  test("new cards inherit the selected medium and saved overrides still win", () => {
    const config = createDefaultConfig();
    config.characterPrompt.defaultArtistId = "global_ink";
    config.characterPrompt.artistPrompts = [
      { id: "global_ink", title: "Ink", prompt: "monochrome, screentones" },
      { id: "color", title: "Color", prompt: "watercolor, -2::monochrome::" },
    ];
    expect(selectedInkStyle(config)).toBe(true);
    expect(selectedInkStyle(config, "removed")).toBe(true);
    expect(selectedInkStyle(config, "color")).toBe(false);
    expect(selectedInkStyle(config, "none")).toBe(false);
  });

  test("keeps count, protected weights and custom directions and moves artist spans with the prompt", () => {
    const art = "3::monochrome, screentones::, simple background, depth of field, 1.2::simple background::";
    const uc = "halftone, text, 0.5::negative space::, negative space";
    const original = "1boy, " + art + ", indoors\nCamera. User wants a red door.";
    const segments = { artistPositive: { start: 6, end: 6 + art.length }, artistNegative: { start: 0, end: uc.length } };
    const result = composeShot(original, uc, segments, {
      global: { instructions: ["Camera.", "User wants a red door."] }, ledger: [{ semanticId: "camera.instruction", value: "Camera." }],
    }, shot);
    expect(result.positive).toStartWith("1boy, 3::monochrome, screentones::, 1.2::simple background::, indoors");
    expect(result.positive).toContain("pen and ink");
    expect(result.positive).not.toContain("Camera.");
    expect(result.positive).toEndWith("User wants a red door.");
    expect(result.negative).toBe("text, 0.5::negative space::");
    const s = result.segments.artistPositive!;
    expect(result.positive.slice(s.start, s.end)).toBe("3::monochrome, screentones::, 1.2::simple background::");
    expect(segments.artistPositive.end).toBe(6 + art.length);
  });

  test("keeps visible outfit spans exact and distinguishes a worn helmet from a held one", () => {
    const wearer = "male, short hair, brown eyes, broad shoulders, ";
    const outfit = "green bicycle helmet, black chin strap, wraparound goggles, brown armor";
    const range = { start: wearer.length, end: wearer.length + outfit.length };
    const held = reconcileAccessory(wearer + outfit + ", looking left\nHe grips the helmet against his side.", range)!;
    expect(held.prompt).toContain("holding green bicycle helmet");
    expect(held.prompt.slice(held.segment!.start, held.segment!.end)).toBe("wraparound goggles, brown armor");
    expect(reconcileAccessory(wearer + outfit + ", holding another person's helmet", range)).toBeUndefined();
    expect(reconcileAccessory(wearer + outfit + ", target#holding helmet", range)).toBeUndefined();
    const closed = "steel helm, closed ridged visor, blue cloak";
    const slot = { start: wearer.length, end: wearer.length + closed.length };
    const hidden = reconcileAccessory(wearer + closed + ", standing", slot)!;
    expect(hidden.prompt).toBe("male, broad shoulders, steel helm, closed ridged visor, blue cloak, standing");
    expect(hidden.prompt.slice(hidden.segment!.start, hidden.segment!.end)).toBe(closed);
    expect(reconcileAccessory(wearer + closed + ", raised visor", slot)).toBeUndefined();
  });
});

describe("conservative V5 reply recovery", () => {
  test("only strips an echoed implicit default on the exact generated binding", () => {
    const run = new ArtDirection(false);
    const entry = { actorId: "actor_1", candidateKey: "free_1" };
    const explicit = { ...entry, outfit: { id: "raincoat" } };
    const body = { ...contract, locked_plan: {
      generated_actor_proposals: [{ candidateKey: "free_1", profile: { defaultOutfit: { name: "raincoat" } } }],
      illustrations: [{ slot_number: 2, actor_roster: [entry] }, { slot_number: 3, actor_roster: [explicit] }],
    } };
    const illustrations = [2, 3].map((slot_number) => ({ slot_number, actor_roster: [explicit], actor_detail: [explicit] }));
    const output = run.collect(result({ illustrations }), [user(body)]);
    expect(output.parsed).toEqual({ illustrations: [
      { slot_number: 2, actor_roster: [entry], actor_detail: [entry] }, illustrations[1],
    ] });
    expect(illustrations[0]!.actor_roster[0]).toEqual(explicit);
  });
  test("only repairs a duplicated opener when every placement resolves uniquely", () => {
    const run = new ArtDirection(false);
    const actors = [{ actorId: "actor_1" }, { actorId: "actor_2" }];
    const frame = { slot_number: 1, actor_roster: actors, frame_placement: { items: actors },
      actor_detail: [{ placementIndex: 0 }, { placementIndex: 1 }], art_direction: shot };
    const raw = JSON.stringify({ illustrations: [frame] }).replace(',{"placementIndex":1}', ',{"actor_detail":[{"placementIndex":1}');
    const output = run.collect({ raw, parsed: {} });
    expect(JSON.parse(output.raw).illustrations[0].actor_detail[1]).toEqual({ actorId: "actor_2", placementIndex: 1 });
    expect(run.shots.get(1)).toEqual(shot);
    const unsafe = { raw: raw.replace('"placementIndex":1', '"placementIndex":0'), parsed: {} };
    expect(run.collect(unsafe)).toBe(unsafe);
  });
});

describe("named library availability", () => {
  const actor = (characterName: string, activation: object = {}) => ({
    key: characterName, characterName, identityMetadata: { canonicalName: characterName, loreActivation: activation },
  });
  test("restores a shortened title, but skips ambiguous, possessive and prepositional titles", () => {
    const host = actor("The tournament host");
    const nearby = [actor("The host's white gloves"), actor("The child of the sea")];
    expect([...sceneMatches("The host lifts a candle. The sea is calm.", [host, ...nearby]).named]).toEqual(["The tournament host"]);
    expect(sceneMatches("The host waves.", [host, actor("The evening host")]).named.size).toBe(0);
    expect(sceneMatches("The host waves.", [host, actor("The host")]).named.size).toBe(1);
    expect(sceneMatches("The host waves.", [host, actor("The host")]).named.has(host.key)).toBe(false);
  });
  test("respects word boundaries, normalized names, selective and regex activation", () => {
    const cast = [actor("King"), actor("Grant", { selective: true }), actor("Elias", { useRegex: true }), actor("小林")];
    expect([...sceneMatches("Walking with Grant, Elias and 小林さん.", cast).named]).toEqual(["小林"]);
    expect([...sceneMatches("ＫＩＮＧ spoke.", cast).named]).toEqual(["King"]);
  });
});
