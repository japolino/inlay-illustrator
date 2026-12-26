import { describe, expect, test } from "bun:test";
import { setEngineEnv } from "../../engine/index.js";
import { seededEnv } from "../../engine/testing/env.js";
import { fixedCountPolicy, normalizeFormCollection, type GenerationJobSnapshot } from "../../shared/contract/index.js";
import type { LlmCompleteRequest } from "../services/types.js";
import { createPipelineModule } from "./index.js";
import { CHARACTER_ID, CHAT_ID, createPipelineFixture, finished, waitFor } from "./testing/fixtures.js";

const caption = "One silver key swings in a narrow strip of morning light.";
const shot = { focus: ["silver key"], tags: ["from below", "sunbeam"], caption };
const tag = "sirius (re:zero)";
const first = "Sirius catches the falling key by its loop.";
const second = "The teacher slides the reading room door shut.";
const user = { id: "u1", content: "Meet Sirius in the library.", is_user: true };
const enabled = { artDirection: true, artDirectionRefine: true, artDirectionIdentity: true, artDirectionContext: true };
const start = { chatId: CHAT_ID, generationId: "directed-1", generationType: "normal" };

function actor(n: number, label: string, characterTag?: string) {
  const hair = n === 1 ? "silver hair" : "black hair";
  return {
    candidateKey: "free_" + n, label, tags: "1girl, " + hair, instruction: "", sex: "female",
    profile: {
      recognitionKeys: [label], formLabel: hair + " teacher", humanlike: true,
      basePromptGroups: { "hair.color": [hair], "eyes.color": ["green eyes"], ...(characterTag && { "identity.character_tag": [characterTag] }) },
      defaultOutfit: { name: "Blue Uniform", head: "", top: "blue jacket", bottom: "grey trousers", legs: "", feet: "black shoes" },
    },
  };
}
function block(keys: string[], actors: ReturnType<typeof actor>[] = [], note: unknown = shot) {
  const ids = keys.map((_, i) => "actor_" + (i + 1));
  const scene = {
    actor_roster: keys.map((candidateKey, i) => ({ actorId: ids[i], candidateKey })),
    interaction: { items: [], modifiers: [], instructions: [] },
    frame_placement: {
      sizeId: 1, modifiers: [{ id: "scene.rating", options: ["sfw"] }, { id: "scene.environment", options: ["indoors"] }],
      freeTags: ["library"], instruction: "",
      items: ids.map((actorId, i) => ({ actorId, center: { x: i ? 0.7 : 0.3, y: 0.5 } })),
    },
    actor_detail: ids.map((actorId, placementIndex) => ({
      actorId, placementIndex, actions: [], modifiers: [{ id: "expression.general", options: ["light_smile"] }],
      freeTags: [], poseInstruction: "", actionInstruction: "reaching", objectInstruction: "",
    })),
    camera: { modifiers: [], instruction: "" }, art_direction: note,
  };
  return "[[AM-SLOT]]" + JSON.stringify({ ...(actors.length && { generated_actor_proposals: actors }), illustrations: [scene] }) + "[[/AM-SLOT]]";
}

const verify = { cast: [{ id: 1, name: "Sirius", tag, series: "re:zero" }] };
const refine = (request: LlmCompleteRequest) => {
  const asked = JSON.parse(String(request.messages.at(-1)?.content));
  return { frames: asked.frames.map(({ slot }: { slot: number }) => ({
    slot, focus: ["outstretched hands"], tags: ["overhead view"], caption: "Two hands converge above the edge of the table.",
    subjects: [
      { id: 2, x: 0.78, y: 0.36, keep: [1], tags: ["standing"], caption: "She leans forward over the table." },
      { id: 1, x: 0.18, y: 0.63, keep: [1], tags: ["sitting"], caption: "She reaches up from her seat." },
    ],
  })) };
};

async function setup(count: number, options: Record<string, boolean> = enabled, coords = true, saved?: "manual" | "auto") {
  setEngineEnv(seededEnv(840));
  const fx = createPipelineFixture({
    config: {
      image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
      novelai: { analysisProfile: "v5-hybrid", ...options },
      runtime: { generationAutoRetryCount: 0, analysisExecution: { aiCoordinates: coords, resolution: null } },
    },
    messages: [user], chatImageGeneration: { illustrationSource: "chat", autoGenerationEnabled: true, countPolicy: fixedCountPolicy(count) },
  });
  if (saved) {
    const id = "character_12345678-abcd-4321-9abc-123456789abc";
    await fx.services.storage.updateCharacterDocument(CHARACTER_ID, (doc) => ({
      ...doc,
      customCharacters: [{ id, title: "Sirius", recognitionKeys: ["Sirius"], appearanceDescription: "Silver hair",
        ...(saved === "auto" && { origin: "ai-auto" as const }) }],
      characterPrompt: { ...doc.characterPrompt, characterForms: {
        [id]: normalizeFormCollection({ defaultFormId: "form_default", forms: [{
          id: "form_default", gender: "female", label: "Default", humanlike: true, basePromptGroups: { "hair.color": ["silver hair"] },
          outfits: [{ id: "outfit_abcdefab-ffbe-4dca-afca-012345678912", name: "Uniform", top: "blue blouse", bottom: "black trousers" }],
        }] }),
      } },
    }));
  }
  const { pipeline } = createPipelineModule(fx.services);
  const queries: string[] = [];
  fx.services.imageBytes.suggestNovelAITags = async (_, term) => { queries.push(term); return ["sirius (other)", tag]; };
  await pipeline.handleHostEvent("GENERATION_STARTED", start);
  const injected = await pipeline.interceptRequest([{ role: "user", content: user.content }], { ...start, userId: "user" } as never);
  if (!("breakdown" in injected) || !injected.breakdown) throw new Error("No chat specification");
  const spec = String(injected.messages[injected.breakdown[0]!.messageIndex]!.content);
  const payload = JSON.parse(spec.slice(spec.indexOf('{"analyzer_catalog"'), spec.lastIndexOf("}") + 1));
  const turn = String(injected.messages[injected.breakdown[1]!.messageIndex]!.content);
  const data = JSON.parse(turn.slice(turn.indexOf("{")));
  const candidates = [...payload.actor_candidates, ...(data.actor_candidate_overlay ?? [])];
  const key = (saved ? candidates.find((c) => c.name === "Sirius") : candidates[0]).candidateKey;
  fx.setMessages([user, { id: "m1", content: "" }]);
  await pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...start, targetMessageId: "m1", targetSwipeId: 0 });
  let text = "", seq = 0;
  const stream = async (part: string) => {
    const offset = text.length;
    text += part;
    await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...start, token: part, offset, seq: ++seq });
  };
  const ready = async (n: number) => {
    await waitFor(() => fx.events.some((e) => e.event === "generation.progress" && (e.payload as GenerationJobSnapshot).completedSlots === n), 5000);
  };
  const settle = async (body = text) => {
    fx.setMessages([user, { id: "m1", content: body }]);
    await pipeline.handleHostEvent("MESSAGE_EDITED", { chatId: CHAT_ID, message: { id: "m1", swipe_id: 0, content: body } });
    await pipeline.handleGenerationEnded({ ...start, messageId: "m1", content: body });
    const result = () => finished(fx).find((event) => !event.jobId.startsWith("stream:"));
    await waitFor(() => !!result(), 7000);
    expect(result()?.error).toBeUndefined();
    expect(result()?.result).toBe("completed");
    return fx.message("m1").content;
  };
  return { fx, pipeline, queries, spec, payload, key, data, ready, stream, settle, dispose() { pipeline.dispose(); setEngineEnv(null); } };
}

describe("NovelAI V5 direction in Simultaneous", () => {
  test("the stock path preserves a colon in character tags with every optional pass disabled", async () => {
    const h = await setup(1, { ...enabled, artDirection: false });
    try {
      expect(h.spec).not.toContain("art_direction");
      expect(h.spec).not.toContain("Illustration direction");
      await h.stream(first + "\n\n" + block(["free_1"], [actor(1, "Sirius", tag)]));
      await h.ready(1);
      expect(h.fx.imageRequests[0]!.prompt).not.toContain(caption);
      expect(h.fx.imageRequests[0]!.novelai?.characters?.[0]?.prompt).toContain(tag);
      expect(await h.settle()).toContain("fake-image-1");
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(h.queries).toHaveLength(0);
      expect(h.fx.llmRequests).toHaveLength(0);
    } finally { h.dispose(); }
  }, 15000);

  test("art direction alone uses the chat's composition without a separate planner", async () => {
    const h = await setup(1, { artDirection: true });
    try {
      expect(h.payload.response_contract.illustration.art_direction.required).toEqual(["focus", "tags", "caption"]);
      expect(h.spec).not.toContain("consult the latest user message");
      expect(h.spec).not.toContain("Before proposing each new identity");
      await h.stream(first + "\n\n" + block([h.key]));
      await h.ready(1);
      expect(h.fx.imageRequests[0]!.prompt).toContain(caption);
      expect(h.fx.imageRequests[0]!.prompt).toContain("1.4::silver key::");
      expect(await h.settle()).toContain("fake-image-1");
      expect(h.fx.llmRequests).toHaveLength(0);
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(h.queries).toHaveLength(0);
      expect(h.fx.deletedImageIds).toEqual([]);
    } finally { h.dispose(); }
  }, 15000);

  test("a newly verified identity survives prefix replay, profile allocation and settlement", async () => {
    const h = await setup(2);
    try {
      expect(h.spec).toContain("consult the latest user message");
      expect(h.spec).toContain("Before proposing each new identity");
      h.fx.llmReplies.push({ cast: [{ ...verify.cast[0], signature: ["bandaged face", "chains", "one eye visible"] }] });
      await h.stream(first + "\n\n" + block(["free_1"], [actor(1, "Sirius", "unconfirmed spelling")]));
      await h.ready(1);
      expect(h.fx.imageRequests[0]!.novelai?.characters?.[0]?.prompt).toContain(tag);
      expect(h.fx.imageRequests[0]!.novelai?.characters?.[0]?.prompt).toContain("bandaged face");
      await h.stream("\n" + second + "\n\n" + block(["free_1"]));
      await h.ready(2);
      const saved = await h.settle();
      expect(saved).toContain("fake-image-1");
      expect(saved).toContain("fake-image-2");
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual(["character-identification"]);
      expect(h.queries).toHaveLength(1);
      expect(h.fx.imageRequests).toHaveLength(2);
      expect(h.fx.deletedImageIds).toEqual([]);
      const doc = h.fx.documents.get(CHARACTER_ID)!;
      expect(doc.customCharacters).toHaveLength(1);
      expect(doc.characterPrompt.characterForms[doc.customCharacters[0]!.id]!.forms[0]!.basePromptGroups["identity.character_tag"]).toEqual([tag]);
    } finally { h.dispose(); }
  }, 15000);

  test("a group is refined before the reply ends and keeps the same character coordinates on commit", async () => {
    const h = await setup(1);
    try {
      h.fx.llmReplies.push(verify, refine);
      await h.stream(first + "\n\n" + block(["free_1", "free_2"], [actor(1, "Sirius"), actor(2, "Maya")]));
      await h.ready(1);
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual(["character-identification", "illustration-refinement"]);
      const req = h.fx.imageRequests[0]!;
      expect(req.prompt).toContain("Two hands converge");
      expect(req.novelai?.useCoords).toBe(true);
      expect(req.novelai?.characters?.map((c) => c.center)).toEqual([{ x: 0.18, y: 0.63 }, { x: 0.78, y: 0.36 }]);
      expect(req.novelai?.characters?.[0]?.prompt).toContain(tag);
      expect(await h.settle()).toContain("fake-image-1");
      expect(h.fx.llmRequests).toHaveLength(2);
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(h.fx.deletedImageIds).toEqual([]);
      const history = h.fx.json.get("chats/chat-1/pipeline.json") as { records: Record<string, { characters: { centerX: number; centerY: number }[] }> };
      const saved = Object.values(history.records)[0]!;
      expect(saved.characters.map((c) => [c.centerX, c.centerY])).toEqual([[0.18, 0.63], [0.78, 0.36]]);
    } finally { h.dispose(); }
  }, 15000);
  test.each(["manual", "auto"] as const)("preserves a named %s character and only checks an eligible automatic form", async (saved) => {
    const h = await setup(1, enabled, true, saved);
    try {
      expect(h.data.named_candidate_hints).toContain(h.key);
      const groups = () => Object.values(h.fx.documents.get(CHARACTER_ID)!.characterPrompt.characterForms)[0]!.forms[0]!.basePromptGroups;
      const before = structuredClone(groups());
      h.fx.llmReplies.push(verify);
      await h.stream(first + "\n\n" + block([h.key]));
      await h.ready(1);
      expect(await h.settle()).toContain("fake-image-1");
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual(saved === "auto" ? ["character-identification"] : []);
      expect(h.fx.imageRequests[0]!.novelai?.characters?.[0]?.prompt.includes(tag)).toBe(saved === "auto");
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(groups()).toEqual(before);
    } finally { h.dispose(); }
  }, 15000);

  test("an in-flight check is shared with finalization and a stopped check cannot leave an image", async () => {
    for (const cancel of [false, true]) {
      const h = await setup(1);
      let release!: () => void;
      const deferred = new Promise<void>((r) => { release = r; });
      const complete = h.fx.services.llm.complete;
      h.fx.services.llm.complete = async (...args) => {
        const result = await complete(...args);
        await deferred;
        return result;
      };
      try {
        h.fx.llmReplies.push(verify);
        await h.stream(first + "\n\n" + block(["free_1"], [actor(1, "Sirius")]));
        await waitFor(() => h.fx.llmRequests.length > 0);
        expect(h.fx.imageRequests).toHaveLength(0);
        if (cancel) {
          await h.pipeline.handleHostEvent("GENERATION_STOPPED", start);
          release();
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(h.fx.imageRequests).toHaveLength(0);
          expect(h.queries).toHaveLength(0);
        } else {
          const saved = h.settle();
          await new Promise((resolve) => setTimeout(resolve, 40));
          release();
          expect(await saved).toContain("fake-image-1");
          expect(h.fx.imageRequests).toHaveLength(1);
          expect(h.queries).toHaveLength(1);
        }
        expect(h.fx.llmRequests).toHaveLength(1);
      } finally { release(); h.dispose(); }
    }
  }, 20000);

  test.each(["character-identification", "illustration-refinement"] as const)(
    "cancelling after the handoff interrupts a pending %s from the preview", async (purpose) => {
      const h = await setup(1, { ...enabled, artDirectionIdentity: purpose === "character-identification" });
      let release!: () => void;
      const gate = new Promise<void>((ok) => { release = ok; });
      const complete = h.fx.services.llm.complete;
      let pending: AbortSignal | undefined;
      h.fx.services.llm.complete = async (request, options) => {
        const result = await complete(request, options);
        pending = options?.signal;
        pending?.addEventListener("abort", release, { once: true });
        await gate;
        pending?.throwIfAborted();
        return result;
      };
      try {
        h.fx.llmReplies.push(purpose === "character-identification" ? verify : refine);
        const body = first + "\n\n" + block(["free_1", "free_2"], [actor(1, "Sirius"), actor(2, "Maya")]);
        await h.stream(body);
        await waitFor(() => !!pending);
        h.fx.setMessages([user, { id: "m1", content: body }]);
        await h.pipeline.handleHostEvent("MESSAGE_EDITED", { chatId: CHAT_ID, message: { id: "m1", swipe_id: 0, content: body } });
        await h.pipeline.handleGenerationEnded({ ...start, messageId: "m1", content: body });
        const job = () => h.fx.events.filter((e) => e.event === "generation.progress")
          .map((e) => e.payload as GenerationJobSnapshot).find((s) => !s.jobId.startsWith("stream:") && s.phase === "generating");
        await waitFor(() => !!job());
        h.pipeline.cancel({ jobId: job()!.jobId });
        await waitFor(() => pending?.aborted === true, 1000);
        await waitFor(() => finished(h.fx, job()!.jobId).some((e) => e.result === "cancelled"));
        expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual([purpose]);
        expect(h.fx.imageRequests).toHaveLength(0);
        expect(h.queries).toHaveLength(0);
      } finally { release(); h.dispose(); }
    }, 12000,
  );

  test("repeated cast members and newly introduced actors share checks across a growing group", async () => {
    const h = await setup(3);
    try {
      const firstBlock = block(["free_1"], [actor(1, "Sirius")]);
      const nextBlock = block(["free_1", "free_2"], [actor(2, "Maya")]);
      const thirdBlock = block(["free_1", "free_2"]);
      h.fx.llmReplies.push(verify, { cast: [] }, refine, refine);
      await h.stream(first + "\n\n" + firstBlock);
      await h.ready(1);
      await h.stream("\n" + second + "\n\n" + nextBlock);
      await h.ready(2);
      await h.stream("\nThe two sit by the window.\n\n" + thirdBlock);
      await h.ready(3);
      const saved = await h.settle();
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual(["character-identification", "character-identification", "illustration-refinement", "illustration-refinement"]);
      const checked = JSON.parse(String(h.fx.llmRequests[1]!.messages.at(-1)!.content));
      expect(checked.subjects.map((s: { label: string }) => s.label)).toEqual(["Maya"]);
      expect(h.fx.imageRequests).toHaveLength(3);
      expect(h.fx.deletedImageIds).toEqual([]);
      expect(h.queries).toHaveLength(1);
      for (const n of [1, 2, 3]) expect(saved).toContain("fake-image-" + n);
    } finally { h.dispose(); }
  }, 20000);

  test("refinement respects automatic placement when coordinates are disabled, even without an art note", async () => {
    const h = await setup(1, { artDirection: true, artDirectionRefine: true }, false);
    try {
      h.fx.llmReplies.push(refine);
      const raw = first + "\n\n" + block(["free_1", "free_2"], [actor(1, "Sirius", tag), actor(2, "Maya")], null);
      expect(await h.settle(raw)).toContain("fake-image-1");
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual(["illustration-refinement"]);
      const req = h.fx.imageRequests[0]!;
      expect(req.prompt).toContain("Two hands converge");
      expect(req.novelai?.useCoords).toBe(false);
      expect(req.novelai?.characters?.every((c) => !c.center)).toBe(true);
      expect(req.novelai?.characters?.[0]?.prompt).toContain(tag);
      expect(h.queries).toHaveLength(0);
    } finally { h.dispose(); }
  }, 15000);

  test("an invalid refinement or a lookup outage keeps the first composition without charging for another request", async () => {
    const h = await setup(1);
    try {
      h.fx.llmReplies.push(verify, { frames: [{ slot: 0, ...shot, subjects: [] }] });
      h.fx.services.imageBytes.suggestNovelAITags = async () => { throw new Error("offline"); };
      await h.stream(first + "\n\n" + block(["free_1", "free_2"], [actor(1, "Sirius", "wrong guess"), actor(2, "Maya")]));
      await h.ready(1);
      const saved = await h.settle();
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual(["character-identification", "illustration-refinement"]);
      expect(saved).toContain("fake-image-1");
      expect(h.fx.imageRequests).toHaveLength(1);
      const req = h.fx.imageRequests[0]!;
      expect(req.prompt).toContain(caption);
      expect(req.novelai?.characters?.[0]?.prompt).toContain("silver hair");
      expect(req.novelai?.characters?.[0]?.prompt).not.toContain("wrong guess");
      expect(h.fx.deletedImageIds).toEqual([]);
    } finally { h.dispose(); }
  }, 15000);

  test("Continue only directs the appended scene and leaves the original and its position intact", async () => {
    const h = await setup(1);
    try {
      await h.stream(first + "\n\n" + block([h.key]));
      await h.ready(1);
      const prior = await h.settle();
      const next = { ...start, generationId: "directed-2", generationType: "continue" };
      await h.pipeline.handleHostEvent("GENERATION_STARTED", next);
      const result = await h.pipeline.interceptRequest([
        { role: "user", content: user.content }, { role: "assistant", content: prior },
      ], { ...next, userId: "user" } as never);
      expect(JSON.stringify(result)).toContain("art_direction");
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...next, targetMessageId: "m1", targetSwipeId: 0 });
      const newScene = second + "\n\n" + block([h.key], [], { ...shot, caption: second });
      await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...next, token: newScene, seq: 1, offset: 0 });
      await waitFor(() => h.fx.imageRequests.length === 2);
      const content = prior + "\n\n" + newScene;
      h.fx.setMessages([user, { id: "m1", content }]);
      await h.pipeline.handleHostEvent("MESSAGE_EDITED", { chatId: CHAT_ID, message: { id: "m1", swipe_id: 0, content } });
      await h.pipeline.handleGenerationEnded({ ...next, messageId: "m1", content });
      await waitFor(() => finished(h.fx).filter((e) => !e.jobId.startsWith("stream:")).length === 2);
      const saved = h.fx.message("m1").content;
      expect(saved).toContain("fake-image-1");
      expect(saved).toContain("fake-image-2");
      expect(h.fx.imageRequests).toHaveLength(2);
      expect(h.fx.imageRequests[0]!.prompt).toContain(caption);
      expect(h.fx.imageRequests[1]!.prompt).toContain(second);
      expect(h.fx.llmRequests).toHaveLength(0);
      expect(h.fx.deletedImageIds).toEqual([]);
    } finally { h.dispose(); }
  }, 15000);
});
