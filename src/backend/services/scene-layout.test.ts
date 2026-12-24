import { expect, test } from "bun:test";
import { normalizeConfig } from "../../shared/contract/config.js";
import { layoutPayload, type SceneLayout } from "../../shared/scene-layout.js";
import { buildComfyParameters, readComfyConfig, savedWorkflows, sceneLayoutKey } from "./images.js";

const layout: SceneLayout = {
  version: 1, width: 1024, height: 576, strength: 1, beat: "action", camera: "Across the lake.", vp: [410,220],
  regions: [{ label: "knight", head: [715, 230, 32, 48], shapes: [["s", 65, 715, 276, 716, 411]] }],
  contacts: [],
};

const base = {
  workflow_api_json: { "24": { class_type: "InlayMix3", inputs: { image: "", prefix: "ink", named_refs: true } } },
  field_mappings: [
    { nodeId: "24", fieldName: "image", mappedAs: "init_image" },
    { nodeId: "24", fieldName: "prefix", mappedAs: "custom" },
    { nodeId: "24", fieldName: "named_refs", mappedAs: "custom" },
  ],
};
const guided = {
  workflow_api_json: { ...base.workflow_api_json, "84": { class_type: "InlaySceneLayout", inputs: { layout_json: "" } } },
  field_mappings: [...base.field_mappings, { nodeId: "84", fieldName: "layout_json", mappedAs: "custom" }],
};
const metadata = {
  comfyui: base, comfyui_active_workflow_id: "stock", comfyui_workflows: [
    { id: "stock", name: "Original", config: base }, { id: "other", name: "Staged", config: guided },
  ],
};
const profile = { width: 1024, height: 576, comfyui_field_values: {
  node_fields: { "84:layout_json": "stale", "22:weight": 0.72 },
  custom: { "84:layout_json": "stale", "24:prefix": "ink" },
} };
const request = { purpose: "chat" as const, seed: 1, prompt: "ink, knight", negativePrompt: "text", width: 768, height: 1144,
  comfy: { sceneLayout: layout, sourceImage: { data: "U25hcA==", mimeType: "image/png" } } };
const target = { comfyuiWorkflowId: "other" };

test("only explicit mappings opt in, and workflow summaries do not expose graphs", () => {
  expect(sceneLayoutKey(readComfyConfig(metadata))).toBeUndefined();
  expect(sceneLayoutKey(readComfyConfig(metadata, "other"))).toBe("84:layout_json");
  expect(sceneLayoutKey({ ...guided, field_mappings: [] })).toBeUndefined();
  expect(sceneLayoutKey({ ...guided, workflow_api_json: { "84": { class_type: "Other", inputs: { layout_json: "" } } } })).toBeUndefined();
  expect(savedWorkflows(metadata)).toEqual([{ id: "stock", name: "Original", active: true, sceneLayout: false },
    { id: "other", name: "Staged", active: false, sceneLayout: true }]);
  const plain = buildComfyParameters(request, normalizeConfig({}), { comfyuiWorkflowId: "stock" }, metadata, () => 5, { width: 1024, height: 576 });
  expect(plain.sceneLayout).toBeUndefined();
  expect(JSON.stringify(plain.parameters)).not.toContain("layout_json");
});

for (const references of [true, false]) {
  test("layout survives independently of an uploaded SnapRef, reference toggle " + references, () => {
    const config = normalizeConfig({ runtime: { comfyuiCharacterReferenceEnabled: references } });
    const built = buildComfyParameters(request, config, target, metadata, () => 5, profile);
    expect([built.width,built.height]).toEqual([1024,576]);
    expect(built.sceneLayout).toEqual(layout);
    expect(built.scenePrompt).toBe("knight");
    expect(built.parameters.workflow_id).toBe("other");
    const fields = built.parameters.comfyui_field_values as typeof profile.comfyui_field_values;
    expect(fields.custom["84:layout_json"]).toBe(layoutPayload(layout));
    expect(fields.node_fields["84:layout_json"]).toBe(layoutPayload(layout));
    expect(fields.node_fields["22:weight"]).toBe(0.72);
    expect(fields.custom).toMatchObject({ "24:named_refs": false });
    expect(built.parameters.resolvedSourceImages).toEqual(references ? [request.comfy.sourceImage] : undefined);
    expect(built.parameters.denoise).toBeUndefined();
    expect(profile.comfyui_field_values.custom["84:layout_json"]).toBe("stale");
  });
}

test("unsupported aspect ratios and ordinary rerolls reset both possible overrides", () => {
  for (const sceneLayout of [undefined, { ...layout, height: 1024 }]) {
    const built = buildComfyParameters({ ...request, comfy: { sceneLayout } }, normalizeConfig({}), target, metadata, () => 4, profile);
    expect(built.sceneLayout).toBeUndefined();
    expect(built.parameters.comfyui_field_values).toMatchObject({ node_fields: { "84:layout_json": "" }, custom: { "84:layout_json": "" } });
  }
});


test("a one-frame scene removes only the built-in eye insert and keeps manual art overrides", () => {
  const prefix = "ink, (precise eyes, defined pupils, crisp upper lashes, tiny catchlights:1.15), shading";
  const preset = {
    workflow_api_json: { ...guided.workflow_api_json, "24": {
      class_type: "InlayMix3", inputs: { image: "", prefix, avoid: "blurry", named_refs: true },
    } },
    field_mappings: [...guided.field_mappings, { nodeId: "24", fieldName: "avoid", mappedAs: "custom" }],
  };
  const setup = { comfyui: preset };
  const make = (use: boolean, custom = {}) => {
    const result = buildComfyParameters({ ...request, prompt: prefix + ", rain", comfy: use ? { sceneLayout: layout } : {} },
      normalizeConfig({}), { comfyuiWorkflowId: "" }, setup, () => 7, { width: 1024, height: 576, comfyui_field_values: { custom } });
    return (result.parameters.comfyui_field_values as { custom: Record<string, string> }).custom;
  };
  expect(make(true)["24:prefix"]).toBe("ink, shading");
  expect(make(true)["24:avoid"]).toContain("blurry, split screen");
  const rated = (rating: string, guided: boolean) => buildComfyParameters({ ...request,
    prompt: rating + ", " + prefix.replace(/[()]/g, "\\$&") + ", distant knight",
    comfy: guided ? { sceneLayout: layout } : {} },
    normalizeConfig({}), { comfyuiWorkflowId: "" }, setup, () => 7, { width: 1024, height: 576 });
  for (const tag of ["sfw", "nsfw"]) {
    expect(rated(tag, true).scenePrompt).toBe(tag + ", distant knight");
    expect(rated(tag, false).scenePrompt).toBeUndefined();
  }
  expect(make(false)["24:prefix"]).toBeUndefined();
  expect(make(false)["24:avoid"]).toBeUndefined();
  const manual = { "24:prefix": prefix, "24:avoid": "rain" };
  expect(make(true, manual)).toMatchObject(manual);
});

test("layout and complete artist presets preserve exact LoRA weights and remove duplicate style text", () => {
  const text = "<lora:My ink:0.7>, (inks:1.4), light";
  const config = normalizeConfig({ animaArtists: { entries: [{ id: "a", title: "[Full] Ink", text }] } });
  const built = buildComfyParameters({ ...request, prompt: text + ", samurai" }, config, target, metadata, () => 5, profile);
  expect(built.scenePrompt).toBe("samurai");
  expect(built.parameters.comfyui_field_values).toMatchObject({
    custom: { "24:prefix": text, "84:layout_json": layoutPayload(layout) },
  });
});
