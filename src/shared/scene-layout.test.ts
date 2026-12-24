import { describe, expect, test } from "bun:test";
import { normalizeConfig } from "./contract/config.js";
import { layoutCanvas, layoutGroup, layoutPayload, layoutSvg, readLayout, readLayoutEdit, reframeLayout } from "./scene-layout.js";

const maker = {
  version: 1, beat: "everyday", width: 1024, height: 576, strength: 1, vp: [50, 200], camera: "Across the counter",
  regions: [
    { label: "person", head: [120, 150, 30, 35], shapes: [
      "M55 177 L205 177 L190 416 L68 420 Z", ["s", 24, "M170 185 L216 280 L328 230"],
    ] },
    { label: "cup", head: null, shapes: ["M342 200 H400 V260 H342 Z", ["s", 5, "M342 207 C320 210 320 238 342 246"]] },
  ], contacts: [[0, 1, 328, 230, "finger through the handle"]],
};

describe("scene layout", () => {
  test("reframing a hand moves its cup and contact together, leaving the other actor and horizon in place", () => {
    const original = readLayout({ ...maker, regions: [...maker.regions,
      { label: "witness", head: [570, 85, 16, 18], shapes: [] }] })!;
    expect(layoutGroup(original, 1)).toEqual([1, 0]);
    const next = reframeLayout(original, 1, 26, 12)!;
    expect(next.contacts[0]!.slice(2,4)).toEqual([354,242]);
    expect(next.regions[0]!.head).toEqual([146,162,30,35]);
    expect(next.regions[2]).toEqual(original.regions[2]);
    expect(next.vp).toEqual(original.vp);
    expect(readLayoutEdit(original, next)).toEqual(next);
    expect(readLayoutEdit(original, { ...next, contacts: [] })).toBeUndefined();
    expect(readLayoutEdit(original, { ...next, width: 900 })).toBeUndefined();
    expect(readLayoutEdit(original, { ...next, strength: 12 })).toBeUndefined();
    expect(reframeLayout(original, 5, 2, 5)).toBeUndefined();
    expect(reframeLayout(original, null, -400, 0)).toBeUndefined();
    expect(original.regions[0]!.head).toEqual([120,150,30,35]);
    const wide = reframeLayout(original, null, 0, 0, 0.8)!;
    expect(wide.vp).toEqual([142.4,217.6]);
    expect(wide.regions[0]!.head).toEqual([198.4,177.6,24,28]);
    expect(wide.regions[0]!.shapes[1]![1]).toBe(19.2);
    expect(wide.contacts[0]!.slice(2,4)).toEqual([364.8,241.6]);
  });

  test("a clash chains both swords to both fighters and keeps an unrelated spectator apart", () => {
    const scene = readLayout({ ...maker, regions: Array.from({length:5}, (_, i) =>
      ({label: "subject "+i, shapes: [["e",200,210,30,50]]})),
      contacts: [[1,2,200,210,"clash"],[2,3,220,210,"grip"],[0,1,180,210,"grip"]] })!;
    expect(layoutGroup(scene, 0)).toEqual([0,1,2,3]);
    const edit = reframeLayout(scene, 0, 100, 0)!;
    expect(edit.contacts.map(c => c[2])).toEqual([300,320,280]);
    expect(edit.regions[4]).toEqual(scene.regions[4]);
    edit.contacts[0]![1] = 3;
    expect(readLayoutEdit(scene,edit)).toBeUndefined();
  });

  test("converts a bounded absolute path and a cubic handle to shared SVG and numeric geometry", () => {
    const scene = readLayout(maker)!;
    expect(scene.contacts).toHaveLength(1);
    expect(scene.regions[1]!.shapes[0]).toEqual(["p",342,200,400,200,400,260,342,260]);
    const curved = scene.regions[1]!.shapes[1]!;
    expect(curved.slice(-2)).toEqual([342,246]);
    expect(readLayout(scene)).toEqual(scene);
    const svg = layoutSvg(scene);
    expect(svg).toContain('viewBox="0 0 1024 576"');
    expect(svg).toContain('stroke-width="24"');
    expect(svg).toContain('<ellipse cx="120"');
    expect(svg).not.toContain("person");
    const data = JSON.parse(layoutPayload(scene));
    expect(data.regions[0].at(-1)).toEqual(["e",120,150,30,35]);
    expect(data.camera).toBeUndefined();
    expect(data.contacts).toBeUndefined();
    expect(data.regions[1][1]).toEqual(curved);
  });

  test("shares overlapping shapes and moves only a slightly displaced marker", () => {
    const withGrip = (x: number, y: number) => readLayout({ ...maker, contacts: [[0, 1, x, y, "grip"]] });
    const nearby = withGrip(320, 230)!;
    expect(nearby.contacts[0]![2]).toBeGreaterThan(320);
    expect(nearby.regions).toEqual(readLayout(maker)!.regions);
    expect(withGrip(210, 200)).toBeUndefined();
    expect(withGrip(999, 400)).toBeUndefined();
    expect(readLayout({ ...maker, contacts: [[0, 0, 328, 230, "self"]] })).toBeUndefined();
    expect(readLayout({ ...maker, contacts: [[0, 2, 328, 230, "missing"]] })).toBeUndefined();
  });

  test("accepts old polygons and round strokes, square, portrait and wide viewboxes", () => {
    expect(layoutCanvas(2048, 1152)).toEqual({ width: 1024, height: 576 });
    expect(layoutCanvas(768, 1024)).toEqual({ width: 768, height: 1024 });
    expect(layoutCanvas(512, 512)).toEqual({ width: 1024, height: 1024 });
    const scene = readLayout({ ...maker, regions: [{ label: "parcel", head: null, shapes: [
      ["p", 0,0, 50,0, 0,50], ["s",4,0,0,50,50], ["s",4,"M10 10 L10 30 L50 30 Z"],
    ] }], contacts: [] })!;
    expect(scene.regions[0]!.shapes.at(-1)!.slice(-2)).toEqual([10,10]);
  });

  test("converts elliptical brush arcs to bounded points and rejects invalid flags", () => {
    const arc = (path: string) => readLayout({ ...maker, contacts: [],
      regions: [{ label: "paint", shapes: [["s", 12, path]] }] })?.regions[0]!.shapes[0];
    const circle = arc("M512 160 A130 130 0 1 1 500 162");
    expect(circle?.length).toBe(52);
    expect(circle?.slice(-2)).toEqual([500,162]);
    const short = arc("M10 100 A40 30 0 0 1 90 100");
    expect(short?.slice(14,16)).toEqual([50,70]);
    expect(arc("M10 100 A40 30 0 0 0 90 100")?.slice(14,16)).toEqual([50,130]);
    expect(arc("M10 100 A40 30 0 0 2 90 100")).toBeUndefined();
    expect(arc("M10 100 A40 30 0 0 1 90")).toBeUndefined();
  });

  test("rejects markup, excessive drawing commands, nonfinite points and off-frame plans", () => {
    for (const item of ["<svg onload='alert(1)'/>", "M0 0 L90 5 L80 3 Z<script>", "M0 0 M10 20 L1 1Z",
      "M0 0 L10 10 L20 20 Z style=url(x)", "m0 0 l1 2 l3 6z", "M0 0 L0 1 L0 2 L0 NaNZ",
      "M0 0 " + "L2 2 ".repeat(45) + "Z", "M0 0 L70 5 L80 3", ["e",57,24,0,42],
      ["p",1,2,3,4,5], ["s",50000,0,0,100,100], ["e",99,56,3,Infinity], ["e",-50,10,3,3]]) {
      expect(readLayout({ ...maker, regions: [{ label: "x", shapes: [item] }], contacts: [] })).toBeUndefined();
    }
    for (const flaw of [{ width: 99999 }, { height: -30 }, { strength: "0.9" }, { regions: [] },
      { regions: new Array(7).fill(maker.regions[0]) }, { vp: ["10",40] }, {version: 0}, {beat: "unknown"}]) {
      expect(readLayout({ ...maker, ...flaw })).toBeUndefined();
    }
  });

  test("validates stored per-beat choices and restores defaults independently", () => {
    const config = normalizeConfig({ jevConnection: { layoutByBeat: {
      everyday: "off", impact: "firm", after: "off", tension: "also", action: "auto",
    } } });
    expect(config.jevConnection.layoutByBeat).toEqual({ everyday: "off", impact: "firm" });
    expect(normalizeConfig(JSON.parse(JSON.stringify(config))).jevConnection).toEqual(config.jevConnection);
  });
});

