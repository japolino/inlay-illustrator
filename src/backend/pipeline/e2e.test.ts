/**
 * End to end over the REAL engine (src/engine) with fake services: GENERATION_ENDED -> analyzer (scripted LLM reply
 * built from the request's actor candidates) -> compose -> NovelAI adapter -> ImageService -> chat data + baked message
 * + deferred continuity commit.
 */
import { describe, expect, test } from "bun:test";
import inputs from "../../engine/__fixtures__/v5/inputs.json";
import { setEngineEnv } from "../../engine/index.js";
import { seededEnv } from "../../engine/testing/env.js";
import type { LlmCompleteRequest } from "../services/types.js";
import { PRESET_FORMAT, fixedCountPolicy, type GenerationJobSnapshot } from "../../shared/contract/index.js";
import { atelierServiceOf } from "../services/atelier.js";
import { cleanMessageContent } from "./markup.js";
import { CHAT_ANALYSIS_HIDE_REGEX, createPipelineModule } from "./index.js";
import { CHAT_ID, createPipelineFixture, finished, STORY, waitFor } from "./testing/fixtures.js";

/** Scripted V5 analyzer (scene graph response) with the active persona as the only actor. */
function scriptedV5Analyzer(request: LlmCompleteRequest): string {
  const last = request.messages[request.messages.length - 1]!;
  const text = typeof last.content === "string" ? last.content : last.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  const json = JSON.parse(text.slice(text.indexOf("{")));
  const slot = json.assigned_slots?.[0] ?? Number(/<slot_number: (\d+)>/u.exec(json.scene)![1]);
  return JSON.stringify({
    illustrations: [
      {
        slot_number: slot,
        actor_roster: [{ actorId: "actor_1", candidateKey: json.active_persona_candidate_key }],
        interaction: { items: [], modifiers: [], instructions: [] },
        frame_placement: {
          sizeId: 2,
          modifiers: [
            { id: "scene.rating", options: ["sfw"] },
            { id: "scene.environment", options: ["outdoors"] },
          ],
          freeTags: ["school gate"],
          instruction: "",
          items: [{ actorId: "actor_1", center: { x: 0.5, y: 0.5 } }],
        },
        actor_detail: [{ actorId: "actor_1", placementIndex: 0, actions: [], modifiers: [{ id: "expression.general", options: ["light_smile"] }], freeTags: [], poseInstruction: "", actionInstruction: "running", objectInstruction: "" }],
        camera: { modifiers: [], instruction: "" },
      },
    ],
  });
}

function hanaProposal() {
  return {
    candidateKey: "free_1",
    label: "Hana",
    tags: "1girl, red hair",
    instruction: "",
    sex: "female",
    profile: {
      recognitionKeys: ["Hana"],
      formLabel: "red-haired young teacher",
      humanlike: true,
      basePromptGroups: { "hair.color": ["red hair"], "eyes.color": ["green eyes"] },
      defaultOutfit: { name: "Grey Blazer and Pencil Skirt", head: "", top: "grey blazer, white blouse", bottom: "grey pencil skirt", legs: "", feet: "black heels" },
    },
  };
}

/** V5 analyzer that introduces an unregistered character (free character generation, AM generated_actor_proposals). */
function scriptedFreeCharacterAnalyzer(request: LlmCompleteRequest): string {
  const last = request.messages[request.messages.length - 1]!;
  const text = typeof last.content === "string" ? last.content : last.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  const json = JSON.parse(text.slice(text.indexOf("{")));
  const slot = Number(/<slot_number: (\d+)>/u.exec(json.scene)![1]);
  return JSON.stringify({
    generated_actor_proposals: [hanaProposal()],
    illustrations: [
      {
        slot_number: slot,
        actor_roster: [{ actorId: "actor_1", candidateKey: "free_1" }],
        interaction: { items: [], modifiers: [], instructions: [] },
        frame_placement: { sizeId: 1, modifiers: [{ id: "scene.rating", options: ["sfw"] }], freeTags: ["classroom"], instruction: "", items: [{ actorId: "actor_1", center: { x: 0.5, y: 0.5 } }] },
        actor_detail: [{ actorId: "actor_1", placementIndex: 0, actions: [], modifiers: [{ id: "expression.general", options: ["light_smile"] }], freeTags: [], poseInstruction: "", actionInstruction: "", objectInstruction: "" }],
        camera: { modifiers: [], instruction: "" },
      },
    ],
  });
}

describe("pipeline end to end over the real engine", () => {
  test.each(["novelai", "comfyui"] as const)("AM 0.9.94 simultaneous chat streaming pre-generates and reuses cached image (%s)", async (provider) => {
    setEngineEnv(seededEnv(20));
    const fx = createPipelineFixture({
      messages: [{ id: "u1", content: "Walk to school.", is_user: true }],
      chatImageGeneration: { illustrationSource: "chat", autoGenerationEnabled: true, countPolicy: fixedCountPolicy(1) },
    });
    if (provider === "comfyui") {
      Object.assign(fx.config.value.image, { provider: "comfyui", model: "anima", comfyuiWorkflowId: "quick-iris-8192" });
      Object.assign(fx.config.value.jevConnection, { cinematicAnima: false });
    }
    const { pipeline } = createPipelineModule(fx.services);
    const base = { generationId: "g-stream", chatId: CHAT_ID, generationType: "normal" };
    try {
      const intercepted = await pipeline.interceptRequest(
        [{ role: "user", content: "Walk to school." }],
        { chatId: CHAT_ID, generationId: "g-stream", generationType: "normal", isDryRun: false, userId: "user-1" } as never,
      );
      expect(Array.isArray(intercepted)).toBe(false);
      const result = intercepted as { messages: Array<{ role: string; content: string }>; breakdown?: Array<{ messageIndex: number; name?: string }> };
      expect(result.breakdown?.length).toBe(2);
      const specMsg = result.messages[result.breakdown![0]!.messageIndex]!;
      const turnMsg = result.messages[result.breakdown![1]!.messageIndex]!;
      expect(specMsg.role).toBe("system");
      expect(specMsg.content).toContain("[[AM-SLOT]]");
      expect(turnMsg.role).toBe("system");
      // Extract the persona candidate key from the injected specification JSON.
      const specJson = JSON.parse(specMsg.content.slice(specMsg.content.indexOf('{"analyzer_catalog"'), specMsg.content.lastIndexOf("}") + 1));
      const actorKey = specJson.actor_candidates[0].candidateKey;
      const slotPayload = JSON.stringify({
        illustrations: [
          {
            actor_roster: [{ actorId: "actor_1", candidateKey: actorKey }],
            interaction: { items: [], modifiers: [], instructions: [] },
            frame_placement: {
              sizeId: 2,
              modifiers: [{ id: "scene.rating", options: ["sfw"] }, { id: "scene.environment", options: ["outdoors"] }],
              freeTags: ["school gate"],
              instruction: "",
              items: [{ actorId: "actor_1", center: { x: 0.5, y: 0.5 } }],
            },
            actor_detail: [{ actorId: "actor_1", placementIndex: 0, actions: [], modifiers: [{ id: "expression.general", options: ["light_smile"] }], freeTags: [], poseInstruction: "", actionInstruction: "running", objectInstruction: "" }],
            camera: { modifiers: [], instruction: "" },
          },
        ],
      });

      const [p1, p2, p3] = STORY.split("\n\n");
      const rawReply = `${p1}\n\n[[AM-SLOT]]${slotPayload}[[/AM-SLOT]]\n${p2}\n\n${p3}`;

      // Verify the display regex hides the inline [[AM-SLOT]] block cleanly during streaming and when complete.
      const displayRe = new RegExp(CHAT_ANALYSIS_HIDE_REGEX, "gi");
      expect(rawReply.replace(displayRe, "")).toBe(`${p1}\n\n${p2}\n\n${p3}`);
      expect(`${p1}\n\n[[AM-SLOT]]{"illustrations":[`.replace(displayRe, "")).toBe(`${p1}\n`);
      expect(`${p1}\n\n[[AM-SL`.replace(displayRe, "")).toBe(`${p1}\n`);
      expect("Keep [normal brackets] untouched.".replace(displayRe, "")).toBe("Keep [normal brackets] untouched.");

      await pipeline.handleHostEvent("GENERATION_STARTED", { ...base, targetMessageId: "m1" });
      await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...base, token: "hidden reasoning", seq: 1, type: "reasoning" });
      const cut = rawReply.indexOf("[[/AM-SLOT]]") + "[[/AM-SLOT]]".length;
      await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...base, token: rawReply.slice(0, cut), seq: 2 });
      await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...base, token: rawReply.slice(0, cut), seq: 2 }); // duplicate seq ignored
      // Pre-generation runs immediately mid-stream without calling the separate analyzer LLM.
      await waitFor(() => fx.imageRequests.length === 1, 5000);
      expect(fx.llmRequests).toHaveLength(0);

      await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...base, token: rawReply.slice(cut), seq: 3 });
      fx.setMessages([
        { id: "u1", content: "Walk to school.", is_user: true },
        { id: "m1", content: rawReply },
      ]);
      await pipeline.handleGenerationEnded({ ...base, messageId: "m1", content: rawReply });
      await waitFor(() => finished(fx).length > 0 && finished(fx).some((f) => !f.jobId.startsWith("stream:")), 5000);
      const jobDone = finished(fx).find((f) => !f.jobId.startsWith("stream:"))!;
      expect(jobDone.result).toBe("completed");
      expect(jobDone.error).toBeUndefined();
      // Cached pre-generated image was reused on settlement — zero duplicate image requests, zero analyzer LLM calls!
      expect(fx.imageRequests).toHaveLength(1);
      expect(fx.llmRequests).toHaveLength(0);
      const baked = fx.message("m1").content;
      expect(baked).toContain("data-inlay-illustrator-image-id=");
      expect(baked).not.toContain("[[AM-SLOT]]");
      expect(cleanMessageContent(baked)).toBe(STORY);
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 12000);

  test("AM 0.9.94 simultaneous chat: stop cleans up pre-generated image, non-streaming end-of-message slot works, missing block reports ej_94", async () => {
    setEngineEnv(seededEnv(21));
    const fx = createPipelineFixture({
      messages: [{ id: "u1", content: "Hello.", is_user: true }],
      chatImageGeneration: { illustrationSource: "chat", autoGenerationEnabled: true, countPolicy: fixedCountPolicy(1) },
    });
    const { pipeline } = createPipelineModule(fx.services);
    try {
      // 1) Non-streaming reply with end-of-message slot (single paragraph -> endSlotIndex = 0).
      const intercepted = await pipeline.interceptRequest(
        [{ role: "user", content: "Hello." }],
        { chatId: CHAT_ID, generationId: "g-end", generationType: "normal", isDryRun: false, userId: "user-1" } as never,
      ) as { messages: Array<{ role: string; content: string }>; breakdown: Array<{ messageIndex: number }> };
      const specMsg = intercepted.messages[intercepted.breakdown[0]!.messageIndex]!;
      const specJson = JSON.parse(specMsg.content.slice(specMsg.content.indexOf('{"analyzer_catalog"'), specMsg.content.lastIndexOf("}") + 1));
      const actorKey = specJson.actor_candidates[0].candidateKey;
      const singlePara = "Alice stood alone by the quiet school gate as evening fell.";
      const slotPayload = JSON.stringify({
        illustrations: [
          {
            actor_roster: [{ actorId: "actor_1", candidateKey: actorKey }],
            interaction: { items: [], modifiers: [], instructions: [] },
            frame_placement: { sizeId: 1, modifiers: [{ id: "scene.rating", options: ["sfw"] }], freeTags: ["sunset"], instruction: "", items: [{ actorId: "actor_1", center: { x: 0.5, y: 0.5 } }] },
            actor_detail: [{ actorId: "actor_1", placementIndex: 0, actions: [], modifiers: [{ id: "expression.general", options: ["light_smile"] }], freeTags: [], poseInstruction: "", actionInstruction: "", objectInstruction: "" }],
            camera: { modifiers: [], instruction: "" },
          },
        ],
      });
      const rawEndReply = `${singlePara}\n\n[[AM-SLOT]]${slotPayload}[[/AM-SLOT]]`;
      fx.setMessages([
        { id: "u1", content: "Hello.", is_user: true },
        { id: "m-end", content: rawEndReply },
      ]);
      const finishedEvents = () =>
        fx.events
          .filter((e) => e.event === "generation.finished")
          .map((e) => e.payload as { jobId: string; chatId: string; messageKey: string; result: string; error?: { message: string } });
      await pipeline.handleGenerationEnded({ generationId: "g-end", chatId: CHAT_ID, messageId: "m-end", content: rawEndReply, generationType: "normal" });
      await waitFor(() => finishedEvents().some((f) => f.messageKey === "illustration:m-end@0"), 5000);
      const endDone = finishedEvents().find((f) => f.messageKey === "illustration:m-end@0")!;
      expect(endDone.result).toBe("completed");
      const doc = await fx.services.storage.loadChatData(CHAT_ID);
      const rev = doc.history.messagesByKey["illustration:m-end@0"]!.revisions[0]!;
      expect(rev.endSlotIndex).toBe(0);
      const bakedEnd = fx.message("m-end").content;
      expect(bakedEnd).toContain("data-inlay-illustrator-image-id=");
      expect(bakedEnd).not.toContain("[[AM-SLOT]]");
      expect(cleanMessageContent(bakedEnd)).toBe(cleanMessageContent(rawEndReply));
      expect(cleanMessageContent(bakedEnd).trim()).toBe(singlePara);

      // 2) Cancelled streaming turn cleans up its pre-generated preview image.
      await pipeline.interceptRequest(
        [{ role: "user", content: "Cancel me." }],
        { chatId: CHAT_ID, generationId: "g-stop", generationType: "normal", isDryRun: false, userId: "user-1" } as never,
      );
      await pipeline.handleHostEvent("GENERATION_STARTED", { generationId: "g-stop", chatId: CHAT_ID, targetMessageId: "m-stop", generationType: "normal" });
      await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { generationId: "g-stop", chatId: CHAT_ID, token: rawEndReply, seq: 1 });
      await waitFor(() => fx.imageRequests.length === 2, 5000);
      await pipeline.handleHostEvent("GENERATION_STOPPED", { generationId: "g-stop", chatId: CHAT_ID });
      await waitFor(() => fx.deletedImageIds.length === 1, 3000);
      expect(fx.deletedImageIds).toHaveLength(1);

      // 3) Reply with zero [[AM-SLOT]] blocks in Simultaneous mode reports ej_94 clearly.
      await pipeline.interceptRequest(
        [{ role: "user", content: "Another turn." }],
        { chatId: CHAT_ID, generationId: "g-miss", generationType: "normal", isDryRun: false, userId: "user-1" } as never,
      );
      fx.setMessages([
        { id: "u1", content: "Hello.", is_user: true },
        { id: "m-miss", content: STORY },
      ]);
      await pipeline.handleGenerationEnded({ generationId: "g-miss", chatId: CHAT_ID, messageId: "m-miss", content: STORY, generationType: "normal" });
      await waitFor(() => finishedEvents().some((f) => f.messageKey === "illustration:m-miss@0"), 5000);
      const missDone = finishedEvents().find((f) => f.messageKey === "illustration:m-miss@0")!;
      expect(missDone.result).toBe("failed");
      expect(missDone.error?.message).toContain("No completed simultaneous chat analysis");
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 12000);

  test("V5 identity check repairs an unverified spelling before AM saves and renders the new profile", async () => {
    setEngineEnv(seededEnv(51));
    const fx = createPipelineFixture({
      config: {
        image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
        novelai: { analysisProfile: "v5-hybrid", artDirection: true, artDirectionIdentity: true },
        runtime: { generationAutoRetryCount: 0 },
      },
    });
    const tag = "hana (re:zero)";
    fx.services.imageBytes.suggestNovelAITags = async () => ["hana (other)", tag];
    fx.llmReplies.push((request: LlmCompleteRequest) => {
      const scripted = JSON.parse(scriptedFreeCharacterAnalyzer(request));
      scripted.generated_actor_proposals[0].profile.basePromptGroups["identity.character_tag"] = ["unverified spelling"];
      return scripted;
    }, { cast: [{ id: 1, name: "Hana", tag: "hana (re:zero)", series: "re:zero" }] });
    const { pipeline } = createPipelineModule(fx.services);
    try {
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.result).toBe("completed");
      expect(fx.llmRequests.map((r) => r.purpose)).toContain("character-identification");
      const doc = fx.documents.get("char-1")!;
      const form = doc.characterPrompt.characterForms[doc.customCharacters[0]!.id]!.forms[0]!;
      expect(form.basePromptGroups["identity.character_tag"]).toEqual([tag]);
      expect(form.basePromptGroups["hair.color"]).toEqual(["red hair"]);
      expect(fx.imageRequests[0]!.novelai?.characters?.[0]?.prompt).toContain(tag);
      expect(fx.imageRequests).toHaveLength(1);
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 30000);

  test.each(["single", "split"])("separate Comic analysis directs panels and verifies once before saving to History (%s)", async (mode) => {
    const split = mode === "split";
    const count = split ? 2 : 1;
    setEngineEnv(seededEnv(51));
    const fx = createPipelineFixture({
      config: {
        image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
        novelai: { analysisProfile: "v5-hybrid", artDirection: true, artDirectionIdentity: true, artDirectionRefine: true },
        runtime: { generationAutoRetryCount: 0 },
      },
      chatImageGeneration: {
        countPolicy: fixedCountPolicy(count),
        ...(split && { analysisMode: "split" as const, splitAnalysis: { totalCount: count, batchSize: 1 } }),
      },
    });
    await atelierServiceOf(fx.services).selectGuideline({ kind: "scene", id: "default-comic" });
    const tag = "hana (re:zero)";
    const light = "A low angle catches the glint of sunlight on her fingers.";
    fx.services.imageBytes.suggestNovelAITags = async () => [tag];
    const reply = (request: LlmCompleteRequest) => {
      const data = JSON.parse(String(request.messages.at(-1)!.content));
      const page = structuredClone(inputs.responses.comic.illustrations[0]!);
      page.actor_roster[0]!.candidateKey = "free_1";
      page.actor_roster[1]!.candidateKey = data.active_persona_candidate_key;
      page.frame_placement.comicPanels[0]!.instruction = light;
      if (data.analysis_stage === "detail") {
        delete page.actor_detail[1]!.outfit; // The initial plan inherits one outfit across both appearances.
        page.slot_number = data.assigned_slots[0];
        page.actor_roster = data.locked_plan.illustrations[0].actor_roster;
        return { illustrations: [page] };
      }
      const hana = hanaProposal();
      Object.assign(hana.profile.basePromptGroups, { "identity.character_tag": ["unverified spelling"] });
      const generated_actor_proposals = [hana];
      if (!split) return { generated_actor_proposals, illustrations: [page] };
      const occurrences = page.actor_detail.map(({ actorId, placementIndex }) => ({ actorId, placementIndex }));
      return { generated_actor_proposals, illustrations: [0, 1].map((slot_number) => ({
        slot_number, actor_roster: page.actor_roster, occurrences, scene_intent: light, temporal_state: "", state_constraints: [],
      })) };
    };
    fx.llmReplies.push(reply, { cast: [{ id: 1, name: "Hana", tag, series: "re:zero" }] });
    if (split) fx.llmReplies.push(reply, reply);
    const { pipeline } = createPipelineModule(fx.services);
    try {
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 10000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(finished(fx)[0]!.result).toBe("completed");
      const specification = JSON.stringify(fx.llmRequests[0]!.messages);
      expect(specification).toContain(split ? "Plan each comic page" : "Comic page direction");
      if (split) for (const request of fx.llmRequests.slice(2)) expect(JSON.stringify(request.messages)).toContain("Comic page direction");
      expect(specification).not.toContain("art_direction");
      expect(fx.llmRequests).toHaveLength(split ? 4 : 2);
      expect(fx.llmRequests[1]!.purpose).toBe("character-identification");
      expect(fx.imageRequests).toHaveLength(count);
      const history = fx.json.get("chats/chat-1/pipeline.json") as {
        records: Record<string, { positivePrompt: string; characters: { prompt: string }[] }>;
      };
      const records = Object.values(history.records);
      expect(records).toHaveLength(count);
      for (const [i, request] of fx.imageRequests.entries()) {
        expect(request.prompt).toContain(light);
        const cast = request.novelai!.characters!;
        expect(cast.map((c) => c.prompt.includes(tag))).toEqual([true, true, false]);
        expect(records[i]!.positivePrompt).toBe(request.prompt);
        expect(records[i]!.characters.map((c) => c.prompt)).toEqual(cast.map((c) => c.prompt));
      }
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 15000);

  test("V5 free character generation persists the generated character into the character document", async () => {
    setEngineEnv(seededEnv(5));
    try {
      const fx = createPipelineFixture({
        config: {
          image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
          novelai: { analysisProfile: "v5-hybrid" },
          runtime: { generationAutoRetryCount: 0 },
        },
      });
      fx.llmReplies.push((request: LlmCompleteRequest) => scriptedFreeCharacterAnalyzer(request));
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(finished(fx)[0]!.result).toBe("completed");
      expect(JSON.stringify(fx.llmRequests[0]!.messages)).toContain("generated_actor_proposals");
      const doc = fx.documents.get("char-1")!;
      expect(doc.customCharacters.map((c) => [c.title, c.origin])).toEqual([["Hana", "ai-auto"]]);
      const forms = doc.characterPrompt.characterForms[doc.customCharacters[0]!.id]!;
      expect(forms.forms[0]!.outfits[0]!.top).toBe("grey blazer, white blouse");
      expect(fx.imageRequests[0]!.novelai?.characters?.[0]?.prompt).toContain("red hair");
      expect(fx.events.some((e) => e.event === "document.changed")).toBe(true);
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test.each(["v5", "disabled", "comfyui"])("reference dispatch follows the registered form and provider opt-in (%s)", async (mode) => {
    setEngineEnv(seededEnv(17));
    const form = { id: "form_default", label: "Default", gender: "male", humanlike: true, outfits: [],
      basePromptGroups: { "hair.color": ["blue hair"] },
      reference: { enabled: true, defaultAsset: { key: "test-ref", name: "blue.png", ext: "png" } } };
    const fx = createPipelineFixture({ config: {
      image: { provider: mode === "comfyui" ? "comfyui" : "novelai", model: mode === "comfyui" ? "anima" : "nai-diffusion-5-full", connectionId: "img-1" },
      novelai: { v5ReferenceEnabled: mode === "v5", v5ReferenceType: "character", v5ReferenceStrength: 2.25, characterReferencePreferSameOutfit: true },
      runtime: { generationAutoRetryCount: 0, comfyuiCharacterReferenceEnabled: true },
      characterPrompt: { personaSettings: { selectedPersonaKey: "", sourceScopes: {}, profiles: {
        "persona-1": { forms: { defaultFormId: "form_default", forms: [form] } },
      } } },
    } });
    const reads: string[] = [];
    fx.services.imageBytes.getAsset = async (asset) => {
      reads.push(asset.key);
      return { data: "QUJD", mimeType: "image/png" };
    };
    fx.llmReplies.push((request: LlmCompleteRequest) => scriptedV5Analyzer(request));
    const { pipeline } = createPipelineModule(fx.services);
    try {
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(reads).toEqual(mode === "disabled" ? [] : ["test-ref"]);
      const request = fx.imageRequests[0]!;
      if (mode === "v5") expect(request.novelai?.characterReferences?.[0]).toMatchObject({
        data: "QUJD", strength: 2.25, type: "character", preferSameOutfit: true,
      });
      else expect(request.novelai?.characterReferences).toBeUndefined();
      if (mode === "comfyui") expect(request.comfy?.sourceImage?.data).toBe("QUJD");
      else expect(request.comfy).toBeUndefined();
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  });

  test("chest other and the typed other-tags order reach the generated prompt through the engine compile", async () => {
    setEngineEnv(seededEnv(9));
    try {
      const basePromptGroups = {
        "hair.color": ["black hair"],
        "body.skin": ["dark skin"],
        "body.breast_size": ["large breasts"],
        "body.breast_other": ["cleavage"],
        "marks.distinctive": ["mole under eye"],
        custom: ["scar"],
        // Typed order of the "other" tags (AM 0.9.90 otherOrder): the custom tag first, then the skin and the mark.
        otherOrder: ["scar", "dark skin", "mole under eye"],
      };
      const form = { id: "form_default", label: "Default", gender: "female", humanlike: true, basePromptGroups, outfits: [] };
      const fx = createPipelineFixture({
        config: {
          image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
          novelai: { analysisProfile: "v5-hybrid" },
          runtime: { generationAutoRetryCount: 0 },
          characterPrompt: { personaSettings: { selectedPersonaKey: "", sourceScopes: {}, profiles: { "persona-1": { forms: { defaultFormId: "form_default", forms: [form] } } } } },
        },
      });
      fx.llmReplies.push((request: LlmCompleteRequest) => scriptedV5Analyzer(request));
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      const prompt = fx.imageRequests[0]!.novelai?.characters?.[0]?.prompt ?? "";
      // Same as the AM 0.9.90 compile (p120 `Mc` 20961, checked against the slice): the "other" tags fill their own slots in the typed order, the chest
      // size and chest other stay in place right after each other.
      expect(prompt).toContain("black hair, scar, large breasts, cleavage, dark skin, mole under eye");
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test("the split observer sees exactly the queued projections and never charges for solo frames", async () => {
    setEngineEnv(seededEnv(55));
    const fx = createPipelineFixture({
      config: {
        image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
        novelai: { analysisProfile: "v5-hybrid", artDirection: true, artDirectionRefine: true },
        runtime: { generationAutoRetryCount: 0 },
      },
    });
    await fx.services.storage.saveChatImageGenerationSettings({
      ...await fx.services.storage.loadChatImageGenerationSettings(),
      analysisMode: "split", splitAnalysis: { totalCount: 2, batchSize: 1 }, countPolicy: fixedCountPolicy(2),
    });
    const seen: number[] = [];
    const captions = ["A hand reaches through the gate.", "A sleeve catches on the latch."];
    const { createEnginePort } = await import("./engine-port.js");
    const engine = createEnginePort(fx.services);
    const run = engine.run.bind(engine);
    engine.run = (input, context, config) => {
      const observe = input.onSplitItemReady;
      if (typeof observe !== "function") throw new Error("Missing split observer");
      return run({
        ...input,
        onSplitItemReady(item: { decision: { slot_number: number }; promptView: { characters: unknown[] } }, session: AbortSignal, batch: AbortSignal) {
          if (!session.aborted && !batch.aborted && item.promptView.characters.length === 1) seen.push(item.decision.slot_number);
          observe(item, session, batch);
        },
      }, context, config);
    };
    const reply = (request: LlmCompleteRequest) => {
      const content = request.messages.at(-1)!.content;
      const text = typeof content === "string" ? content : content.map((p) => p.type === "text" ? p.text : "").join("");
      const json = JSON.parse(text.slice(text.indexOf("{")));
      if (json.analysis_stage === "initial") return JSON.stringify({ illustrations: [0, 1].map((slot_number) => ({
        slot_number, actor_roster: [{ actorId: "actor_1", candidateKey: json.active_persona_candidate_key }],
        scene_intent: captions[slot_number], temporal_state: "", state_constraints: [],
        occurrences: [{ actorId: "actor_1", placementIndex: 0 }],
      })) });
      const original = JSON.parse(scriptedV5Analyzer(request));
      const shot = original.illustrations[0];
      shot.art_direction = { focus: ["school gate"], tags: ["close-up"], caption: captions[shot.slot_number] };
      return JSON.stringify(original);
    };
    fx.llmReplies.push(reply, reply, reply);
    const { pipeline } = createPipelineModule(fx.services, undefined, { engine });
    try {
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect([...seen].sort()).toEqual([0, 1]);
      expect(fx.llmRequests).toHaveLength(3);
      expect(fx.imageRequests).toHaveLength(2);
      for (const [i, slot] of seen.entries()) expect(fx.imageRequests[i]!.prompt).toContain(captions[slot]!);
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 30000);

  test("NovelAI art direction uses one native planner call, renders its chosen shot and saves the same request", async () => {
    setEngineEnv(seededEnv(9));
    const fx = createPipelineFixture({
      config: {
        image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
        novelai: { analysisProfile: "v5-hybrid", artDirection: true, artDirectionRefine: true },
        runtime: { generationAutoRetryCount: 0 },
      },
    });
    const caption = "A red sleeve breaks the long reflection in the puddle.";
    fx.llmReplies.push((request: LlmCompleteRequest) => {
      const original = JSON.parse(scriptedV5Analyzer(request));
      original.illustrations[0].art_direction = { focus: ["red sleeve"], tags: ["from below"], caption };
      return JSON.stringify(original);
    });
    const { pipeline } = createPipelineModule(fx.services);
    try {
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.result).toBe("completed");
      expect(fx.llmRequests).toHaveLength(1);
      expect(JSON.stringify(fx.llmRequests[0]!.messages)).toContain("art_direction");
      expect(fx.imageRequests).toHaveLength(1);
      const request = fx.imageRequests[0]!;
      expect(request.prompt).toContain("1.4::red sleeve::");
      expect(request.prompt).toContain(caption);
      const { records } = fx.json.get("chats/chat-1/pipeline.json") as { records: Record<string, { positivePrompt: string }> };
      expect(Object.values(records)[0]?.positivePrompt).toBe(request.prompt);
      expect(fx.chatData.get(CHAT_ID)!.store.messages["m1@0"]!.generations[0]!.continuity).toBeDefined();
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 30000);

  test("V5 profile: scene graph analyzer -> NovelAI V5 request -> History + V5 continuity", async () => {
    setEngineEnv(seededEnv(9));
    try {
      const fx = createPipelineFixture({
        config: {
          image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
          novelai: { analysisProfile: "v5-hybrid" },
          runtime: { generationAutoRetryCount: 0 },
        },
      });
      fx.llmReplies.push((request: LlmCompleteRequest) => scriptedV5Analyzer(request));
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(finished(fx)[0]!.result).toBe("completed");
      expect(fx.imageRequests.length).toBe(1);
      expect(fx.imageRequests[0]!.width).toBe(1216);
      expect(JSON.stringify(fx.llmRequests[0]!.messages)).not.toContain("art_direction");
      const doc = fx.chatData.get(CHAT_ID)!;
      expect(doc.plans["illustration:m1@0"]!.status).toBe("complete");
      expect(doc.store.messages["m1@0"]!.generations[0]!.continuity).toBeDefined();
      expect(fx.message("m1").content).toContain("fake-image-1");
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test("Asset Maid 0.9.93.2 sends freeform as text on Vertex and other connections", async () => {
    const freeformOf = async (target: { provider: string; model: string } | Error) => {
      setEngineEnv(seededEnv(9));
      try {
        const fx = createPipelineFixture({
          config: { image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" }, novelai: { analysisProfile: "v5-hybrid" }, runtime: { generationAutoRetryCount: 0 } },
        });
        fx.services.llm.analyzerTarget = async () => {
          if (target instanceof Error) throw target;
          return target;
        };
        fx.llmReplies.push((request: LlmCompleteRequest) => scriptedV5Analyzer(request));
        const { pipeline } = createPipelineModule(fx.services);
        await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
        await waitFor(() => finished(fx).length > 0, 20000);
        expect(finished(fx)[0]!.result).toBe("completed");
        const last = fx.llmRequests[0]!.messages[fx.llmRequests[0]!.messages.length - 1]!;
        const text = typeof last.content === "string" ? last.content : last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        pipeline.dispose();
        return JSON.parse(text.slice(text.indexOf("{"))).response_contract.analysis_policy.freeform as unknown;
      } finally {
        setEngineEnv(null);
      }
    };
    expect(typeof (await freeformOf({ provider: "google_vertex", model: "gemini-4-argon" }))).toBe("string");
    expect(typeof (await freeformOf({ provider: "google_vertex", model: "gemini-4-carbon" }))).toBe("string");
    expect(typeof (await freeformOf({ provider: "openrouter", model: "google/gemini-4-argon" }))).toBe("string");
    expect(typeof (await freeformOf(new Error("connection unreadable")))).toBe("string");
  }, 90000);

  test("Maid Atelier: a non-default active preset and a user directing guideline change the analyzer request; the AI selection history is kept", async () => {
    setEngineEnv(seededEnv(9));
    try {
      const fx = createPipelineFixture({
        config: {
          image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
          novelai: { analysisProfile: "v5-hybrid" },
          runtime: { generationAutoRetryCount: 0 },
        },
      });
      const atelier = atelierServiceOf(fx.services);
      const preset = JSON.stringify({
        format: PRESET_FORMAT,
        title: "Weather pack",
        content: { definitions: [{ id: "custom.weather", description: "Zebra weather marker", scope: ["scene"], order: 900, options: [{ id: "drizzle", description: "light rain", prompt: "drizzle" }] }] },
      });
      const state = await atelier.getState();
      const imported = await atelier.importDocument({ baseRevision: state.revision, fileName: "weather.json", json: preset });
      const { id } = await atelier.createGuideline({ kind: "scene" });
      await atelier.saveGuidelines({ kind: "scene", edits: [
        { id, field: "name", before: "New guideline", value: "Rooftop" },
        { id, field: "instruction", before: "", value: "Quokka guideline: frame every scene from a rooftop." },
      ] });
      await atelier.selectGuideline({ kind: "scene", id });
      expect((await atelier.getState()).catalog.activeId).toBe(imported.id);

      const requests: string[] = [];
      fx.llmReplies.push((request: LlmCompleteRequest) => {
        requests.push(request.messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join(""))).join(" "));
        return scriptedV5Analyzer(request);
      });
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(finished(fx)[0]!.result).toBe("completed");
      expect(requests.length).toBe(1);
      // The preset's own tag group is offered in the analyzer catalog; the selected guideline is the custom instruction.
      expect(requests[0]).toMatch(/custom\.weather[\\"]*,[\\"]*options[\\"]*:\[[\\"]*drizzle/u);
      expect(requests[0]).toContain("Quokka guideline: frame every scene from a rooftop.");

      // AI selection history: stored with the generation record and summarized for the zoom viewer.
      const sidecar = fx.json.get("chats/chat-1/pipeline.json") as { records: Record<string, { analysis?: { profile: string; record: unknown } }> };
      const [entryId, record] = Object.entries(sidecar.records)[0]!;
      expect(record.analysis?.profile).toBe("v5-hybrid");
      expect(record.analysis?.record).toBeTruthy();
      const slotId = Object.values(fx.chatData.get(CHAT_ID)!.history.entriesById).find((e) => e.entryId === entryId)!.slotId;
      const zoom = await pipeline.getZoomDetails(CHAT_ID, slotId, entryId);
      expect(zoom.selectionSummary?.status).toBe("ready");
      expect(zoom.selectionSummary!.sections.map((s) => s.title)).toContain("Scene");
      expect(JSON.stringify(zoom.selectionSummary)).not.toMatch(/[가-힣]/u);
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test.each(["direct", "disabled", "unavailable"])("Anima final pass matches the original gap, persists the sent prompt and falls back safely (%s)", async mode => {
    setEngineEnv(seededEnv(20));
    const fx = createPipelineFixture();
    Object.assign(fx.config.value.image, { provider: "comfyui", model: "anima", comfyuiWorkflowId: "anima-flow" });
    Object.assign(fx.config.value.jevConnection, { autoDirection: true, cinematicAnima: mode !== "disabled" });
    Object.assign(fx.config.value.characterPrompt.charxGenerationDefaults, {
      animaPositivePrompt: "anime screencap", animaNegativePrompt: "watermark", fixedPositivePrompt: "cel shading",
    });
    (fx.services.host as any).decisions = {
      evaluate: async () => ({ answers: { beat_0: { type: "choice", choice: "confrontation" }, beat_1: { type: "choice", choice: "impact" } } }),
    };
    const storage = fx.services.storage;
    await storage.saveChatImageGenerationSettings({ ...await storage.loadChatImageGenerationSettings(), countPolicy: fixedCountPolicy(2) });
    fx.llmReplies.push((req: LlmCompleteRequest) => {
      const result = JSON.parse(scriptedV5Analyzer(req));
      result.illustrations.unshift({ ...result.illustrations[0], slot_number: 1 });
      return JSON.stringify(result);
    });
    fx.llmReplies.push(mode === "unavailable" ? new Error("provider busy") : {
      0: { view: "missing fields" },
      1: { view: "close-up", cast: "cropped sleeve", environment: "morning", objects: "pleated fabric",
        actor: "hand grip", camera: "A cuff crosses the foreground.", location: "", pose: "Fingers bunch the fabric." },
    });
    const { pipeline } = createPipelineModule(fx.services);
    try {
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(fx.llmRequests).toHaveLength(mode === "disabled" ? 1 : 2);
      expect(fx.imageRequests).toHaveLength(2);
      expect(fx.imageRequests[0]!.prompt).toContain("kazehaya shouta");
      const last = fx.imageRequests[1]!;
      if (mode === "direct") {
        const shots = JSON.parse(String(fx.llmRequests[1]!.messages.at(-1)!.content)).shots;
        expect(shots.map((s: { id: string }) => s.id)).toEqual(["0", "1"]);
        expect(shots[1].moment).toContain("grabbing his sleeve");
        expect(shots[0].instruction).toContain("opposite sides");
        expect(shots[1].instruction).toContain("two touching surfaces");
        expect(last.prompt).toContain("Fingers bunch the fabric");
        expect(last.prompt).toContain("anime screencap");
        expect(last.prompt).toContain("cel shading");
        expect(last.prompt).not.toContain("kazehaya shouta");
        expect(last.negativePrompt).toContain("watermark");
        const data = fx.json.get("chats/chat-1/pipeline.json") as { records: Record<string, { positivePrompt: string }> };
        expect(Object.values(data.records).map(r => r.positivePrompt)).toContain(last.prompt);
      } else expect(last.prompt).toContain("kazehaya shouta");
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 30000);

  test("scene maps follow their original slot through dispatch, zoom and optional regeneration", async () => {
    setEngineEnv(seededEnv(20));
    const fx = createPipelineFixture();
    Object.assign(fx.config.value.image, { provider: "comfyui", model: "anima", connectionId: "scene-connection", comfyuiWorkflowId: "mapped" });
    fx.config.value.runtime.comfyuiCharacterReferenceEnabled = true;
    Object.assign(fx.config.value.jevConnection, { autoDirection: true, layoutByBeat: { impact: "firm" } });
    const resolve = fx.services.images.resolveTarget.bind(fx.services.images);
    fx.services.images.resolveTarget = async overrides => ({ ...await resolve(overrides), sceneLayoutEnabled: true, previewSize: { width: 1024, height: 576 } });
    const generate = fx.services.images.generate.bind(fx.services.images);
    fx.services.images.generate = async (request, options) => ({ ...await generate(request, options), sceneLayout: request.comfy?.sceneLayout });
    (fx.services.host as any).decisions = {
      evaluate: async () => ({ answers: { beat_0: { type: "choice", choice: "everyday" }, beat_1: { type: "choice", choice: "impact" } } }),
    };
    const storage = fx.services.storage;
    await storage.saveChatImageGenerationSettings({ ...await storage.loadChatImageGenerationSettings(), countPolicy: fixedCountPolicy(2) });
    fx.llmReplies.push((req: LlmCompleteRequest) => {
      const result = JSON.parse(scriptedV5Analyzer(req));
      result.illustrations.unshift({ ...result.illustrations[0], slot_number: 1 });
      return JSON.stringify(result);
    });
    const frame = { view: "close-up", cast: "cropped sleeve", environment: "morning", objects: "pleated fabric",
      actor: "hand grip", camera: "A cuff crosses the foreground.", location: "", pose: "Fingers bunch the fabric." };
    const drawing = { vp: [510, 222], regions: [
      { label: "hand", head: null, shapes: [["s", 22, "M100 410 L310 300"]] },
      { label: "cuff", head: null, shapes: ["M310 275 L340 285 L310 330 Z"] },
    ], contacts: [[0, 1, 310, 300, "hand grips cuff"] as [number, number, number, number, string]] };
    fx.llmReplies.push({
      0: { ...frame, layout: { ...drawing, contacts: [[0, 1, 600, 440, "impossible"]] } },
      1: { ...frame, layout: drawing },
    });
    const { pipeline } = createPipelineModule(fx.services);
    try {
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(fx.llmRequests).toHaveLength(2);
      expect(String(fx.llmRequests[1]!.messages[0]!.content)).toContain("SVG");
      expect(fx.imageRequests).toHaveLength(2);
      const a = fx.imageRequests[0]!, b = fx.imageRequests[1]!;
      expect(a.prompt).toBe(b.prompt);
      expect(a.comfy?.sceneLayout).toBeUndefined();
      expect(b.comfy?.sceneLayout?.strength).toBe(1.25);
      expect(b.comfy?.sceneLayout?.contacts).toEqual(drawing.contacts);
      expect(b.prompt).not.toContain("M310");
      const data = fx.json.get("chats/chat-1/pipeline.json") as { records: Record<string, { messageKey: string; slotId: string; entryId: string; sceneLayout?: unknown }> };
      const record = Object.values(data.records).find(r => r.sceneLayout)!;
      const zoom = await pipeline.getZoomDetails(CHAT_ID, record.slotId, record.entryId);
      expect(zoom.sceneLayout).toEqual(b.comfy?.sceneLayout);
      expect(zoom.sceneLayoutAvailable).toBe(true);
      const source = { data: "c25hcA==", mimeType: "image/png" };
      const reads: string[] = [];
      fx.services.imageBytes.getAsset = async asset => { reads.push(asset.key); return source; };
      Object.assign(record, { sceneReference: { connectionId: "scene-connection", workflowId: "mapped", role: "character",
        asset: { name: "snap", key: "ch-ref", extension: "png" } } });
      for (const [use, refs, sameConnection] of [[true, true, true], [false, true, true], [true, false, true], [true, true, false]] as const) {
        fx.config.value.runtime.comfyuiCharacterReferenceEnabled = refs;
        fx.config.value.image.connectionId = sameConnection ? "scene-connection" : "another";
        const count = finished(fx).length;
        await pipeline.regenerateSlot({ chatId: CHAT_ID, messageKey: record.messageKey, slotId: record.slotId,
          entryId: record.entryId, overrides: { useSceneLayout: use } });
        await waitFor(() => finished(fx).length > count, 6000);
        expect(finished(fx).at(-1)!.error).toBeUndefined();
        expect(fx.imageRequests.at(-1)!.comfy?.sceneLayout).toEqual(use ? zoom.sceneLayout : undefined);
        expect(fx.imageRequests.at(-1)!.comfy?.sourceImage).toEqual(refs && sameConnection ? source : undefined);
      }
      expect(reads).toEqual(["ch-ref", "ch-ref"]);
      const edited = { ...zoom.sceneLayout!, strength: 0.64, vp: [540,234] as [number,number] };
      const count = finished(fx).length;
      await pipeline.regenerateSlot({ chatId: CHAT_ID, messageKey: record.messageKey, slotId: record.slotId,
        entryId: record.entryId, overrides: { sceneLayoutEdit: { entryId: record.entryId, scene: edited } } });
      await waitFor(() => finished(fx).length > count, 6000);
      expect(finished(fx).at(-1)!.error).toBeUndefined();
      expect(fx.imageRequests.at(-1)!.comfy?.sceneLayout).toEqual(edited);
      expect((await pipeline.getZoomDetails(CHAT_ID, record.slotId, record.entryId)).sceneLayout).toEqual(zoom.sceneLayout);
      const sent = fx.imageRequests.length;
      await pipeline.regenerateSlot({ chatId: CHAT_ID, messageKey: record.messageKey, slotId: record.slotId,
        entryId: record.entryId, overrides: { sceneLayoutEdit: { entryId: "wrong-entry", scene: edited } } });
      await waitFor(() => finished(fx).length > count + 1, 6000);
      expect(finished(fx).at(-1)!.error?.message).toContain("no longer matches the selected image");
      expect(fx.imageRequests).toHaveLength(sent);
      expect(fx.llmRequests).toHaveLength(2);
    } finally {
      pipeline.dispose();
      setEngineEnv(null);
    }
  }, 30000);

  test.each(["novelai", "comfyui"])("JEV directs each gap and previews stream before the history bake (%s)", async (provider) => {
    setEngineEnv(seededEnv(18));
    try {
      const fx = createPipelineFixture();
      if (provider === "comfyui") Object.assign(fx.config.value.image, { provider, model: "anima", comfyuiWorkflowId: "anima-flow" });
      if (provider === "comfyui") {
        const resolve = fx.services.images.resolveTarget.bind(fx.services.images);
        fx.services.images.resolveTarget = async overrides => ({ ...await resolve(overrides), previewSize: { width: 1024, height: 576 } });
      }
      const atelier = atelierServiceOf(fx.services);
      const { id } = await atelier.createGuideline({ kind: "scene" });
      await atelier.saveGuidelines({ kind: "scene", edits: [{ id, field: "instruction", before: "", value: "Track the movement through a window." }] });
      await atelier.setSystems({ systems: { [id]: {
        options: [{ id: "tilt", title: "Tilt", default: false }], values: { tilt: true },
        rules: [
          { id: "tilt-on", condition: { direction: id, option: "tilt", equals: true },
            effect: { kind: "path", action: "add", path: "scene.group.camera.view", value: ["dutch_angle"] } },
          { id: "tilt-off", condition: { direction: id, option: "tilt", equals: false },
            effect: { kind: "path", action: "add", path: "scene.group.camera.view", value: ["from_below"] } },
        ],
      } } });
      const manual = (await atelier.getState()).directionMenu.selected;
      Object.assign(fx.config.value.jevConnection, { autoDirection: true, beatGuidelines: { action: id }, connectionId: "decision1" });
      const storage = fx.services.storage;
      await storage.saveChatImageGenerationSettings({ ...await storage.loadChatImageGenerationSettings(), countPolicy: fixedCountPolicy(2) });
      const calls: string[] = [];
      (fx.services.host as any).decisions = {
        async evaluate(input: { connection_id: string; state: string }) {
          const moments = JSON.parse(input.state);
          expect(moments.beat_0).toContain("school gate");
          expect(moments.beat_0).not.toContain("grabbing his sleeve");
          expect(moments.beat_1).toContain("grabbing his sleeve");
          calls.push(input.connection_id);
          return { answers: { beat_0: { type: "choice", choice: "everyday" }, beat_1: { type: "choice", choice: "action" } } };
        },
      };
      fx.llmReplies.push((req: LlmCompleteRequest) => {
        const result = JSON.parse(scriptedV5Analyzer(req));
        result.illustrations.push({ ...result.illustrations[0], slot_number: 1 });
        return JSON.stringify(result);
      });
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(calls).toEqual(["decision1"]);
      expect(fx.imageRequests).toHaveLength(2);
      if (provider === "comfyui") expect(fx.imageRequests[0]?.comfy?.workflowId).toBe("anima-flow");
      expect(fx.imageRequests[0]!.prompt).not.toContain("dutch angle");
      expect(fx.imageRequests[1]!.prompt).toContain("dutch angle");
      expect(fx.imageRequests[1]!.prompt).not.toContain("from below");
      const text = JSON.stringify(fx.llmRequests[0]);
      expect(text.includes("For slot_number 0 only: Catch an unposed")).toBe(true);
      expect(text.includes("For slot_number 1 only: Track the movement")).toBe(true);
      expect((await atelier.getState()).directionMenu.selected).toBe(manual);
      const progress = fx.events.filter((e) => e.event === "generation.progress").map((e) => e.payload as GenerationJobSnapshot);
      const frames = progress.flatMap((j) => j.previews ? [j.previews] : []);
      if (provider === "comfyui") expect(frames[0]?.map(p => [p.width, p.height])).toEqual([[1024, 576], [1024, 576]]);
      expect(frames[0]?.map((p) => p.imageId)).toEqual([undefined, undefined]);
      expect(frames[0]?.[0]?.width).toBeGreaterThan(frames[0]![0]!.height);
      expect(frames.some((f) => f.filter((p) => p.imageId).length === 1)).toBe(true);
      expect(frames.at(-1)?.filter((p) => p.imageId)).toHaveLength(2);
      expect(progress.at(-1)?.previews).toBeUndefined();
      expect(cleanMessageContent(fx.message("m1").content)).toBe(STORY);

      // Active history, including a camera cue, follows into the next message. Do not leak the old prompt.
      const records = (fx.json.get("chats/chat-1/pipeline.json") as { records: Record<string, { positivePrompt: string }> }).records;
      Object.values(records)[0]!.positivePrompt = "low angle, unshared prompt token";
      fx.setMessages([{ id: "m1", content: fx.message("m1").content }, { id: "m2", content: STORY }]);
      await storage.saveChatImageGenerationSettings({ ...await storage.loadChatImageGenerationSettings(), countPolicy: fixedCountPolicy(1) });
      fx.llmReplies.push(scriptedV5Analyzer);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m2", generationType: "normal" });
      await waitFor(() => finished(fx).length > 1, 20000);
      expect(finished(fx)[1]!.error).toBeUndefined();
      const next = JSON.stringify(fx.llmRequests.filter(r => r.purpose !== "anima-direction").at(-1));
      expect(next.includes("Recent frames oldest first")).toBe(true);
      expect(next.includes("low angle")).toBe(true);
      expect(next.includes("unshared prompt token")).toBe(false);
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test.each(["novelai", "comfyui", "split", "retry"])("V6 applies the POV system rules only to the chosen beat (%s)", async (mode) => {
    const split = mode === "split" || mode === "retry";
    const provider = split ? "novelai" : mode;
    setEngineEnv(seededEnv(31));
    try {
      const fx = createPipelineFixture();
      Object.assign(fx.config.value.image, { provider, model: provider === "comfyui" ? "anima" : "nai-diffusion-5-full" });
      fx.config.value.runtime.analysisExecution = { aiCoordinates: true, resolution: null };
      Object.assign(fx.config.value.jevConnection, { autoDirection: true, beatGuidelines: { action: "system-pov" } });
      const storage = fx.services.storage;
      await storage.saveChatImageGenerationSettings({
        ...await storage.loadChatImageGenerationSettings(), countPolicy: fixedCountPolicy(2),
        ...(split ? { analysisMode: "split", splitAnalysis: { totalCount: 2, batchSize: 1 } } as const : {}),
      });
      fx.config.value.runtime.generationAutoRetryCount = 0;
      (fx.services.host as any).decisions = {
        evaluate: async () => ({ answers: { beat_0: { type: "choice", choice: "everyday" }, beat_1: { type: "choice", choice: "action" } } }),
      };
      // Give the analyzer identical camera and actor choices in reverse order. The compiler must apply
      // the POV camera, identity suppression and coordinate rule to slot 1 alone.
      const reply = (req: LlmCompleteRequest) => {
        const content = req.messages.at(-1)!.content;
        const text = typeof content === "string" ? content : content.map((p) => p.type === "text" ? p.text : "").join("");
        const json = JSON.parse(text.slice(text.indexOf("{")));
        if (json.analysis_stage === "initial") {
          return JSON.stringify({ illustrations: [1, 0].map((slot_number) => ({
            slot_number, actor_roster: [{ actorId: "actor_1", candidateKey: json.active_persona_candidate_key }],
            scene_intent: "At school", temporal_state: "", state_constraints: [],
            occurrences: [{ actorId: "actor_1", placementIndex: 0 }],
          })) });
        }
        const result = JSON.parse(scriptedV5Analyzer(req));
        if (split) result.illustrations[0].slot_number = json.assigned_slots[0];
        else result.illustrations.unshift({ ...result.illustrations[0], slot_number: 1 });
        return JSON.stringify(result);
      };
      fx.llmReplies.push(reply, reply, reply);
      if (mode === "retry") fx.imageReplies.push({}, new Error("Image unavailable"));
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      if (mode === "retry") {
        expect(finished(fx)[0]!.result).toBe("failed");
        expect(fx.imageRequests).toHaveLength(2);
        // A retry uses the original snapshot and the cached split plan even after a mapping edit.
        fx.config.value.jevConnection.beatGuidelines = {};
        (fx.services.host as any).decisions = { evaluate: async () => { throw new Error("Unexpected reclassification"); } };
        const retry = await pipeline.retry(finished(fx)[0]!.jobId);
        await waitFor(() => finished(fx, retry.jobId).length > 0, 20000);
      }
      expect(finished(fx).at(-1)!.error).toBeUndefined();
      expect(fx.llmRequests).toHaveLength(split ? 3 : provider === "comfyui" ? 2 : 1);
      if (provider === "comfyui") {
        const pass = fx.llmRequests[1]!;
        expect(pass.purpose).toBe("anima-direction");
        expect(JSON.parse(String(pass.messages.at(-1)!.content)).shots.map((s: { id: string }) => s.id)).toEqual(["0"]);
      }
      const request = JSON.stringify(fx.llmRequests[0]);
      expect(request.includes("Atelier rules ONLY to slot_number 1.")).toBe(true);
      expect(request.includes("Atelier rules ONLY to slot_number 0.")).toBe(false);
      expect(fx.imageRequests).toHaveLength(mode === "retry" ? 3 : 2);
      const plain = fx.imageRequests[0];
      const pov = fx.imageRequests.at(-1)!;
      const visible = (request: typeof plain) => [request.prompt, ...(request.novelai?.characters?.map((c) => c.prompt) ?? [])].join(" ");
      expect(visible(plain)).toContain("kazehaya shouta");
      expect(visible(plain)).not.toContain("pov");
      expect(visible(pov)).toContain("pov hands");
      expect(visible(pov)).not.toContain("kazehaya shouta");
      if (provider === "novelai") {
        expect(plain!.novelai?.useCoords).toBe(true);
        expect(pov!.novelai?.useCoords).toBe(false);
      }
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test("invalid JEV choices fall back to the selected manual direction", async () => {
    setEngineEnv(seededEnv(22));
    try {
      const fx = createPipelineFixture();
      fx.config.value.jevConnection.autoDirection = true;
      const atelier = atelierServiceOf(fx.services);
      const { id } = await atelier.createGuideline({ kind: "scene" });
      await atelier.saveGuidelines({ kind: "scene", edits: [{ id, field: "instruction", before: "", value: "Manual rooftop angle." }] });
      await atelier.selectGuideline({ kind: "scene", id });
      (fx.services.host as any).decisions = { evaluate: async () => ({ answers: { beat_0: { type: "choice", choice: "made up" } } }) };
      fx.llmReplies.push(scriptedV5Analyzer);
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      expect(JSON.stringify(fx.llmRequests[0]).includes("Manual rooftop angle.")).toBe(true);
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test("V5 with JEV roster selection reports its progress on the job snapshot", async () => {
    setEngineEnv(seededEnv(9));
    try {
      const fx = createPipelineFixture({
        config: {
          image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" },
          novelai: { analysisProfile: "v5-hybrid" },
          jevConnection: { connectionId: "dec-1", rosterSelectionDefault: true },
          runtime: { generationAutoRetryCount: 0 },
        },
      });
      // 0.9.93.2 accepts the active persona locally. A registered non-persona
      // candidate is required for a real JEV question and running progress.
      await fx.services.storage.updateCharacterDocument("char-1", (doc) => ({
        ...doc,
        customCharacters: [{ id: "character_alice", title: "Alice", recognitionKeys: ["Alice"], appearanceDescription: "Silver hair" }],
      }));
      (fx.services.host as any).decisions = {
        async evaluate(input: { model?: string; questions?: Record<string, unknown> }) {
          return { model: input.model ?? "jev-latest", answers: Object.fromEntries(Object.keys(input.questions ?? {}).map((k) => [k, { type: "noul", noul: 0.95 }])), latencyMs: 1 };
        },
      };
      fx.llmReplies.push((request: LlmCompleteRequest) => scriptedV5Analyzer(request));
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      expect(finished(fx)[0]!.error).toBeUndefined();
      const statuses = fx.events
        .filter((e) => e.event === "generation.progress")
        .map((e) => (e.payload as { jevSelection?: { status: string } }).jevSelection?.status)
        .filter(Boolean);
      expect(statuses[0]).toBe("running");
      expect(statuses.at(-1)).toBe("completed");
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);

  test("GENERATION_ENDED -> V5 analyzer -> NovelAI V4.5 model request -> History + baked message + continuity", async () => {
    setEngineEnv(seededEnv(7));
    try {
      const fx = createPipelineFixture({
        config: {
          image: { provider: "novelai", model: "nai-diffusion-4-5-full", connectionId: "img-1" },
          // A stored V4.5 analysis profile runs as V5 (AM 0.9.90); the NovelAI V4.5 image model stays usable.
          novelai: { analysisProfile: "v4-5" },
          runtime: { generationAutoRetryCount: 0 },
        },
      });
      fx.llmReplies.push((request: LlmCompleteRequest) => scriptedV5Analyzer(request));
      const { pipeline } = createPipelineModule(fx.services);
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal" });
      await waitFor(() => finished(fx).length > 0, 20000);
      const result = finished(fx)[0]!;
      expect(result.error).toBeUndefined();
      expect(result.result).toBe("completed");

      // analyzer request went through LlmService (JSON mode) with the paragraph slots
      expect(fx.llmRequests.length).toBe(1);
      expect(fx.llmRequests[0]!.purpose).toBe("analyzer");
      // one NovelAI image request through ImageService (engine dispatcher retries -> retries: 0, queued)
      expect(fx.imageRequests.length).toBe(1);
      const img = fx.imageRequests[0]!;
      expect(img.retries).toBe(0);
      expect(img.queue).toBe(true);
      expect(img.purpose).toBe("chat");
      expect(img.ownerChatId).toBe(CHAT_ID);
      expect(img.model).toBe("nai-diffusion-4-5-full");
      expect(img.prompt.length).toBeGreaterThan(10);
      expect(img.novelai?.characters?.length).toBe(1);
      expect(typeof img.seed).toBe("number");

      const doc = fx.chatData.get(CHAT_ID)!;
      const plan = doc.plans["illustration:m1@0"]!;
      expect(plan.status).toBe("complete");
      const entry = Object.values(doc.history.entriesById)[0]!;
      expect(entry.savedPath).toBe("/api/v1/image-gen/results/fake-image-1");
      expect(entry.generationOrigin).toBe("initial");
      // deferred continuity was committed into the store generation of the revision
      const generation = doc.store.messages["m1@0"]!.generations[0]!;
      expect(generation.id).toBe(plan.activeRevisionId);
      expect(generation.continuity).toBeDefined();
      // 0.9.90 checkpoint (`rxt` compact form): scene + modifier refs + participants. The persona has no persistent
      // continuity groups (the 0.9.89 accumulation counters are gone), so the checkpoint stores no character state.
      const continuity = generation.continuity as { scene?: { backgroundTags: string[] }; characters?: object; participants?: { personaKeys?: string[] } };
      expect(continuity.scene?.backgroundTags).toEqual(["school_gate"]);
      expect(continuity.participants?.personaKeys).toEqual(["persona::persona-1"]);
      expect(continuity.characters).toBeUndefined();
      // AM 0.9.90: no accumulated actor state is kept next to the checkpoints.
      expect("actorState" in doc).toBe(false);
      // baked block in the first gap, strip restores the reply
      const content = fx.message("m1").content;
      expect(content).toContain('data-inlay-illustrator-image-id="fake-image-1"');
      expect(cleanMessageContent(content)).toBe(STORY);
      // zoom details from the stored generation record
      const details = await pipeline.getZoomDetails(CHAT_ID, entry.slotId);
      expect(details.generationProvider).toBe("novelai");
      expect(details.positivePrompt).toBe(img.prompt);
      expect(details.coordinateGrid).toBe("v5");

      // Next turn: the analyzer sees the committed visual continuity of the previous message.
      fx.llmReplies.push((request: LlmCompleteRequest) => scriptedV5Analyzer(request));
      const list = fx.fakeHost!.messages.get(CHAT_ID)!;
      const base = list[list.length - 1]!;
      list.push({ ...base, id: "u2", index_in_chat: 2, is_user: true, content: "We walk inside.", swipes: ["We walk inside."], swipe_id: 0 });
      list.push({ ...base, id: "m2", index_in_chat: 3, is_user: false, content: "They enter the hall.\n\nThe bell rings.", swipes: ["They enter the hall.\n\nThe bell rings."], swipe_id: 0 });
      await pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m2", generationType: "normal" });
      await waitFor(() => finished(fx).length > 1, 20000);
      expect(finished(fx)[1]!.result).toBe("completed");
      const second = JSON.stringify(fx.llmRequests[1]!.messages);
      expect(second).toContain("scene_modifier_continuity");
      expect(second).toContain("school_gate");
      pipeline.dispose();
    } finally {
      setEngineEnv(null);
    }
  }, 30000);
});
