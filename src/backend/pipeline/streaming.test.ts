import { describe, expect, test } from "bun:test";
import { setEngineEnv } from "../../engine/index.js";
import { seededEnv } from "../../engine/testing/env.js";
import { fixedCountPolicy, normalizeFormCollection, type GenerationJobSnapshot } from "../../shared/contract/index.js";
import { cleanMessageContent } from "./markup.js";
import { CHAT_ANALYSIS_HIDE_REGEX, createPipelineModule } from "./index.js";
import { CHARACTER_ID, CHAT_ID, createPipelineFixture, finished, STORY, waitFor } from "./testing/fixtures.js";

const start = { chatId: CHAT_ID, generationId: "live-1", generationType: "normal" };
const target = { ...start, targetMessageId: "m1", targetSwipeId: 0 };
const question = { id: "u1", content: "A morning at school.", is_user: true };
const paragraphs = STORY.split("\n\n");
async function setup(count = 2, delayedStart = false, uniform = false, visibility?: "hidden" | "shown") {
  setEngineEnv(seededEnv(171));
  const fx = createPipelineFixture({
    config: { image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" } },
    messages: [question],
    chatImageGeneration: { illustrationSource: "chat", autoGenerationEnabled: true, countPolicy: fixedCountPolicy(count) },
  });
  if (visibility) {
    await fx.services.storage.updateCharacterDocument(CHARACTER_ID, (doc) => ({
      ...doc,
      characterPrompt: { ...doc.characterPrompt, charxSettings: {
        ...doc.characterPrompt.charxSettings,
        overrides: { [CHARACTER_ID]: { nativeAssetVisibility: visibility } },
      } },
    }));
  }
  if (uniform) {
    const alice = "character_12345678-abcd-4321-9abc-123456789abc";
    await fx.services.storage.updateCharacterDocument(CHARACTER_ID, (doc) => ({
      ...doc,
      customCharacters: [{ id: alice, title: "Alice", recognitionKeys: ["Alice"], appearanceDescription: "" }],
      characterPrompt: { ...doc.characterPrompt, characterForms: {
        [alice]: normalizeFormCollection({ defaultFormId: "form_default", forms: [{
          id: "form_default", gender: "female", label: "Default", humanlike: true, basePromptGroups: { "hair.color": ["silver hair"] },
          outfits: [{ id: "outfit_abcdefab-ffbe-4dca-afca-012345678912", name: "Uniform", top: "blue blouse", bottom: "black trousers", legs: "black stockings", feet: "loafers" }],
        }] }),
      } },
    }));
  }
  const { pipeline } = createPipelineModule(fx.services);
  // Lumiverse starts a generation before it assembles the prompt, stages the
  // message, then emits IN_PROGRESS with the target and the swipe index.
  if (!delayedStart) await pipeline.handleHostEvent("GENERATION_STARTED", start);
  const pending = pipeline.interceptRequest(
    [{ role: "user", content: question.content }],
    { chatId: CHAT_ID, generationType: "normal", dryRun: false, userId: "user-1" } as never,
  );
  if (delayedStart) {
    // The host event bus defers listeners. A fast RPC can overtake STARTED.
    await new Promise(resolve => setTimeout(resolve, 8));
    await pipeline.handleHostEvent("GENERATION_STARTED", start);
  }
  const result = await pending as { messages: Array<{ role: string; content: string }>; breakdown: Array<{ messageIndex: number }> };
  const spec = result.messages[result.breakdown[0]!.messageIndex]!.content;
  const catalog = JSON.parse(spec.slice(spec.indexOf('{"analyzer_catalog"'), spec.lastIndexOf("}") + 1));
  const scene = result.messages[result.breakdown[1]!.messageIndex]!.content;
  const overlay = JSON.parse(scene.slice(scene.indexOf("{"), scene.lastIndexOf("}") + 1)).actor_candidate_overlay ?? [];
  const candidates = [...catalog.actor_candidates, ...overlay];
  const key = (uniform ? candidates.find((c) => c.name === "Alice") : candidates[0]).candidateKey;
  const block = (n: number) => {
    const item = {
      actor_roster: [{ actorId: "actor_1", candidateKey: key }],
      interaction: { items: [], modifiers: [], instructions: [] },
      frame_placement: {
        sizeId: n % 2 ? 2 : 1,
        modifiers: [{ id: "scene.rating", options: ["sfw"] }, { id: "scene.environment", options: ["outdoors"] }],
        freeTags: [n % 2 ? "school gate" : "school bag"], instruction: "",
        items: [{ actorId: "actor_1", center: { x: 0.5, y: 0.5 } }],
      },
      actor_detail: [{ actorId: "actor_1", placementIndex: 0, actions: [], modifiers: [{ id: "expression.general", options: ["light_smile"] }], freeTags: [], poseInstruction: "", actionInstruction: n % 2 ? "running" : "waving", objectInstruction: "" }],
      camera: { modifiers: [], instruction: "" },
    };
    return "[[AM-SLOT]]" + JSON.stringify({ illustrations: [item] }) + "[[/AM-SLOT]]";
  };
  const part = (n: number) => (n ? "\n" : "") + paragraphs[n] + "\n\n" + block(n);
  const snapshots = () => fx.events.filter(e => e.event === "generation.progress").map(e => e.payload as GenerationJobSnapshot);
  const latest = () => snapshots().at(-1);
  fx.setMessages([question, { id: "m1", content: "" }]);
  let seq = 0, text = "";
  const stream = async (s: string, overlap = 0) => {
    const payload = { ...start, token: text.slice(text.length - overlap) + s, seq: ++seq, offset: text.length - overlap };
    text += s;
    await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", payload);
    await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", payload);
  };
  const settle = async (body = text) => {
    fx.setMessages([question, { id: "m1", content: body }]);
    // Lumiverse finalizes its staged message through updateMessage before ENDED.
    await pipeline.handleHostEvent("MESSAGE_EDITED", { chatId: CHAT_ID, message: { id: "m1", swipe_id: 0, content: body } });
    await pipeline.handleGenerationEnded({ ...start, messageId: "m1", content: body });
    const result = () => finished(fx).find(f => !f.jobId.startsWith("stream:"));
    await waitFor(() => !!result());
    expect(result()).toMatchObject({ result: "completed" });
    return fx.message("m1").content;
  };
  const dispose = () => { pipeline.dispose(); setEngineEnv(null); };
  return { pipeline, fx, stream, latest, snapshots, part, block, settle, dispose, scripts: fx.displayScripts };
}

describe("Simultaneous illustrations in the Lumiverse event order", () => {
  test("two complete scenes without closing markers stream once each and keep the intervening prose", async () => {
    const h = await setup(2);
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      const open = (n: number) => h.block(n).replace("[[AM-SLOT]]", "[[AM-SLOT]]\n").replace("[[/AM-SLOT]]", "");
      await h.stream(paragraphs[0]! + "\n\n" + open(0));
      expect(h.latest()?.progress.label).toBe("Receiving reply");
      expect(h.fx.imageRequests).toHaveLength(0);
      await h.stream("\n");
      expect(h.fx.imageRequests).toHaveLength(0);
      await h.stream(paragraphs[1]!.slice(0, 1), 6);
      await waitFor(() => h.latest()?.completedSlots === 1);
      const first = h.latest()!.previews![0]!.imageId!;
      await h.stream(paragraphs[1]!.slice(1) + "\n\n" + open(1) + "\n" + paragraphs[2]!);
      await waitFor(() => h.latest()?.completedSlots === 2);
      const ids = h.latest()!.previews!.map(p => p.imageId!);
      expect(ids[0]).toBe(first);
      expect(new Set(ids).size).toBe(2);
      const saved = await h.settle();
      expect(saved).not.toContain("[[AM-");
      expect(cleanMessageContent(saved)).toBe(paragraphs.slice(0, 3).join("\n\n"));
      for (const id of ids) expect(saved).toContain(id);
      expect(h.fx.deletedImageIds).toHaveLength(0);
      expect(h.fx.imageRequests).toHaveLength(2);
      expect(finished(h.fx).filter(e => e.jobId.startsWith("stream:"))).toHaveLength(1);
    } finally { h.dispose(); }
  });

  test("a split closer and an unclosed final scene settle without a speculative duplicate", async () => {
    const h = await setup(2);
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      const wait = h.part(0).replace("[[/AM-SLOT]]", "") + "\r\n";
      await h.stream(wait);
      for (const c of "[[/AM-SLOT]") await h.stream(c);
      expect(h.fx.imageRequests).toHaveLength(0);
      await h.stream("]");
      await waitFor(() => h.latest()?.completedSlots === 1);
      await h.stream(h.part(1).replace("[[/AM-SLOT]]", ""));
      expect(h.fx.imageRequests).toHaveLength(1);
      const saved = await h.settle();
      expect(saved).toContain("fake-image-1");
      expect(saved).toContain("fake-image-2");
      expect(h.fx.imageRequests).toHaveLength(2);
      expect(h.fx.deletedImageIds).toHaveLength(0);
    } finally { h.dispose(); }
  });

  test("a delivery gap waits for intact stored scene data and settles the waiting job", async () => {
    const h = await setup(1);
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      const text = h.part(0).replace("[[/AM-SLOT]]", "") + "\n" + paragraphs[1];
      await h.stream(text.slice(0, 140));
      await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...start, token: text.slice(160), seq: 3, offset: 160 });
      expect(h.latest()?.progress.label).toBe("Waiting for saved reply");
      expect(h.fx.imageRequests).toHaveLength(0);
      const saved = await h.settle(text);
      expect(saved).toContain("fake-image-1");
      expect(saved).toContain(paragraphs[1]!);
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(finished(h.fx).some(e => e.jobId.startsWith("stream:"))).toBe(true);
    } finally { h.dispose(); }
  });

  test("a matching terminal event without a generation ID cannot leave a waiting stream in the active jobs", async () => {
    const h = await setup(1);
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      expect(h.pipeline.listActive(CHAT_ID).some(job => job.phase === "waiting-chat")).toBe(true);
      const content = h.part(0) + "\n" + paragraphs[1];
      h.fx.setMessages([question, { id: "older", content }, { id: "m1", content: "" }]);
      await h.pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "older", generationType: "normal", content });
      expect(h.pipeline.listActive(CHAT_ID).map(job => job.jobId)).toContain("stream:live-1");
      expect(h.fx.imageRequests).toHaveLength(0);
      h.fx.setMessages([question, { id: "m1", content }]);
      await h.pipeline.handleGenerationEnded({ chatId: CHAT_ID, messageId: "m1", generationType: "normal", content });
      await waitFor(() => finished(h.fx).some(job => !job.jobId.startsWith("stream:")));
      expect(h.pipeline.listActive(CHAT_ID).map(job => job.jobId)).not.toContain("stream:live-1");
      expect(finished(h.fx).filter(job => job.jobId === "stream:live-1")).toHaveLength(1);
      expect(h.fx.imageRequests).toHaveLength(1);
    } finally { h.dispose(); }
  });

  for (const targetKnown of [false, true]) {
    test("keep the first result when the final message ID arrives " + (targetKnown ? "before" : "after") + " the preview", async () => {
      const h = await setup(1);
      try {
        if (targetKnown) await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
        await h.stream(h.part(0) + "\n\n" + paragraphs.slice(1).join("\n\n"));
        await waitFor(() => h.latest()?.completedSlots === 1);
        const initial = h.latest()!.previews![0]!;
        const baked = await h.settle();
        expect(baked).toContain(initial.imageId!);
        expect(h.fx.imageRequests).toHaveLength(1);
        const handoff = h.snapshots().filter(s => s.jobId.startsWith("stream:")).at(-1)!;
        expect(handoff.messageKey).toBe("illustration:m1@0");
        expect(handoff.previews![0]!.slotId).toBe("illustration:m1@0:slot:0");
      } finally { h.dispose(); }
    });
  }
  for (const edit of ["card", "prose", "removed line", "split paragraph", "slot replacement"] as const) {
    test("a late message rewrite during Simultaneous commit: " + edit, async () => {
      const h = await setup(2, false, false, "hidden");
      try {
        const asset = '<img src="alice_smile|hall|sparkles">';
        const reply = h.part(0) + h.part(1) + "\n\n" + paragraphs.slice(2).join("\n\n");
        const changed = edit === "card"
          ? reply.replace(paragraphs[1]!, asset + "\n\n" + paragraphs[1]!) + "★■\n\n\n\n<!--[SEED|fixture-123]-->"
          : edit === "prose" ? reply + "\n\nA new sentence."
          : edit === "removed line" ? reply.replace(paragraphs[0]!, "")
          : edit === "split paragraph" ? reply.replace(paragraphs[0]!, paragraphs[0]!.replace(" ", "\n\n"))
          : reply.replace(paragraphs[0]!, "Someone else arrived.");
        await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
        await h.stream(reply);
        await waitFor(() => h.latest()?.completedSlots === 2);
        h.fx.setMessages([question, { id: "m1", content: reply }]);
        const events = h.fx.services.events;
        const emit = events.emit.bind(events);
        let rewritten = false;
        events.emit = (name, value) => {
          emit(name, value);
          const job = value as GenerationJobSnapshot;
          if (!rewritten && name === "generation.progress" && !job.jobId.startsWith("stream:") && job.phase === "generating") {
            rewritten = true;
            h.fx.setMessages([question, { id: "m1", content: changed }]);
          }
        };
        await h.pipeline.handleGenerationEnded({ ...start, messageId: "m1", content: reply });
        const result = () => finished(h.fx).find(f => !f.jobId.startsWith("stream:"));
        await waitFor(() => !!result());
        expect(rewritten).toBe(true);
        expect(result()?.result).toBe(edit === "card" ? "completed" : "cancelled");
        const baked = h.fx.message("m1").content;
        if (edit !== "card") {
          expect(baked).toBe(changed);
          return;
        }
        expect(baked).toContain("fake-image-1");
        expect(baked).toContain("fake-image-2");
        expect(baked).not.toContain(asset);
        expect(cleanMessageContent(baked)).toBe(cleanMessageContent(changed));
        expect(h.fx.imageRequests).toHaveLength(2);
        expect(h.fx.deletedImageIds).toEqual([]);
      } finally { h.dispose(); }
    });
  }

  for (const visibility of ["hidden", "shown"] as const) {
    test("a card publishes late after Inlay, without resurrecting edited prose: " + visibility, async () => {
      const h = await setup(1, false, false, visibility);
      try {
        await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
        const reply = h.part(0) + "\n\n" + paragraphs.slice(1).join("\n\n");
        await h.stream(reply);
        await waitFor(() => h.latest()?.completedSlots === 1);
        const first = await h.settle();
        const edit = async (content: string) => {
          const message = { id: "m1", content, swipe_id: 0 };
          h.fx.setMessages([question, message]);
          await h.pipeline.handleHostEvent("MESSAGE_EDITED", { chatId: CHAT_ID, message });
          return h.fx.message("m1").content;
        };
        const tag = '<img src="alice_smile|platform|None">';
        const late = reply.replace(paragraphs[1]!, tag + "\n\n" + paragraphs[1]!) + "★■\n\n<!--[SEED|123]-->";
        // The frontend may ask for the row while the edit is still queued.
        h.fx.setMessages([question, { id: "m1", content: late }]);
        const pending = (await h.pipeline.getMessageStates(CHAT_ID, ["m1"])).messages[0]!;
        expect(pending.slots[0]!.placement?.before).toBe(paragraphs[0]!);
        expect(!!pending.suppressNativeAssets).toBe(visibility === "hidden");
        const restored = await edit(late);
        expect(first).toContain("fake-image-1");
        expect(restored.match(/data-inlay-illustrator="true"/gu)).toHaveLength(1);
        expect(restored.includes(tag)).toBe(visibility === "shown");
        expect(cleanMessageContent(restored)).toBe(cleanMessageContent(late));
        const state = (await h.pipeline.getMessageStates(CHAT_ID, ["m1"])).messages[0]!;
        expect(!!state.suppressNativeAssets).toBe(visibility === "hidden");
        expect(state.slots[0]!.placement?.before).toBe(paragraphs[0]!);
        expect(await edit(restored)).toBe(restored);
        const newer = late.replace("123", "124");
        const stale = { id: "m1", content: newer, swipe_id: 0 };
        // A late edit notification belongs to a different snapshot. Even a
        // compatible scene must not be written over a newer manual edit.
        h.fx.setMessages([question, { ...stale, content: late }]);
        await h.pipeline.handleHostEvent("SWIPE_EDITED", { chatId: CHAT_ID, message: stale });
        expect(h.fx.message("m1").content).toBe(late);
        expect(await edit(newer)).toContain("fake-image-1");
        // The user removes a picture manually. Later edits must not put it back.
        expect(await edit(newer)).toBe(newer);
        expect(await edit(late)).toBe(late);
        const removed = (await h.pipeline.getMessageStates(CHAT_ID, ["m1"])).messages[0]!;
        expect(removed.slots[0]!.placement).toBeUndefined();
        expect(removed.suppressNativeAssets).toBeUndefined();
        const other = late.replace(paragraphs[0]!, "Another story.");
        expect(await edit(other)).toBe(other);
        expect(await edit(late.replace("123", "124"))).toBe(late.replace("123", "124"));
        expect(h.fx.imageRequests).toHaveLength(1);
      } finally { h.dispose(); }
    });
  }

  for (const visibility of ["hidden", "shown"] as const) {
    test("Risu images follow the card setting from waiting through bake: " + visibility, async () => {
      const h = await setup(1, false, false, visibility);
      try {
        const hidden = visibility === "hidden";
        const asset = '<img="alice_smile">';
        await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
        expect(!!h.latest()?.suppressNativeAssets).toBe(hidden);
        await h.stream(paragraphs[0] + "\n\n" + asset + "\n\n" + h.block(0));
        await waitFor(() => h.latest()?.completedSlots === 1);
        expect(h.latest()?.previews?.[0]?.before).toBe(paragraphs[0]!);
        expect(!!h.latest()?.suppressNativeAssets).toBe(hidden);
        const baked = await h.settle();
        expect(baked).toContain("fake-image-1");
        expect(baked.includes(asset)).toBe(!hidden);
        expect(cleanMessageContent(baked)).toContain(asset);
        expect(!!h.snapshots().find(j => j.phase === "committing")?.suppressNativeAssets).toBe(hidden);
        expect(h.fx.imageRequests).toHaveLength(1);
      } finally { h.dispose(); }
    });
  }

  test("a cropped scene with a registered outfit reuses the preview without a second clothing pass", async () => {
    const h = await setup(1, false, true);
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      const json = h.block(0);
      const plan = JSON.parse(json.slice("[[AM-SLOT]]".length, -"[[/AM-SLOT]]".length));
      const shot = plan.illustrations[0];
      Object.assign(shot.actor_roster[0], { formRef: "silver_hair", outfit: { id: "Uniform" } });
      shot.actor_detail[0].modifiers.push({ id: "framing.crop", options: ["upper_body"] }, { id: "pose.body", options: ["kneeling"] });
      shot.actor_detail[0].poseInstruction = "Kneeling at a desk, one knee bent.";
      await h.stream(paragraphs[0] + "\n\n[[AM-SLOT]]" + JSON.stringify(plan) + "[[/AM-SLOT]]");
      await waitFor(() => h.latest()?.completedSlots === 1);
      // The extra repair used to turn this into full-weight trousers plus stockings during settlement.
      expect(h.fx.imageRequests[0]?.novelai?.characters?.[0]?.prompt).toContain("0.5::black trousers::");
      expect(await h.settle()).toContain("fake-image-1");
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(h.fx.deletedImageIds).toEqual([]);
    } finally { h.dispose(); }
  });

  test("Continue carries five pictures forward and anchors repeated text to its new occurrence", async () => {
    const h = await setup(5);
    try {
      const { fx, pipeline } = h;
      await pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      const beats = Array.from({ length: 5 }, (_, index) => "Alice finished sketch number " + (index + 1) + ".");
      await h.stream(beats.map((text, i) => text + "\n\n" + h.block(i)).join("\n"));
      await waitFor(() => h.latest()?.completedSlots === 5);
      let content = await h.settle();
      const jobs = () => finished(fx).filter((j) => !j.jobId.startsWith("stream:"));
      for (const [i, count] of [1, 5, 0].entries()) {
        const oldCount = fx.imageRequests.length;
        const priorJobs = jobs().length;
        const next = { chatId: CHAT_ID, generationId: "continuation-" + i, generationType: "continue" };
        await pipeline.handleHostEvent("GENERATION_STARTED", next);
        const injected = await pipeline.interceptRequest([
          { role: "user", content: question.content }, { role: "assistant", content },
        ], { ...next, userId: "user-1" } as never);
        expect(injected).toHaveProperty("breakdown");
        await pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...next, targetMessageId: "m1", targetSwipeId: 0 });
        const added = count ? beats.slice(0, count).map((text, n) => text + "\n\n" + h.block(n)).join("\n") : "She put down her pencil.";
        await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...next, token: added, offset: 0, seq: 1 });
        if (count) {
          await waitFor(() => h.latest()?.completedSlots === count);
          expect(h.latest()?.previews?.map((p) => p.slotIndex)).toEqual(Array.from({ length: count }, (_, n) => n + oldCount));
        }
        const appended = content + "\n\n" + added;
        fx.setMessages([question, { id: "m1", content: appended }]);
        await pipeline.handleHostEvent("MESSAGE_EDITED", { chatId: CHAT_ID, message: { id: "m1", swipe_id: 0, content: appended } });
        await pipeline.handleGenerationEnded({ ...next, messageId: "m1", content: appended });
        if (count) {
          await waitFor(() => jobs().length > priorJobs);
          expect(jobs().at(-1)?.result).toBe("completed");
        } else {
          expect(jobs()).toHaveLength(priorJobs);
        }
        content = fx.message("m1").content;
        expect(content).not.toContain("[[AM-");
        expect(fx.imageRequests).toHaveLength(oldCount + count);
        expect(fx.deletedImageIds).toEqual([]);
        expect([...new Set(content.match(/fake-image-\d+/g))]).toEqual(Array.from({ length: oldCount + count }, (_, n) => "fake-image-" + (n + 1)));
        const data = await fx.services.storage.loadChatData(CHAT_ID);
        const msg = data.history.messagesByKey["illustration:m1@0"]!;
        const active = msg.revisions.find((r) => r.revisionId === msg.activeRevisionId)!;
        expect(Object.keys(active.slotsById)).toHaveLength(oldCount + count);
        expect(active.requestedCount).toBe(oldCount + count);
      }
      expect(content).toContain("She put down her pencil.");
    } finally { h.dispose(); }
  });

  test("first request waits for one display-only rule and disabling it preserves ordinary prose", async () => {
    const h = await setup();
    try {
      const scripts = h.fx.services.host.regex_scripts!;
      const entry = async () => (await scripts.list({ scope: "global" })).data;
      const [rule] = await entry();
      expect(rule).toMatchObject({ disabled: false, target: "display", placement: ["ai_output"] });
      const regex = new RegExp(rule!.find_regex, rule!.flags);
      const part = h.part(0);
      for (let n = part.indexOf("[[") + 2; n <= part.length; n += 3) {
        expect(part.slice(0, n).replace(regex, "").trim()).toBe(paragraphs[0]!);
      }
      await Promise.all([h.pipeline.syncDisplayRegex(true), h.pipeline.syncDisplayRegex(false)]);
      expect(await entry()).toHaveLength(1);
      expect((await entry())[0]!.disabled).toBe(true);
      expect((STORY + "\n\n[an ordinary aside]").replace(regex, "")).toBe(STORY + "\n\n[an ordinary aside]");
    } finally { h.dispose(); }
  });

  test("finds an existing managed display rule on later pages without touching the user's other rules", async () => {
    const h = await setup();
    try {
      const otherRules = Array.from({ length: 336 }, (_, i) => ({ id: "other-" + i, can_mutate: false, disabled: false }));
      h.scripts.unshift(...otherRules);
      await h.pipeline.syncDisplayRegex(false);
      expect(h.scripts).toHaveLength(337);
      expect(h.scripts.at(-1)?.disabled).toBe(true);
      expect(otherRules.every(s => !s.disabled)).toBe(true);
      await h.pipeline.syncDisplayRegex(true);
      expect(h.scripts).toHaveLength(337);
      expect(h.scripts.at(-1)?.disabled).toBe(false);
    } finally { h.dispose(); }
  });

  test("five inline plans can finish before the final sentence without a separate planner or repeat renders", async () => {
    const h = await setup(5, true);
    const beats = [...paragraphs, "We reached the gate just as the bell rang.", "The doors opened onto the courtyard."];
    const last = "Then the lesson began.";
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      for (const [i, beat] of beats.entries()) {
        const chunk = (i ? "\n" : "") + beat + "\n\n" + h.block(i);
        for (let j = 0; j < chunk.length; j += 31) await h.stream(chunk.slice(j, j + 31));
        await waitFor(() => h.latest()?.completedSlots === i + 1);
        expect(h.fx.imageRequests.length).toBe(i + 1);
        expect(h.latest()?.previews?.[i]?.imageId).toBe("fake-image-" + (i + 1));
      }
      expect(h.fx.message("m1").content).toBe("");
      await h.stream("\n" + last);
      const baked = await h.settle();
      expect(cleanMessageContent(baked)).toBe([...beats, last].join("\n\n"));
      expect(h.fx.imageRequests).toHaveLength(5);
      expect(h.fx.llmRequests).toHaveLength(0);
      expect(h.fx.deletedImageIds).toHaveLength(0);
    } finally { h.dispose(); }
  });

  test("two distinct images reach the right live paragraphs, then settle once", async () => {
    const h = await setup();
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      await h.stream(h.part(0));
      await waitFor(() => h.latest()?.previews?.some(p => !!p.imageId) === true);
      expect(h.latest()?.messageKey).toBe("illustration:m1@0");
      expect(h.fx.message("m1").content).toBe("");
      await h.stream(h.part(1));
      await waitFor(() => h.fx.imageRequests.length === 2 && h.latest()?.completedSlots === 2);
      expect(h.latest()?.previews?.map(p => [p.slotIndex, p.imageId])).toEqual([[0,"fake-image-1"],[1,"fake-image-2"]]);
      await h.stream("\n" + paragraphs[2]);
      const baked = await h.settle();
      expect(cleanMessageContent(baked)).toBe(STORY);
      expect(baked.indexOf("fake-image-1")).toBeGreaterThan(0);
      expect(baked.indexOf("fake-image-2")).toBeGreaterThan(baked.indexOf("fake-image-1"));
      expect(h.fx.imageRequests).toHaveLength(2);
      expect(h.fx.llmRequests).toHaveLength(0);
    } finally { h.dispose(); }
  });

  test("overlapping chunks, reasoning, stale events and a missing tail token use only real slots", async () => {
    const h = await setup();
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...start, token: h.part(0), type: "reasoning", seq: 100 });
      await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...start, generationId: "obsolete", token: h.part(0), seq: 130 });
      await h.pipeline.handleHostEvent("GENERATION_STOPPED", { ...start, generationId: "obsolete" });
      const part = h.part(0);
      await h.stream(part.slice(0, -6));
      expect(h.fx.imageRequests).toHaveLength(0);
      await h.stream(part.slice(-6), 19);
      await waitFor(() => h.latest()?.completedSlots === 1);
      // A delivery gap must not splice two unrelated pieces of JSON together.
      await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...start, token: h.part(1), seq: 10, offset: part.length + 30 });
      const baked = await h.settle(part + h.part(1) + "\n" + paragraphs[2]);
      expect(cleanMessageContent(baked)).toBe(STORY);
      expect(h.fx.imageRequests).toHaveLength(2);
      expect(baked).toContain("fake-image-1");
      expect(baked).toContain("fake-image-2");
      expect(h.fx.deletedImageIds).toEqual([]);
    } finally { h.dispose(); }
  });

  test("completion while provider is still running does not resurrect a streaming job or request a second render", async () => {
    const h = await setup(1);
    let release!: () => void;
    try {
      const gate = new Promise<void>(ok => { release = ok; });
      const images = h.fx.services.images, original = images.generate.bind(images);
      images.generate = async (...args) => {
        const result = await original(...args);
        await gate;
        return result;
      };
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", target);
      await h.stream(h.part(0));
      await waitFor(() => h.fx.imageRequests.length === 1);
      await h.stream("\n" + paragraphs.slice(1).join("\n\n"));
      const settling = h.settle();
      await waitFor(() => finished(h.fx).some(x => x.jobId.startsWith("stream:")));
      const n = h.snapshots().filter(s => s.jobId.startsWith("stream:")).length;
      release();
      const baked = await settling;
      expect(h.snapshots().filter(s => s.jobId.startsWith("stream:"))).toHaveLength(n);
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(baked).toContain("fake-image-1");
      expect(h.fx.deletedImageIds).toEqual([]);
    } finally { release?.(); h.dispose(); }
  });

  test("a regenerated swipe can be updated and saved without cancelling its in-flight previews", async () => {
    const h = await setup(1);
    const chatId = CHAT_ID;
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...target, targetSwipeId: 1 });
      const reply = h.part(0) + "\n" + paragraphs.slice(1).join("\n\n");
      await h.stream(reply);
      await waitFor(() => h.latest()?.completedSlots === 1);
      const message = { id: "m1", swipe_id: 1, content: reply, swipes: ["original", reply] };
      h.fx.setMessages([question, message]);
      await h.pipeline.handleHostEvent("MESSAGE_SWIPED", { chatId, action: "updated", swipeId: 1, message });
      await h.pipeline.handleHostEvent("MESSAGE_EDITED", { chatId, message });
      await h.pipeline.handleGenerationEnded({ ...start, generationType: "regenerate", messageId: "m1", content: reply });
      await waitFor(() => finished(h.fx).some(f => !f.jobId.startsWith("stream:")));
      expect(finished(h.fx).at(-1)?.result).toBe("completed");
      expect(h.fx.message("m1").swipes[0]).toBe("original");
      expect(h.fx.message("m1").swipes[1]).toContain("fake-image-1");
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(h.fx.deletedImageIds).toHaveLength(0);
    } finally { h.dispose(); }
  });

  test("navigating off the target stops the preview and prevents a late end from illustrating another swipe", async () => {
    const h = await setup(1);
    try {
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...target, targetSwipeId: 1 });
      const reply = h.part(0);
      await h.stream(reply);
      await waitFor(() => h.latest()?.completedSlots === 1);
      const message = { id: "m1", swipe_id: 0, content: STORY, swipes: [STORY, reply] };
      h.fx.setMessages([question, message]);
      await h.pipeline.handleHostEvent("MESSAGE_SWIPED", { chatId: CHAT_ID, action: "navigated", swipeId: 0, message });
      await h.pipeline.handleGenerationEnded({ ...start, generationType: "regenerate", messageId: "m1", content: reply });
      await waitFor(() => h.fx.deletedImageIds.length > 0);
      expect(h.fx.message("m1").content).toBe(STORY);
      expect(h.fx.deletedImageIds).toEqual(["fake-image-1"]);
      expect(h.fx.imageRequests).toHaveLength(1);
      expect(finished(h.fx).map(f => f.result)).toEqual(["cancelled"]);
    } finally { h.dispose(); }
  });

  test("delayed results after stop are discarded, never shown in a new swipe", async () => {
    const h = await setup(1);
    let release!: () => void;
    try {
      const gate = new Promise<void>(ok => { release = ok; });
      const images = h.fx.services.images, original = images.generate.bind(images);
      images.generate = async (...args) => {
        const result = await original(...args);
        await gate;
        return result;
      };
      await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...target, targetSwipeId: 2 });
      await h.stream(h.part(0));
      await waitFor(() => h.fx.imageRequests.length === 1);
      expect(h.latest()?.messageKey).toBe("illustration:m1@2");
      await h.pipeline.handleHostEvent("GENERATION_STOPPED", start);
      release();
      await waitFor(() => h.fx.deletedImageIds.length > 0);
      expect(h.fx.deletedImageIds).toEqual(["fake-image-1"]);
      expect(h.snapshots().every(s => !s.previews?.some(p => p.imageId))).toBe(true);
      expect(h.fx.message("m1").content).toBe("");
    } finally { release?.(); h.dispose(); }
  });

  test("the host's dryRun flag skips injection and a cancelled turn cannot be revived", async () => {
    const h = await setup(1);
    const input = [{ role: "user" as const, content: question.content }];
    try {
      const context = { chatId: CHAT_ID, generationType: "normal", userId: "user-1" };
      expect(await h.pipeline.interceptRequest(input, { ...context, dryRun: true } as never)).toEqual(input);
      await h.pipeline.handleHostEvent("GENERATION_STOPPED", start);
      expect(await h.pipeline.interceptRequest(input, context as never)).toEqual(input);
      await h.stream(h.part(0));
      expect(h.fx.imageRequests).toHaveLength(0);
    } finally { h.dispose(); }
  });
});
