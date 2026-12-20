import { expect, test } from "bun:test";
import { serializeFrame } from "./anima-director.js";

const shot = {
  view: "side view", cast: "left @A1, right @A10", environment: "indigo night",
  objects: "one spark", actor: "swords meeting", camera: "Steel overlaps at eye level",
  location: "", pose: "The spark lights both faces",
};
const looks = new Map([["@A1", "black ponytail, red scarf"], ["@A10", "silver helmet, blue cape"]]);

test("preserves each subject's tags even with shared token prefixes", () => {
  expect(serializeFrame(shot, looks, true)).toContain("left black ponytail, red scarf, right silver helmet, blue cape");
  expect(serializeFrame({ ...shot, cast: "close-up of a red scarf" }, looks)).not.toContain("helmet");
});

test("never forwards unbound identities or misplaced cast tokens", () => {
  expect(serializeFrame(shot, new Map())).toBeUndefined();
  expect(serializeFrame({ ...shot, pose: "@A1 steps forward" }, looks)).toBeUndefined();
});

test("impact requires gesture, visible contact and consequence fields only on that beat", () => {
  for (const field of ["actor", "camera", "pose"]) {
    const missing = { ...shot, [field]: " " };
    expect(serializeFrame(missing, looks, true)).toBeUndefined();
    expect(serializeFrame(missing, looks)).toBeDefined();
  }
});
