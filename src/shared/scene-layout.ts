/**
 * A closed subset of SVG geometry. Only numeric shapes reach the browser and ComfyUI.
 * Camera notes and contacts stay in Inlay's per-entry record, outside the PNG prompt.
 */
import { BEAT_TYPES, type BeatType } from "./contract/config.js";

export type Point = [number, number];
export type Ellipse = [number, number, number, number];
export type Shape = ["e", ...Ellipse] | ["s", number, ...number[]] | ["p", ...number[]];
export interface Region {
  label: string;
  head: Ellipse | null;
  shapes: Shape[];
}
export type Contact = [number, number, number, number, string];
export interface SceneLayout {
  version: 1;
  width: number;
  height: number;
  beat: BeatType;
  strength: number;
  camera: string;
  vp: Point | null;
  regions: Region[];
  contacts: Contact[];
}
export const REGION_COLORS = ["#ff4040", "#4080ff", "#40ff80", "#ffdf40", "#ff44ee", "#55ffff"] as const;
export const LAYOUT_NODE = "InlaySceneLayout";
export const LAYOUT_FIELD = "layout_json";

export function layoutCanvas(width: number, height: number) {
  const scale = 1024 / Math.max(width, height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

function record(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input);
}
function between(n: unknown, min: number, max: number): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
}
function pair(x: unknown, y: unknown, w: number, h: number, margin = 0): boolean {
  return between(x, -w * margin, w * (1 + margin)) && between(y, -h * margin, h * (1 + margin));
}
function caption(value: unknown, limit: number) {
  return typeof value === "string" && value.length <= limit && !/[<>{}\u0000-\u001f]/.test(value) ? value.trim() : "";
}
function ellipse(input: unknown, w: number, h: number): Ellipse | null {
  if (!Array.isArray(input) || input.length !== 4 || !pair(input[0], input[1], w, h, 0.5)
      || !between(input[2], 0.5, w) || !between(input[3], 0.5, h)) return null;
  return [input[0], input[1], input[2], input[3]];
}

// SVG endpoint arcs occasionally appear in a cup handle, a brush stroke or a weapon swing.
// Subdivide at most one revolution, sharing the same per-path point budget as line and curve segments.
function arcPoints(x: number, y: number, rx: number, ry: number, rotation: number, large: number, sweep: number, endX: number, endY: number) {
  if (rx < 0 || ry < 0 || ![0, 1].includes(large) || ![0, 1].includes(sweep)) return null;
  if (x === endX && y === endY) return [];
  if (!rx || !ry) return [endX, endY];
  const phi = (rotation % 360) * Math.PI / 180;
  const c = Math.cos(phi), s = Math.sin(phi);
  const dx = (x - endX) / 2, dy = (y - endY) / 2;
  const u = c * dx + s * dy, v = c * dy - s * dx;
  const scale = Math.max(1, Math.hypot(u / rx, v / ry));
  rx *= scale;
  ry *= scale;
  const factor = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, 1 / ((u / rx) ** 2 + (v / ry) ** 2) - 1));
  const ox = factor * rx * v / ry, oy = -factor * ry * u / rx;
  const midX = c * ox - s * oy + (x + endX) / 2, midY = s * ox + c * oy + (y + endY) / 2;
  const start = Math.atan2((v - oy) / ry, (u - ox) / rx);
  let delta = Math.atan2((-v - oy) / ry, (-u - ox) / rx) - start;
  if (sweep && delta < 0) delta += 2 * Math.PI;
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  const steps = Math.ceil(Math.abs(delta) * 12 / Math.PI);
  const points: number[] = [];
  for (let i = 1; i < steps; i++) {
    const angle = start + delta * i / steps;
    const a = rx * Math.cos(angle), b = ry * Math.sin(angle);
    points.push(Math.round(10 * (midX + c * a - s * b)) / 10, Math.round(10 * (midY + s * a + c * b)) / 10);
  }
  return [...points, endX, endY];
}

// Only numeric, absolute SVG paths. Flatten the occasional curve the model uses for a handle
// before it reaches a renderer. No XML, relative commands, scripts, transforms or URLs.
function pathCoords(input: string, closed: boolean): number[] | null {
  const hasZ = /[Zz]$/.test(input);
  if (input.length > 1100 || !/^M\s*[-\d]/.test(input) || (closed && !hasZ)) return null;
  const parts = input.replace(/[Zz]$/, "").split(/(?=[MLCQHVA])/);
  const coords: number[] = [];
  for (const [i, part] of parts.entries()) {
    const cmd = part[0]!;
    if (i && cmd === "M") return null;
    const values = part.slice(1).trim().split(/[,\s]+/);
    const size = cmd === "A" ? 7 : cmd === "C" ? 6 : cmd === "Q" ? 4 : cmd === "H" || cmd === "V" ? 1 : 2;
    if (values.length % size || values.some(v => !/^-?\d{1,5}(?:\.\d{1,4})?$/.test(v))) return null;
    const numbers = values.map(Number);
    for (let j = 0; j < numbers.length; j += size) {
      const x = coords.at(-2)!, y = coords.at(-1)!;
      const a = numbers[j]!, b = numbers[j+1]!;
      if (cmd === "A") {
        const points = arcPoints(x, y, a, b, numbers[j+2]!, numbers[j+3]!, numbers[j+4]!, numbers[j+5]!, numbers[j+6]!);
        if (!points) return null;
        coords.push(...points);
      } else if (cmd === "C" || cmd === "Q") {
        const c = numbers[j+2]!, d = numbers[j+3]!;
        for (let k = 1; k <= 6; k++) {
          const t = k / 6, u = 1 - t;
          const point = (p: number, q: number, r: number, end: number) => Math.round(10 * (cmd === "C"
            ? u*u*u*p + 3*u*u*t*q + 3*u*t*t*r + t*t*t*end : u*u*p + 2*u*t*q + t*t*r)) / 10;
          coords.push(point(x, a, c, numbers[j+4]!), point(y, b, d, numbers[j+5]!));
        }
      } else if (cmd === "H") coords.push(a, y);
      else if (cmd === "V") coords.push(x, a);
      else coords.push(a, b);
      if (coords.length > 80) return null;
    }
  }
  if (hasZ && !closed) coords.push(coords[0]!, coords[1]!);
  return coords;
}

function shape(input: unknown, w: number, h: number): Shape | null {
  if (typeof input === "string") {
    const p = pathCoords(input.trim(), true);
    return p && shape(["p", ...p], w, h);
  }
  if (!Array.isArray(input) || input.length > 82) return null;
  if (input[0] === "e") {
    const e = ellipse(input.slice(1), w, h);
    return e && ["e", ...e];
  }
  const stroke = input[0] === "s";
  if (stroke ? !between(input[1], 0.5, Math.max(w, h) / 2) : input[0] !== "p") return null;
  const coords = stroke && input.length === 3 && typeof input[2] === "string"
    ? pathCoords(input[2].trim(), false) : input.slice(stroke ? 2 : 1);
  if (!coords || coords.length < (stroke ? 4 : 6) || coords.length > 80 || coords.length % 2) return null;
  for (let i = 0; i < coords.length; i += 2) {
    if (!pair(coords[i], coords[i + 1], w, h, 0.5)) return null;
  }
  return stroke ? ["s", input[1], ...coords] : ["p", ...coords];
}

export function regionShapes(region: Region): Shape[] {
  return region.head ? [...region.shapes, ["e", ...region.head]] : region.shapes;
}

function bounds(s: Shape): [number, number, number, number] {
  if (s[0] === "e") return [s[1] - s[3], s[2] - s[4], s[1] + s[3], s[2] + s[4]];
  const radius = s[0] === "s" ? s[1] / 2 : 0;
  const v = s.slice(s[0] === "s" ? 2 : 1) as number[];
  const x = v.filter((_, i) => i % 2 === 0), y = v.filter((_, i) => i % 2);
  return [Math.min(...x) - radius, Math.min(...y) - radius, Math.max(...x) + radius, Math.max(...y) + radius];
}

// Test the actual polygon / stroke, including the open side of a bent elbow.
function covers(s: Shape, x: number, y: number, tolerance: number): boolean {
  if (s[0] === "e") return Math.hypot((x - s[1]) / (s[3] + tolerance), (y - s[2]) / (s[4] + tolerance)) <= 1;
  const stroke = s[0] === "s";
  const v = s.slice(stroke ? 2 : 1) as number[];
  let inside = false;
  for (let i = 0, j = v.length - 2; i < v.length; j = i, i += 2) {
    if (stroke && i === 0) continue;
    const ax = v[j]!, ay = v[j + 1]!, bx = v[i]!, by = v[i + 1]!;
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(x - ax - dx * t, y - ay - dy * t) <= tolerance + (stroke ? s[1] / 2 : 0)) return true;
    if (!stroke && (ay > y) !== (by > y) && x < ax + dx * (y - ay) / dy) inside = !inside;
  }
  return inside;
}

/** Flag a whole task projected inside one filled body outline. Check the actual
 * polygon, since an elbow's open corner may still be usable workspace. */
export function workInsideFigure(scene: SceneLayout) {
  if (scene.contacts.length < 2) return false;
  return scene.regions.some((region,i) => {
    if (!region.head || !scene.contacts.some(([a,b]) => a === i || b === i)) return false;
    return region.shapes.some(s => s[0] === "p" && scene.contacts.every(([, , x, y]) => covers(s, x, y, 0)));
  });
}

export function readLayout(input: unknown): SceneLayout | undefined {
  if (!record(input) || input.version !== 1 || !BEAT_TYPES.includes(input.beat as BeatType)
      || !between(input.strength, 0.4, 1.5) || !between(input.width, 64, 1024) || !between(input.height, 64, 1024)
      || !Number.isInteger(input.width) || !Number.isInteger(input.height)
      || !Array.isArray(input.regions) || input.regions.length < 1 || input.regions.length > 6) return;
  const { width, height } = input;
  const vp = input.vp;
  if (vp != null && (!Array.isArray(vp) || vp.length !== 2 || !pair(vp[0], vp[1], width, height, 2))) return;
  const regions: Region[] = [];
  let count = 0;
  for (const r of input.regions) {
    if (!record(r) || !Array.isArray(r.shapes) || r.shapes.length > 24) return;
    const label = caption(r.label, 90);
    if (!label) return;
    const head = ellipse(r.head, width, height);
    if (r.head != null && !head) return;
    const shapes: Shape[] = [];
    for (const item of r.shapes) {
      const parsed = shape(item, width, height);
      if (!parsed || ++count > 84) return;
      shapes.push(parsed);
    }
    const region = { label, head, shapes };
    if (!regionShapes(region).some(s => {
      const [x0, y0, x1, y1] = bounds(s);
      return Math.min(width, x1) - Math.max(0, x0) >= 1 && Math.min(height, y1) - Math.max(0, y0) >= 1;
    })) return;
    regions.push(region);
  }
  const contacts: Contact[] = [];
  const proposed = input.contacts ?? [];
  if (!Array.isArray(proposed) || proposed.length > 8) return;
  for (const c of proposed) {
    if (!Array.isArray(c) || c.length !== 5) return;
    const [a, b, x, y, description] = c;
    const how = caption(description, 110);
    if (!how || !Number.isInteger(a) || !Number.isInteger(b) || !regions[a] || !regions[b]
        || a === b || !pair(x, y, width, height)) return;
    const sides = [regionShapes(regions[a]!), regionShapes(regions[b]!)];
    const meets = (px: number, py: number) => sides.every(shapes => shapes.some(s => covers(s, px, py, 1)));
    let point: Point | undefined = meets(x,y) ? [x,y] : undefined;
    // A model may describe the strap correctly and mark the far side of it. Snap the marker
    // to a real nearby overlap. Never invent a limb, bridge a near miss or move the drawing.
    const limit = Math.min(width, height) * 0.035;
    for (let radius = 2; !point && radius <= limit; radius += 2) {
      for (let i = 0; i < 24; i++) {
        const px = Math.round(x + radius * Math.cos(i * Math.PI / 12));
        const py = Math.round(y + radius * Math.sin(i * Math.PI / 12));
        if (pair(px, py, width, height) && meets(px,py)) { point = [px,py]; break; }
      }
    }
    if (!point) return;
    contacts.push([a, b, point[0], point[1], how]);
  }
  const result: SceneLayout = { version: 1, width, height, beat: input.beat as BeatType, strength: input.strength,
    camera: caption(input.camera, 240), vp: vp ? [vp[0], vp[1]] : null, regions, contacts };
  if (JSON.stringify(result).length <= 24576) return result;
}

/** No prose, filenames, identity keys or model-supplied markup cross this boundary. */
export function layoutPayload(scene: SceneLayout): string {
  const valid = readLayout(scene);
  if (!valid) return "";
  const { width, height, strength, regions } = valid;
  return JSON.stringify({ version: 1, width, height, strength, regions: regions.map(regionShapes) });
}

export function pathData(s: Exclude<Shape, ["e", ...Ellipse]>): string {
  const coordinates = s.slice(s[0] === "s" ? 2 : 1);
  return "M" + coordinates.join(" ") + (s[0] === "p" ? "Z" : "");
}

/** Standalone, editable regional map with the same palette and draw order as the ComfyUI node. */
export function layoutSvg(scene: SceneLayout): string {
  const valid = readLayout(scene);
  if (!valid) throw new Error("Invalid scene layout");
  const { width, height, regions } = valid;
  const groups = regions.map((r, i) => {
    const shapes = regionShapes(r).map(s => {
      if (s[0] === "e") return '<ellipse cx="' + s[1] + '" cy="' + s[2] + '" rx="' + s[3] + '" ry="' + s[4] + '"/>';
      const stroke = s[0] === "s" ? ' fill="none" stroke="' + REGION_COLORS[i] + '" stroke-width="' + s[1] + '"' : "";
      return '<path d="' + pathData(s) + '"' + stroke + '/>';
    });
    return '<g id="region-' + i + '" fill="' + REGION_COLORS[i] + '">' + shapes.join("") + '</g>';
  });
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + " " + height + '" width="' + width +
    '" height="' + height + '" stroke-linecap="round" stroke-linejoin="round"><rect width="100%" height="100%" fill="black"/>' +
    groups.join("") + "</svg>";
}

/** Preserve every marked grip or collision while a region is moved or scaled. */
export function layoutGroup(scene: SceneLayout, selected: number | null): number[] {
  if (selected == null) return scene.regions.map((_, i) => i);
  if (!Number.isInteger(selected) || !scene.regions[selected]) return [];
  const linked = new Set<number>([selected]);
  for (const id of linked) {
    for (const [a, b] of scene.contacts) {
      if (a === id) linked.add(b);
      if (b === id) linked.add(a);
    }
  }
  return [...linked];
}

/** SVG pixels. A whole-frame zoom pivots around the camera, a selection around its bounding box. */
export function reframeLayout(
  scene: SceneLayout, selected: number | null, dx: number, dy: number, scale = 1,
): SceneLayout | undefined {
  const group = layoutGroup(scene, selected);
  if (!group.length || !Number.isFinite(dx) || !Number.isFinite(dy) || !between(scale, 0.1, 4)) return;
  const boxes = group.flatMap(i => regionShapes(scene.regions[i]!)).map(bounds);
  const cx = selected === null ? scene.width / 2 : (Math.min(...boxes.map(b => b[0])) + Math.max(...boxes.map(b => b[2]))) / 2;
  const cy = selected === null ? scene.height / 2 : (Math.min(...boxes.map(b => b[1])) + Math.max(...boxes.map(b => b[3]))) / 2;
  const round = (n: number) => Math.round(n * 100) / 100;
  const x = (n: number) => round((n - cx) * scale + cx + dx);
  const y = (n: number) => round((n - cy) * scale + cy + dy);
  const size = (n: number) => round(n * scale);
  const oval = ([a,b,w,h]: Ellipse): Ellipse => [x(a), y(b), size(w), size(h)];
  const transform = (s: Shape): Shape => {
    if (s[0] === "e") return ["e", ...oval([s[1],s[2],s[3],s[4]])];
    const v = s.slice(s[0] === "p" ? 1 : 2) as number[];
    const points = v.map((n,i) => i % 2 ? y(n) : x(n));
    return s[0] === "p" ? ["p", ...points] : ["s", size(s[1]), ...points];
  };
  return readLayout({
    ...scene,
    vp: scene.vp && selected === null ? [x(scene.vp[0]), y(scene.vp[1])] : scene.vp,
    regions: scene.regions.map((r,i) => group.includes(i)
      ? { ...r, head: r.head && oval(r.head), shapes: r.shapes.map(transform) } : r),
    contacts: scene.contacts.map(c => group.includes(c[0]) ? [c[0], c[1], x(c[2]), y(c[3]), c[4]] : c),
  });
}

/** Zoom edits may change geometry and influence, never cast, contact membership or camera notes. */
export function readLayoutEdit(original: SceneLayout, input: unknown): SceneLayout | undefined {
  const value = readLayout(input);
  if (!value || value.beat !== original.beat || value.camera !== original.camera ||
      value.width !== original.width || value.height !== original.height ||
      value.contacts.length !== original.contacts.length || value.regions.length !== original.regions.length) return;
  for (const [i,r] of original.regions.entries()) {
    const next = value.regions[i]!;
    if (r.label !== next.label || !!r.head !== !!next.head || r.shapes.length !== next.shapes.length ||
        r.shapes.some((s,j) => s[0] !== next.shapes[j]![0] || s.length !== next.shapes[j]!.length)) return;
  }
  for (const [i,prev] of original.contacts.entries()) {
    const c = value.contacts[i]!;
    if (prev[0] !== c[0] || prev[1] !== c[1] || prev[4] !== c[4]) return;
  }
  return value;
}

