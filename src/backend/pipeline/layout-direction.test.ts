import { expect, test } from "bun:test";
import { BEAT_TYPES } from "../../shared/contract/config.js";
import { layoutBrief, layoutCast, layoutGesture, plannedLayout } from "./layout-direction.js";

test("each scene beat has a separate blocking instruction and respects its own strength", () => {
  const briefs = BEAT_TYPES.map(beat => layoutBrief(beat)!);
  expect(new Set(briefs.map(b => b.direction)).size).toBe(BEAT_TYPES.length);
  expect(layoutBrief("reaction")!.strength).toBeLessThan(layoutBrief("impact")!.strength);
  expect(layoutBrief("impact", "off")).toBeUndefined();
  expect(layoutBrief("everyday", "firm")!.strength).toBe(1.25);
  expect(layoutBrief("action", "soft")!.strength).toBe(0.7);
  expect(layoutBrief("impact", "balanced")!.strength).toBe(1);
});

test("conflicting group totals do not add an extra character or change asset anchors", () => {
  expect(layoutCast("2boys, @A1, red scarf, 1boy, @A2, blue cloak")).toBe("2boys, @A1, red scarf, @A2, blue cloak");
  expect(layoutCast("1girl, 1man, 2girls, 1woman, crowd")).toBe("1man, 2girls, crowd");
  expect(layoutCast("1girl, 1boy, 2 swords")).toBe("1girl, 1boy, 2 swords");
});

test("the selected beat, size and strength belong to Inlay even if a director emits other values", () => {
  const raw = { version: 10, beat: "action", width: 1200, height: 300, strength: 99, camera: "wrong",
    regions: [{ label: "near hand", shapes: [["s", 21, "M210 580 L205 400"]] }] };
  const result = plannedLayout(raw, "everyday", 0.7, "At counter height", 576, 1024);
  expect(result).toMatchObject({ version: 1, beat: "everyday", width: 576, height: 1024, strength: 0.7, camera: "At counter height" });
  expect(plannedLayout("<path/>", "everyday", 0.7, "", 576, 1024)).toBeUndefined();
});

test("small action figures keep gestures without asking for a second close-up of the face", () => {
  const frame = (ry: number) => plannedLayout({ regions: [
    { label: "swordsman", head: [200,200,55,ry], shapes: [["s", 40, "M203 210 L300 310"]] },
  ] }, "impact", 1, "Eye level", 1024, 576)!;
  const tags = "crossed swords, gritting teeth, intense stare, gauntlet on the hilt";
  expect(layoutGesture(tags, frame(55))).toBe("crossed swords, gauntlet on the hilt");
  expect(layoutGesture(tags, frame(177))).toBe(tags);
  expect(layoutGesture(tags, { ...frame(55), beat: "reaction" })).toBe(tags);
  expect(layoutGesture("gritting teeth", frame(55))).toBe("gritting teeth");
});


test("rear-view gaze tags do not ask for a second face at the horizon", () => {
  const map = plannedLayout({ regions: [{ label: "knight", head: [160,210,110,135], shapes: [] }] },
    "tension", 0.9, "Across water", 1024, 576)!;
  const tags = "standing still, tense confrontation, staring forward";
  expect(layoutGesture(tags, map, "from behind, over shoulder")).toBe("standing still, tense confrontation");
  expect(layoutGesture(tags, map, "face close-up")).toBe(tags);
});

test("Auto allows detail on thin figures and occluded tools while explicit settings win", () => {
  const legs = { regions: [
    { label: "knight", head: [290,190,42,52], shapes: [
      ["s",32,260,400,230,480,200,560], ["s",32,300,410,350,490,380,570],
    ] },
  ] };
  const macro = { regions: [
    { label: "maker", head: [160,260,140,150], shapes: [["s",48,270,410,610,510]] },
    { label: "watch", shapes: [["e",618,505,26,26]] },
    { label: "tool", shapes: [["s",8,630,450,618,505]] },
  ], contacts: [[0,1,610,510,"grip"],[1,2,618,505,"tip"]] };
  const plan = (map: unknown, auto = true, n = 1.1) => plannedLayout(map, "impact", n, "Side view", 1024, 576, auto)!.strength;
  expect(plan(legs)).toBe(0.57);
  expect(plan(legs, false, 1.25)).toBe(1.25);
  expect(plan(macro)).toBe(0.61);
  expect(plan(macro, false, 0.7)).toBe(0.7);
  expect(plan({ ...macro, contacts: [] })).toBe(1.1);
  expect(plan({ regions: [{ ...legs.regions[0], shapes: legs.regions[0]!.shapes.slice(0,1) }] })).toBe(1.1);
});


test("the overhead safeguard requires the whole task to be inside one body polygon", () => {
  const bad = { vp: null, regions: [
    { label: "cook", head: [512,120,110,95], shapes: [
      "M310 180 L714 180 L780 320 L680 576 L344 576 L244 320 Z",
      ["s",52,320,220,350,360,420,400], ["s",52,704,220,674,360,590,395],
    ] },
    { label: "tool", shapes: ["M440 388 L580 388 L575 418 L460 412 Z"] },
  ], contacts: [[0,1,580,395,"handle"],[0,1,444,393,"work"]] };
  const plan = (input: unknown, camera = "Overhead shot", auto = true) =>
    plannedLayout(input, "everyday", 1, camera, 1024, 576, auto)!.strength;
  expect(plan(bad)).toBe(0.4);
  expect(plan(bad, "From the side")).toBe(1);
  expect(plan(bad, "Overhead shot", false)).toBe(1);
  expect(plan({ ...bad, vp: [0,0] })).toBe(1);
  const good = structuredClone(bad);
  good.regions[0]!.shapes[0] = "M310 180 L714 180 L780 300 L244 300 Z";
  expect(plan(good)).toBe(1);
});
