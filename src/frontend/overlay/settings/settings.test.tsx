import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { SpindleFrontendContext } from "lumiverse-spindle-types";
import { createDefaultChatImageGenerationSettings, createDefaultConfig, createDefaultV5UserDirections } from "../../../shared/contract/config.js";
import { AppController } from "../../state/app-state.js";
import { RpcClient } from "../../rpc/client.js";
import { createFullMockBackend } from "../../dev/mock/index.js";
import type { MockBackend } from "../../dev/mock-backend.js";
import { prunePatch } from "./config-form.js";
import {
  builtInDescription,
  commitPresetDraft,
  controlState,
  directionPatch,
  orderedPresets,
  presetControls,
  removePreset,
  selectPreset,
  selectedPreset,
  setControlEnabled,
  setControlValue,
  sizeCandidates,
  toggleSizeCandidate
} from "./directions.js";
import { saveCustomSize, setAnalysisMode, setCountMode, setCountRange, setFixedCount, setSplitTotal } from "./system-helpers.js";
import { applyCountAction, countLimits } from "../../chat/count-model.js";
import { anyCharxDirty, resetAllPatch, sourceMetadataState } from "./charx.js";
import { detectorsOf, nextDetectors, regexError } from "./charx-regex.js";
import { formatLogList, mergeLogEntries, scopeLabel } from "./logs.js";
import { pickAnalyzerError } from "./analyzer-errors.js";
import { decisionConnectionOptions, llmConnectionOptions, modelOptions } from "./model.js";
import { connectionPatch, resolveImageConnection } from "./image-model.js";

const win = new Window({ url: "http://localhost/" });
const doc = win.document as unknown as Document;
const frameGlobals = globalThis as { requestAnimationFrame?: unknown; cancelAnimationFrame?: unknown; CSS?: unknown };
const savedFrames = { request: frameGlobals.requestAnimationFrame, cancel: frameGlobals.cancelAnimationFrame, css: frameGlobals.CSS };
beforeAll(() => {
  // The shell rail uses CSS.escape; the private happy-dom window does not install globals.
  frameGlobals.CSS ??= { escape: (value: string) => value.replace(/["\\]/g, "\\$&") };
  frameGlobals.requestAnimationFrame = (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0);
  frameGlobals.cancelAnimationFrame = (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle);
});
afterAll(() => {
  frameGlobals.requestAnimationFrame = savedFrames.request;
  frameGlobals.cancelAnimationFrame = savedFrames.cancel;
  frameGlobals.CSS = savedFrames.css;
  win.happyDOM.abort();
});
afterEach(() => {
  doc.body.replaceChildren();
});

describe("V5 direction helpers", () => {
  const scene = createDefaultV5UserDirections().scene;
  test("orders built-ins like Asset Maid and labels them in English", () => {
    const { builtIns, custom } = orderedPresets("analysis", scene.presets);
    expect(builtIns.map((p) => p.id)).toEqual(["scene-default", "scene-comic", "scene-pov", "scene-ensemble"]);
    expect(custom).toEqual([]);
    expect(builtInDescription("analysis", builtIns[0])).toContain("free, varied staging");
  });
  test("selecting a preset mirrors scene id and instruction", () => {
    const next = selectPreset(scene, "scene-comic");
    expect(next.selectedPresetId).toBe("scene-comic");
    expect(next.presetId).toBe("comic");
    expect(selectedPreset(next)?.id).toBe("scene-comic");
  });
  test("comic controls: minimum panels only in developer mode; overrides drop defaults", () => {
    const comic = scene.presets.find((p) => p.id === "scene-comic")!;
    expect(presetControls("analysis", comic, false).map((c) => c.id)).toEqual(["frame", "speech-bubble"]);
    expect(presetControls("analysis", comic, true).map((c) => c.id)).toContain("minimum-panels");
    const off = setControlEnabled(undefined, "comic.speech-bubble", false);
    expect(off).toEqual({ "comic.speech-bubble": false });
    expect(setControlEnabled(off, "comic.speech-bubble", true)).toBeUndefined();
    const panels = setControlValue(setControlEnabled(undefined, "comic.minimum-panels", true), "comic.minimum-panels", 3);
    expect(panels).toEqual({ "comic.minimum-panels": 3 });
    const control = presetControls("analysis", comic, true).find((c) => c.id === "minimum-panels")!;
    expect(controlState(control, panels)).toEqual({ enabled: true, value: 3 });
  });
  test("pov controls: POV hands required, on by default (AM 0.9.89.6)", () => {
    const pov = scene.presets.find((p) => p.id === "scene-pov")!;
    const [hands] = presetControls("analysis", pov, false);
    expect(hands).toMatchObject({ id: "hands", ref: "pov.hands", defaultEnabled: true, variables: { "preset.persona.hands": "required" } });
    expect(controlState(hands!, undefined)).toEqual({ enabled: true });
    expect(setControlEnabled(undefined, "pov.hands", false)).toEqual({ "pov.hands": false });
  });
  test("direction patch lists every control so stale overrides cannot survive a deep merge", () => {
    const patch = directionPatch(selectPreset(scene, "scene-default"));
    expect(patch.presetId).toBe("");
    expect(patch.controlOverrides).toEqual({ "pov.hands": true, "comic.frame": 0, "comic.speech-bubble": true, "comic.minimum-panels": false });
  });
  test("custom presets: add, then delete selects the first remaining", () => {
    const added = commitPresetDraft("analysis", scene, { id: "scene-x", name: "  Mine ", instruction: "", customInstruction: { enabled: true, text: " close-up " } });
    expect(added.selectedPresetId).toBe("scene-x");
    expect(selectedPreset(added)).toMatchObject({ name: "Mine", customInstruction: { enabled: true, text: "close-up" } });
    expect(orderedPresets("analysis", added.presets).custom.map((p) => p.id)).toEqual(["scene-x"]);
    expect(removePreset(added, "scene-x").selectedPresetId).toBe(scene.presets[0]!.id);
  });
  test("size candidates keep order and never become empty", () => {
    const presets = sizeCandidates();
    expect(toggleSizeCandidate([1, 2, 5], 3, true, presets)).toEqual([1, 2, 3, 5]);
    expect(toggleSizeCandidate([5], 5, false, presets)).toEqual([5]);
  });
  test("custom sizes follow the presets and are selected by id", () => {
    const custom = 1e9 + 7;
    const candidates = sizeCandidates([{ id: custom, width: 640, height: 640 }]);
    expect(candidates.at(-1)).toEqual({ id: custom, sizeId: 6, width: 640, height: 640, custom: true });
    expect(toggleSizeCandidate([1, 2, 5], custom, true, candidates)).toEqual([1, 2, 5, custom]);
    expect(toggleSizeCandidate([2, 1e9 + 8], 2, false, candidates)).toEqual([5]);
    expect(toggleSizeCandidate([1, 2, 1e9 + 8], 2, false, candidates)).toEqual([1, 1e9 + 8]);
  });
});

describe("settings form helpers", () => {
  test("prunePatch drops values equal to the saved config", () => {
    const config = createDefaultConfig();
    expect(prunePatch({ analysis: { temperature: config.analysis.temperature } }, config)).toBeUndefined();
    expect(prunePatch<unknown>({ analysis: { temperature: 0.7, timeoutMs: config.analysis.timeoutMs } }, config)).toEqual({ analysis: { temperature: 0.7 } });
  });
  test("custom sizes are validated, rounded to 64 and deduplicated", () => {
    expect(saveCustomSize([], { id: 1e9, width: "30", height: "960" })).toEqual({ error: "Enter integers from 64 to 2048 for width and height." });
    expect(saveCustomSize([], { id: 1e9, width: "830", height: "1210" })).toEqual({ error: "This resolution is already registered." });
    expect(saveCustomSize([], { id: 1e9, width: "650", height: "970" })).toEqual({ sizes: [{ id: 1e9, width: 640, height: 960 }] });
  });
  test("chat image settings: fixed/range counts, split analysis", () => {
    const base = createDefaultChatImageGenerationSettings();
    expect(setFixedCount(base, 9, 7).countPolicy).toMatchObject({ mode: "fixed", min: 7, max: 7 });
    expect(setFixedCount(base, 9, Number.MAX_SAFE_INTEGER).countPolicy.max).toBe(9);
    const range = setCountRange(setCountMode(base, "range", 7), 2, 4, 7);
    expect(range.countPolicy).toMatchObject({ mode: "range", min: 2, max: 4 });
    const split = setAnalysisMode(base, "split", 7);
    expect(split.analysisMode).toBe("split");
    expect(split.splitAnalysis.totalCount).toBe(2);
    expect(setSplitTotal(split, 50, 7).splitAnalysis.totalCount).toBe(30);
  });
  test("a count edit on the settings page leaves split analysis, as in the count panel (AM setCountPolicy)", () => {
    const split = setAnalysisMode(createDefaultChatImageGenerationSettings(), "split", 7);
    expect(setFixedCount(split, 3, 7).analysisMode).toBe("single");
    expect(setCountMode(split, "range", 7).analysisMode).toBe("single");
    expect(setCountRange(setCountMode(split, "range", 7), 1, 3, 7).analysisMode).toBe("single");
    expect(applyCountAction(split, "fixed-increment", countLimits(false))?.analysisMode).toBe("single");
  });
  test("charx helpers", () => {
    expect(sourceMetadataState({})).toBe("unknown");
    expect(sourceMetadataState({ a: "available", b: "none" })).toBe("partial");
    expect(sourceMetadataState({ a: "available", b: "deleted" })).toBe("available");
    const config = createDefaultConfig();
    config.characterPrompt.charxGenerationDefaults.dirtyFieldsBySourceId = { c1: ["nsfwAlwaysEnabled"] };
    expect(anyCharxDirty(config)).toBe(true);
    const patch = resetAllPatch(config);
    expect(patch.characterPrompt.charxGenerationDefaults.dirtyFieldsBySourceId).toEqual({ c1: [] });
    expect(patch.characterPrompt.charxGenerationDefaults.revisionByField.nsfwAlwaysEnabled).toBe(1);
    const detectors = detectorsOf({ t1: { detectors: [{ in: "\\[img:(.+?)\\]", source: "script", scriptIndex: 2 }, { bad: 1 }] } }, "t1");
    expect(detectors).toEqual([{ in: "\\[img:(.+?)\\]", source: "script", scriptIndex: 2 }]);
    expect(detectorsOf({ t1: { detectors: [] } }, "t2")).toEqual([]);
    expect(nextDetectors(detectors, -1, " <img=(.+?)> ")).toEqual([...detectors, { in: "<img=(.+?)>", source: "manual" }]);
    expect(nextDetectors(detectors, 0, "x")).toEqual([{ in: "x", source: "script", scriptIndex: 2 }]);
    expect(nextDetectors(detectors, 0, null)).toEqual([]);
    expect(regexError("(")).toBe("Enter a valid regex.");
    expect(regexError("a+")).toBeNull();
  });
  test("log helpers merge newest first and export oldest first", () => {
    const a = { seq: 1, at: "2026-01-01T00:00:00Z", level: "info" as const, scope: "chat-image", message: "one" };
    const b = { seq: 2, at: "2026-01-01T00:00:01Z", level: "error" as const, scope: "x", message: "", details: { k: 1 } };
    expect(mergeLogEntries([a], [b, a]).map((e) => e.seq)).toEqual([2, 1]);
    const text = formatLogList([b, a]);
    expect(text.indexOf("one")).toBeLessThan(text.indexOf("(no message)"));
    expect(text).toContain("\n\n---\n\n");
    expect(scopeLabel("chat-image")).toBe("Chat image");
    expect(scopeLabel("raw-key")).toBe("raw-key");
  });
  test("analyzer error notice picks the oldest undismissed error", () => {
    const job = (jobId: string, status: "error" | "success", finishedAt: number) => ({ jobId, kind: "asset-matching" as const, characterId: "c", status, progress: { label: "" }, rows: [], startedAt: 0, finishedAt });
    const jobs = { a: job("a", "success", 1), b: job("b", "error", 3), c: job("c", "error", 2) };
    expect(pickAnalyzerError(jobs, new Set())?.jobId).toBe("c");
    expect(pickAnalyzerError(jobs, new Set(["c"]))?.jobId).toBe("b");
  });
  test("connection option helpers keep unknown saved values", () => {
    const llm = [{ id: "l1", name: "Main", provider: "openai", model: "gpt", isDefault: true, hasApiKey: true }];
    expect(llmConnectionOptions(llm, "gone").map((o) => o.value)).toEqual(["", "l1", "gone"]);
    expect(modelOptions([{ id: "m1", label: "M1" }], "old", "gpt").map((o) => o.value)).toEqual(["", "old", "m1"]);
    expect(modelOptions([{ id: "gpt", label: "gpt" }, { id: "m1", label: "M1" }], "", "gpt").map((o) => o.value)).toEqual(["", "m1"]);
    const images = [
      { id: "n", name: "NAI", provider: "novelai", model: "nai", isDefault: false, generationProvider: "novelai" as const, promptCodec: "novelai-structured" as const },
      { id: "c", name: "Comfy", provider: "comfyui", model: "x", isDefault: true, generationProvider: "comfy-ui" as const, promptCodec: "anima-flat" as const }
    ];
    expect(resolveImageConnection(images, "")?.id).toBe("c");
    expect(connectionPatch(images, "n")).toEqual({ image: { connectionId: "n", provider: "novelai", model: "" } });
    const decisions = [{ id: "d1", name: "Decision 1", provider: "lumiverse", model: "jev-latest", isDefault: true, hasApiKey: true }];
    expect(decisionConnectionOptions(decisions, "gone").map((o) => o.value)).toEqual(["", "d1", "gone"]);
    expect(decisionConnectionOptions(decisions, "d1")[1].label).toBe("Decision 1 · jev-latest");
  });
});

/* ------------------------------------------------------------------------------------------------
 * DOM tests against the dev mock (full overlay, settings area)
 * ---------------------------------------------------------------------------------------------- */

function fakeCtx(): SpindleFrontendContext {
  return {
    ui: {
      mountApp: () => {
        const root = doc.createElement("div");
        doc.body.appendChild(root);
        return { root, mountId: "m1", setVisible: () => undefined, destroy: () => root.remove() };
      }
    }
  } as unknown as SpindleFrontendContext;
}

async function until<T>(read: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("until: timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function openSettings(section: string, setup?: (mock: MockBackend) => void, latencyMs = 0) {
  const mock = createFullMockBackend({ timeScale: 0, latencyMs });
  setup?.(mock);
  const app = new AppController(new RpcClient(mock.transport));
  await app.init();
  const { createOverlayController } = await import("../controller.js");
  const { FrontendStore } = await import("../store.js");
  const controller = createOverlayController(fakeCtx(), { store: new FrontendStore(), app, doc });
  controller.open({ settings: section as never });
  return { mock, app, controller };
}

function input(element: Element, value: string) {
  (element as HTMLInputElement).value = value;
  element.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
}

describe("settings pages (DOM)", () => {
  test("a layout workflow is optional, enables direction on request and keeps the connection default", async () => {
    const { mock, controller } = await openSettings("image-model", m => {
      Object.assign(m.db.config.image, { provider: "comfyui", connectionId: "img-comfy", comfyuiWorkflowId: "" });
      Object.assign(m.db.config.jevConnection, { autoDirection: false, cinematicAnima: false });
      const conn = m.db.imageConnections.find(c => c.id === "img-comfy")!;
      conn.workflows = [
        { id: "original", name: "Base", active: true, sceneLayout: false },
        { id: "mapped", name: "Mapped", active: false, sceneLayout: true },
      ];
    });
    try {
      const select = async (label: string) => {
        (await until(() => doc.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Saved workflow"]'))).click();
        (await until(() => [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.includes(label)))).click();
      };
      await select("Mapped");
      const hint = await until(() => doc.querySelector<HTMLElement>("[data-ii-layout-workflow]"));
      expect(hint.textContent).toContain("Paused");
      expect(mock.db.config.image.comfyuiWorkflowId).toBe("mapped");
      hint.querySelector("button")!.click();
      await until(() => hint.textContent?.includes("Ready"));
      expect(mock.db.config.jevConnection.cinematicAnima).toBe(true);
      expect(mock.db.config.jevConnection.autoDirection).toBe(true);
      await select("Follow connection");
      await until(() => !doc.querySelector("[data-ii-layout-workflow]"));
      expect(mock.db.config.image.comfyuiWorkflowId).toBe("");
      expect(mock.db.imageConnections.find(c => c.id === "img-comfy")!.workflows?.find(w => w.active)?.id).toBe("original");
    } finally {
      controller.destroy();
    }
  });

  test("the per-beat layout selector persists individual strengths and can restore Auto", async () => {
    const { mock, controller } = await openSettings("model", m => {
      Object.assign(m.db.config.jevConnection, { autoDirection: true, cinematicAnima: true });
    });
    try {
      const select = async (beat: string, label: string) => {
        const combo = await until(() => doc.querySelector<HTMLButtonElement>('[aria-label="' + beat + ' layout strength"]'));
        combo.closest("details")!.open = true;
        combo.click();
        (await until(() => [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.includes(label)))).click();
      };
      const settings = () => mock.db.config.jevConnection.layoutByBeat;
      await select("Impact", "Firm");
      await until(() => settings()?.impact === "firm");
      await select("Everyday", "Prompt only");
      await until(() => settings()?.everyday === "off");
      expect(settings()?.impact).toBe("firm");
      await select("Impact", "Auto");
      await until(() => !settings()?.impact);
      expect(settings()?.everyday).toBe("off");
    } finally {
      controller.destroy();
    }
  });

  test("model page: number fields are drafts saved by the header button", async () => {
    const { mock, controller } = await openSettings("model");
    const field = await until(() => doc.querySelector('[data-settings-page="model"] input[type="number"]'));
    const save = doc.querySelector("[data-settings-save]") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    input(field, "0.7");
    await until(() => doc.querySelector('[data-settings-dirty="true"]'));
    expect(mock.calls.some((c) => c.method === "config.update")).toBe(false);
    (doc.querySelector("[data-settings-save]") as HTMLButtonElement).click();
    await until(() => mock.db.config.analysis.temperature === 0.7);
    await until(() => doc.querySelector('[data-settings-dirty="false"]'));

    // JEV card: test connection button triggers test and displays success badge
    const jevCard = doc.querySelector("[data-model-jev]");
    expect(jevCard).not.toBeNull();
    expect(jevCard?.getAttribute("aria-disabled")).toBeNull();
    const testBtn = await until(() => {
      const buttons = Array.from(jevCard?.querySelectorAll("button") ?? []);
      return buttons.find((b) => b.textContent?.includes("Test connection"));
    });
    expect(testBtn).not.toBeNull();
    (testBtn as HTMLButtonElement).click();
    await until(() => mock.calls.some((c) => c.method === "decision.testConnection"));
    await until(() => jevCard?.textContent?.includes("Connected (42ms)"));

    controller.destroy();
  });

  test("system page: steppers save at once and 5 clicks reveal developer mode", async () => {
    const { mock, controller } = await openSettings("system");
    const increase = await until(() => doc.querySelector('[aria-label="1 automatic retry less"]'));
    (increase as HTMLButtonElement).click();
    await until(() => mock.db.config.runtime.generationAutoRetryCount === 4);
    const trigger = doc.querySelector("[data-developer-mode-trigger]") as HTMLElement;
    expect(doc.querySelector('[aria-label="Use developer mode"]')).toBeNull();
    for (let i = 0; i < 5; i += 1) trigger.click();
    const toggle = await until(() => doc.querySelector('[aria-label="Use developer mode"]'));
    (toggle as HTMLButtonElement).click();
    await until(() => mock.db.config.ui.developerModeEnabled === true);
    controller.destroy();
  });

  test("current character settings: a toggle writes a per-character override and shows the Custom marker", async () => {
    const { mock, controller } = await openSettings("charx");
    const toggle = await until(() => doc.querySelector('[data-charx-field="nsfwAlwaysEnabled"] [role="switch"]'));
    expect(doc.querySelector('[data-charx-field="nsfwAlwaysEnabled"]')?.textContent).not.toContain("Custom");
    (toggle as HTMLButtonElement).click();
    await until(() => doc.querySelector('[data-charx-field="nsfwAlwaysEnabled"]')?.textContent?.includes("Custom"));
    const doc1 = mock.db.documents["char-seoyeon"]!;
    expect(doc1.characterPrompt.charxSettings.overrides["char-seoyeon"]).toMatchObject({ nsfwAlwaysEnabled: true });
    expect(mock.db.config.characterPrompt.charxGenerationDefaults.nsfwAlwaysEnabled).toBe(false);
    (doc.querySelector("[data-charx-reset-scope]") as HTMLButtonElement).click();
    await until(() => !doc.querySelector('[data-charx-field="nsfwAlwaysEnabled"]')?.textContent?.includes("Custom"));
    controller.destroy();
  });

  test("image model: V5 Full offers High / Medium; Medium shows the note and keeps the stored sampling (AM 0.9.90)", async () => {
    const { mock, controller } = await openSettings("image-model", (m) => { m.db.config.image.model = "nai-diffusion-5-full"; m.db.config.novelai.steps = 30; });
    const effort = (await until(() => doc.querySelector('[role="combobox"][aria-label="NovelAI V5 effort"]'))) as HTMLButtonElement;
    expect(effort.textContent).toContain("High");
    expect(doc.querySelector("[data-novelai-effort-note]")).toBeNull();
    effort.click();
    (await until(() => [...doc.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("Medium")) as HTMLElement | undefined)).click();
    await until(() => mock.db.config.novelai.effort === "medium");
    const note = await until(() => doc.querySelector('[data-novelai-effort-note][role="status"]'));
    expect(note.textContent).toContain("14 steps");
    expect(mock.db.config.novelai.steps).toBe(30);
    expect(mock.db.config.image.model).toBe("nai-diffusion-5-full");
    controller.destroy();
  });

  test("image model: art direction and its optional disclosures save independently", async () => {
    const { mock, controller } = await openSettings("image-model", (m) => { m.db.config.image.model = "nai-diffusion-5-full"; });
    try {
      const toggle = async (name: string) => (await until(() => doc.querySelector('[role="checkbox"][aria-label="' + name + '"]'))) as HTMLButtonElement;
      const art = await toggle("Art direction");
      expect(art.getAttribute("aria-checked")).toBe("false");
      expect(doc.querySelector('[aria-label="Refine group scenes"]')).toBeNull();
      art.click();
      await until(() => mock.db.config.novelai.artDirection === true);
      (await toggle("Refine group scenes")).click();
      await until(() => mock.db.config.novelai.artDirectionRefine === true);
      expect(mock.db.config.novelai.artDirectionContext).toBeUndefined();
      expect(mock.db.config.novelai.artDirectionIdentity).toBeUndefined();
      expect(doc.querySelector('[aria-label="Start verification early"]')).toBeNull();
      (await toggle("Verify character tags")).click();
      await until(() => mock.db.config.novelai.artDirectionIdentity === true);
      const early = await toggle("Start verification early");
      expect(early.getAttribute("aria-checked")).toBe("false");
      early.click();
      await until(() => mock.db.config.novelai.artDirectionEarly === true);
      (await toggle("Verify character tags")).click();
      await until(() => mock.db.config.novelai.artDirectionIdentity === false);
      expect(doc.querySelector('[aria-label="Start verification early"]')).toBeNull();
      (await toggle("Verify character tags")).click();
      await until(() => mock.db.config.novelai.artDirectionIdentity === true);
      expect((await toggle("Start verification early")).getAttribute("aria-checked")).toBe("true");
      (await toggle("Include nearby chat context")).click();
      await until(() => mock.db.config.novelai.artDirectionContext === true);
      (await toggle("Art direction")).click();
      await until(() => mock.db.config.novelai.artDirection === false);
      expect(doc.querySelector('[aria-label="Refine group scenes"]')).toBeNull();
      expect(doc.querySelector('[aria-label="Verify character tags"]')).toBeNull();
    } finally {
      controller.destroy();
    }
  });

  test("image model: no effort choice outside V5 Full", async () => {
    const { controller } = await openSettings("image-model", (m) => { m.db.config.image.model = "nai-diffusion-4-5-full"; });
    await until(() => doc.querySelector('[aria-label="Image generation model"]'));
    expect(doc.querySelector('[aria-label="NovelAI V5 effort"]')).toBeNull();
    expect(doc.querySelector('[aria-label="Art direction"]')).toBeNull();
    controller.destroy();
  });

  test("the CharX page no longer has the fixed resolution and coordinates rows (AM 0.9.90: moved to the chat toolbar)", async () => {
    const { controller } = await openSettings("charx");
    await until(() => doc.querySelector('[data-charx-field="nsfwAlwaysEnabled"]'));
    expect(doc.querySelector('[data-charx-field="fixedResolution"]')).toBeNull();
    expect(doc.querySelector('[data-charx-field="forceAiChoiceCoordinates"]')).toBeNull();
    controller.destroy();
  });

  test("charx regex rows: add, edit and delete detectors through charxRegex.setDetectors", async () => {
    const { mock, controller } = await openSettings("charx");
    const enabled = (selector: string) => until(() => { const b = doc.querySelector(selector) as HTMLButtonElement | null; return b && !b.disabled && b; });
    (await enabled("[data-charx-regex-add]")).click();
    const row = await until(() => doc.querySelector('[data-charx-regex-row="-1"] input'));
    input(row, "(");
    await until(() => row.getAttribute("aria-invalid") === "true");
    input(row, "\\[img:(.+?)\\]");
    (await enabled("[data-charx-regex-save]")).click();
    await until(() => doc.querySelector('[data-charx-regex-row="0"]'));
    const calls = () => mock.calls.filter((c) => c.method === "charxRegex.setDetectors");
    expect(calls()[0]!.params).toEqual({ characterId: "char-seoyeon", detectors: [{ in: "\\[img:(.+?)\\]", source: "manual" }] });
    (await enabled('[data-charx-regex-row="0"] [data-charx-regex-edit]')).click();
    const edit = await until(() => doc.querySelector('[data-charx-regex-row="0"] input:not([readonly])'));
    input(edit, "<img=(.+?)>");
    edit.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
    await until(() => calls().length === 2);
    expect((calls()[1]!.params as { detectors: unknown[] }).detectors).toEqual([{ in: "<img=(.+?)>", source: "manual" }]);
    (await enabled('[data-charx-regex-row="0"] [data-charx-regex-delete]')).click();
    await until(() => calls().length === 3 && !doc.querySelector('[data-charx-regex-row="0"]'));
    expect((calls()[2]!.params as { detectors: unknown[] }).detectors).toEqual([]);
    controller.destroy();
  });

  test("current character settings: quick successive writes keep the last value", async () => {
    const { controller } = await openSettings("charx", undefined, 40);
    const field = (name: string) => doc.querySelector(`[data-charx-field="${name}"]`)!;
    (await until(() => field("nsfwAlwaysEnabled")?.querySelector('[role="switch"]')) as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    (field("freeOutfitGeneration").querySelector('[role="switch"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    (field("nativeAssetVisibility").querySelector('button[aria-pressed="false"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 600));
    // AM 0.9.90: native assets are shown by default, so the other choice is "Hide".
    expect(field("nativeAssetVisibility").querySelector('button[aria-pressed="true"]')?.textContent).toBe("Hide");
    expect(field("freeOutfitGeneration").querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    controller.destroy();
  });

  test("all characters settings: analysis and data sections are disabled", async () => {
    const { controller } = await openSettings("all-charx");
    await until(() => doc.querySelector('[data-charx-scope="all"]'));
    const disabled = [...doc.querySelectorAll('section[aria-disabled="true"]')].map((s) => s.querySelector("h2")?.textContent);
    expect(disabled).toEqual(["Character analysis", "Data management"]);
    controller.destroy();
  });

  test("logs page lists entries and appends live ones", async () => {
    const { mock, controller } = await openSettings("logs", (m) => { m.db.config.ui.developerModeEnabled = true; });
    await until(() => doc.querySelectorAll("[data-log-entry]").length === 8);
    const { appendMockLog } = await import("../../dev/mock/settings.js");
    appendMockLog(mock.db, mock, { level: "warn", scope: "chat-image", message: "live" });
    await until(() => doc.querySelectorAll("[data-log-entry]").length === 9);
    expect(doc.querySelector("[data-log-entry]")?.textContent).toContain("live");
    controller.destroy();
  });

  test("logs page: after a backend restart and reconnect, the new run replaces the old entries", async () => {
    const { mock, app, controller } = await openSettings("logs", (m) => { m.db.config.ui.developerModeEnabled = true; });
    await until(() => doc.querySelectorAll("[data-log-entry]").length === 8);
    const { appendMockLog } = await import("../../dev/mock/settings.js");
    // The restarted backend's run log is empty and counts from seq 1 again.
    mock.db.logs = [];
    expect(appendMockLog(mock.db, mock, { level: "info", scope: "chat-image", message: "after restart" }).seq).toBe(1);
    await app.resync();
    await until(() => doc.querySelectorAll("[data-log-entry]").length === 1);
    expect(doc.querySelector("[data-log-entry]")?.textContent).toContain("after restart");
    controller.destroy();
  });

  test("analysis page: shows the Maid Atelier link and no direction editors", async () => {
    const { controller } = await openSettings("analysis-profile");
    const card = await until(() => doc.querySelector("[data-guidelines-moved]"));
    expect(doc.querySelector("[data-v5-direction]")).toBeNull();
    expect(card.textContent).toContain("Generation guidelines moved to the Maid Atelier");
    (card.querySelector("[data-open-atelier-guidelines]") as HTMLButtonElement).click();
    await until(() => doc.querySelector('[data-atelier-section="guidelines"]'));
    controller.destroy();
  });

  test("automatic direction maps a beat to an Atelier guideline and can revert to the built-in style", async () => {
    const { mock, controller, app } = await openSettings("model");
    try {
      (await until(() => doc.querySelector<HTMLButtonElement>('[aria-label="Automatic scene direction"]'))).click();
      await until(() => app.state.atelier?.directionMenu.options.length);
      const action = await until(() => doc.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Action direction"]'));
      action.click();
      const choose = async (name: string) => {
        (await until(() => [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent?.includes(name)))).click();
      };
      await choose("Ensemble");
      await until(() => mock.db.config.jevConnection.beatGuidelines?.action === "system-ensemble");
      await until(() => action.textContent?.includes("Ensemble"));
      action.click();
      await choose("Built-in · Action");
      await until(() => !mock.db.config.jevConnection.beatGuidelines?.action);
      expect(mock.db.config.jevConnection.autoDirection).toBe(true);
    } finally {
      controller.destroy();
    }
  });

  test("model page: a JEV test result that arrives after the settings changed is dropped", async () => {
    const { mock, controller } = await openSettings("model");
    let answer: (result: { ok: boolean; latencyMs: number }) => void = () => undefined;
    mock.handlers["decision.testConnection"] = () => new Promise((resolve) => (answer = resolve));
    const card = await until(() => doc.querySelector("[data-model-jev]"));
    const testButton = await until(() => [...card.querySelectorAll("button")].find((b) => b.textContent?.includes("Test connection")));
    testButton.click();
    await until(() => card.textContent?.includes("Testing connection…"));
    input(card.querySelector('[aria-label="Decision model"]')!, "another-model");
    await until(() => !card.textContent?.includes("Testing connection…"));
    answer({ ok: true, latencyMs: 850 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(card.textContent).not.toContain("Connected (850ms)");
    controller.destroy();
  });
});
