import { describe, expect, test } from "bun:test";
import { setEngineEnv } from "../../engine/index.js";
import { seededEnv } from "../../engine/testing/env.js";
import { fixedCountPolicy, type GenerationJobSnapshot } from "../../shared/contract/index.js";
import { EarlyIdentity, firstRoster } from "./novelai-early.js";
import type { ActiveChatAnalysisTurn } from "./chat-analysis.js";
import { createPipelineModule } from "./index.js";
import { CHARACTER_ID, CHAT_ID, createPipelineFixture, finished, waitFor } from "./testing/fixtures.js";

const user = { id: "u1", is_user: true, content: "A private instruction for the chat model alone." };
const first = "Mira Vale and Nora Reed are looking for the key in the lighthouse library.";
const second = "Nora finds it under the desk and hands it to Mira.";
const target = { chatId: CHAT_ID, generationId: "early-1", generationType: "normal" };
const enabled = { artDirection: true, artDirectionIdentity: true, artDirectionEarly: true, artDirectionRefine: false };
const model = "nai-diffusion-5-full";
const field = "identity.character_tag";
const identification = "character-identification";
const names = ["Mira Vale", "Nora Reed"];
const answer = (series = "lighthouse") => ({
  cast: names.map((name, i) => ({ id: i + 1, name, series, tag: name.toLowerCase() + " (" + series + ")" })),
});
const tags = answer().cast.map((s) => s.tag);

function slot(declare: boolean, guesses = true) {
  const actors = names.map((name, i) => ({
    candidateKey: "free_" + (i + 1), label: name, tags: "1girl, black hair", sex: "female", instruction: "",
    profile: {
      recognitionKeys: [name], formLabel: "Teacher", humanlike: true,
      basePromptGroups: { "hair.color": ["black hair"], "eyes.color": ["green eyes"], ...(guesses && { [field]: [tags[i]] }) },
      defaultOutfit: { name: "Blue Uniform", head: "", top: "blue jacket", bottom: "grey trousers", legs: "", feet: "black shoes" },
    },
  }));
  const roster = actors.map(({ candidateKey }, i) => ({ actorId: "actor_" + (i + 1), candidateKey }));
  const frame = {
    actor_roster: roster,
    interaction: { items: [], modifiers: [], instructions: [] },
    frame_placement: {
      sizeId: 1, modifiers: [{ id: "scene.rating", options: ["sfw"] }], freeTags: ["library"], instruction: "",
      items: roster.map(({ actorId }, i) => ({ actorId, center: { x: i ? 0.7 : 0.3, y: 0.5 } })),
    },
    actor_detail: roster.map(({ actorId }, placementIndex) => ({
      actorId, placementIndex, actions: [], modifiers: [], freeTags: [], poseInstruction: "", actionInstruction: "reaching", objectInstruction: "",
    })),
    camera: { modifiers: [], instruction: "" },
    art_direction: { focus: ["silver key"], tags: ["side view"], caption: "A key gleams beneath the old desk." },
  };
  return "[[AM-SLOT]]\n" + JSON.stringify({ ...(declare && { generated_actor_proposals: actors }), illustrations: [frame] }) + "\n[[/AM-SLOT]]";
}

const open = first + "\n\n" + slot(true);
const prefix = open.slice(0, open.indexOf('"frame_placement"'));
const rest = open.slice(prefix.length);
const next = "\n" + second + "\n\n" + slot(false);

async function setup(options: Record<string, boolean> = enabled, imageModel = model) {
  setEngineEnv(seededEnv(185));
  const fx = createPipelineFixture({
    config: {
      image: { provider: "novelai", model: imageModel, connectionId: "img-1" },
      novelai: { analysisProfile: "v5-hybrid", ...options },
      runtime: { generationAutoRetryCount: 0 },
    },
    messages: [user],
    chatImageGeneration: { illustrationSource: "chat", autoGenerationEnabled: true, countPolicy: fixedCountPolicy(2) },
  });
  const { pipeline } = createPipelineModule(fx.services);
  const queries: string[] = [];
  fx.services.imageBytes.suggestNovelAITags = async (_, term) => { queries.push(term); return [term]; };
  const complete = fx.services.llm.complete;
  const signals: Array<AbortSignal | undefined> = [];
  let returned = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fx.services.llm.complete = async (request, options) => {
    const firstCall = signals.length === 0;
    signals.push(options?.signal);
    // Ignore abort deliberately. A late response still has to be discarded.
    try {
      const result = await complete(request, options);
      if (firstCall) await gate;
      return result;
    } finally { returned++; }
  };
  let seq = 0, offset = 0;
  const begin = async (turn = target) => {
    await pipeline.handleHostEvent("GENERATION_STARTED", turn);
    const injected = await pipeline.interceptRequest([{ role: "user", content: user.content }], { ...turn, userId: "user-1" } as never);
    expect("breakdown" in injected).toBe(true);
    fx.setMessages([user, { id: "m1", content: "" }]);
    await pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...turn, targetMessageId: "m1", targetSwipeId: 0 });
    seq = offset = 0;
  };
  const send = async (token: string, turn = target) => {
    await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...turn, token, seq: ++seq, offset });
    offset += token.length;
  };
  const ready = (count: number) => waitFor(() => fx.events.some((e) =>
    e.event === "generation.progress" && (e.payload as GenerationJobSnapshot).completedSlots === count), 5000);
  const settle = async (content = open + next) => {
    fx.setMessages([user, { id: "m1", content }]);
    await pipeline.handleHostEvent("MESSAGE_EDITED", { chatId: CHAT_ID, message: { id: "m1", swipe_id: 0, content } });
    await pipeline.handleGenerationEnded({ ...target, messageId: "m1", content });
    const result = () => finished(fx).find((e) => !e.jobId.startsWith("stream:"));
    await waitFor(() => !!result(), 5000);
    expect(result()?.error).toBeUndefined();
    expect(result()?.result).toBe("completed");
    expect(fx.imageRequests).toHaveLength(2);
    for (const request of fx.imageRequests) {
      expect(request.novelai?.characters).toHaveLength(2);
      tags.forEach((tag, i) => expect(request.novelai?.characters?.[i]?.prompt).toContain(tag));
    }
    expect(queries.slice().sort()).toEqual(tags.slice().sort());
  };
  const dispose = () => { pipeline.dispose(); release(); setEngineEnv(null); };
  try { await begin(); } catch (error) { dispose(); throw error; }
  const storage = () => structuredClone([fx.documents, fx.chatData, fx.json, fx.binary]);
  const before = storage();
  const privateOnly = () => {
    expect(queries).toHaveLength(0);
    expect(fx.imageRequests).toHaveLength(0);
    expect(storage()).toEqual(before);
    expect(fx.events.some((e) => e.event === "document.changed")).toBe(false);
  };
  const requested = (count = 1) => waitFor(() => signals.length >= count, 1500);
  const resolve = async () => { release(); await waitFor(() => returned > 0); };
  return { fx, pipeline, begin, send, ready, settle, privateOnly, queries, signals, requested, resolve, dispose };
}

describe("Early identification in Simultaneous", () => {
  test.each(["pending", "resolved"])("reuses a %s private check only after the block closes", async (state) => {
    const h = await setup();
    try {
      h.fx.llmReplies.push(answer());
      const split = prefix.indexOf('"interaction"') - 2;
      await h.send(prefix.slice(0, split));
      await Bun.sleep(20);
      expect(h.fx.llmRequests).toHaveLength(0);
      await h.send(prefix.slice(split));
      await h.requested();
      const request = h.fx.llmRequests[0]!;
      expect(request.purpose).toBe(identification);
      expect(request.retries).toBe(0);
      const input = JSON.parse(String(request.messages.at(-1)?.content));
      expect(input.scene).toBe(first);
      expect(input.subjects.map((s: { label: string }) => s.label)).toEqual(names);
      expect(JSON.stringify(request.messages)).not.toContain(user.content);
      h.privateOnly();
      if (state === "resolved") await h.resolve();
      await h.send(rest.slice(0, -1));
      await Bun.sleep(20);
      h.privateOnly();
      expect(h.fx.llmRequests).toHaveLength(1);
      await h.send(rest.slice(-1));
      if (state === "pending") {
        await Bun.sleep(30);
        expect(h.fx.llmRequests).toHaveLength(1);
        await h.resolve();
      }
      await h.ready(1);
      await h.send(next);
      await h.ready(2);
      await h.settle();
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual([identification]);
      expect(h.fx.documents.get(CHARACTER_ID)?.customCharacters).toHaveLength(2);
      expect(h.fx.deletedImageIds).toHaveLength(0);
    } finally { h.dispose(); }
  }, 15000);

  test.each(["stop", "gap", "swipe", "replacement"])("aborts and ignores late results on %s", async (reason) => {
    const h = await setup();
    try {
      h.fx.llmReplies.push(answer());
      await h.send(prefix);
      await h.requested();
      const replacement = { ...target, generationId: "early-2" };
      if (reason === "replacement") await h.begin(replacement);
      if (reason === "stop") await h.pipeline.handleHostEvent("GENERATION_STOPPED", target);
      if (reason === "swipe") await h.pipeline.handleHostEvent("MESSAGE_SWIPED", {
        ...target, messageId: "m1", swipeId: 1, action: "navigated",
      });
      if (reason === "gap") await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", {
        ...target, offset: prefix.length + 1, token: rest, seq: 2,
      });
      await waitFor(() => !!h.signals[0]?.aborted, 1000);
      await h.resolve();
      await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...target, offset: prefix.length, token: rest, seq: 3 });
      await Bun.sleep(20);
      h.privateOnly();
      expect(h.fx.llmRequests).toHaveLength(1);
      if (reason === "replacement") {
        h.fx.llmReplies.push(answer());
        await h.send(prefix, replacement);
        await h.requested(2);
        h.privateOnly();
      }
    } finally { h.dispose(); }
  });

  test("a valid abstention is reused without a second charge or a public lookup", async () => {
    const h = await setup();
    try {
      h.fx.llmReplies.push({ cast: [] });
      await h.send(prefix);
      await h.requested();
      await h.resolve();
      h.privateOnly();
      await h.send(rest);
      await h.ready(1);
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual([identification]);
      expect(h.queries).toHaveLength(0);
      const characters = h.fx.imageRequests[0]!.novelai?.characters;
      expect(characters).toHaveLength(2);
      tags.forEach((tag, i) => expect(characters?.[i]?.prompt).not.toContain(tag));
    } finally { h.dispose(); }
  }, 10000);

  test("an edited saved scene cannot use the discarded stream's answer", async () => {
    const h = await setup();
    try {
      h.fx.llmReplies.push(answer("another story"), answer());
      await h.send(prefix);
      await h.requested();
      await h.resolve();
      h.privateOnly();
      const changed = "Nora Reed and Mira Vale find themselves inside a different library.";
      await h.settle(open.replace(first, changed) + next);
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual([identification, identification]);
      expect(String(h.fx.llmRequests[1]!.messages.at(-1)?.content)).toContain(changed);
    } finally { h.dispose(); }
  }, 10000);

  test("a failed early request permits one ordinary check after closure", async () => {
    const h = await setup();
    try {
      h.fx.llmReplies.push(new Error("early planner unavailable"), answer());
      await h.send(prefix);
      await h.requested();
      await h.resolve();
      h.privateOnly();
      await h.send(rest);
      await h.ready(1);
      await h.send(next);
      await h.ready(2);
      await h.settle();
      expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual([identification, identification]);
    } finally { h.dispose(); }
  }, 15000);

  test("accepts only a single complete roster with canonical, unique fresh identities", () => {
    expect(firstRoster(prefix)?.prose).toBe(first);
    expect(firstRoster(prefix.replaceAll("\n", "\r\n"))?.prose).toBe(first);
    for (const fragment of [
      "", open, first, "An earlier paragraph.\n\n" + prefix, "[" + prefix, "x".repeat(2700) + prefix,
      prefix.slice(0, prefix.indexOf('"interaction"') + 5), prefix + "[[AM-SLOT]]",
      prefix.replace('"free_1"', '"saved"'), prefix.replace('"free_2"', '"free_1"'),
      prefix.replace('"actor_2"', '"actor_1"'), prefix.replace('"label"', '"label":"Decoy","label"'),
      prefix.replace('"label"', '"id":"free_2","label"'),
      prefix.replace('"basePromptGroups"', '"appearanceGroups":{},"basePromptGroups"'),
      prefix.replace('"hair.color"', '"identity_character_tag":["wrong"],"hair.color"'),
      prefix.replace('"recognitionKeys"', '"recognitionKeysHidden"'),
      prefix.replace(JSON.stringify([tags[0]]), JSON.stringify([tags[0], tags[1]])),
      prefix.replace(tags[0]!, "original_character"), prefix.replace(tags[0]!, "arbitrary,\ncontrol"),
      prefix.replace(tags[0]!, "9::artist name::"), prefix + "x".repeat(14000),
    ]) expect(firstRoster(fragment)).toBeUndefined();
  });

  test.each(["different planner", "unapproved reply", "wrong connection", "malformed answer"])(
    "rejects a cache hit and uses one ordinary call for %s", async (reason) => {
      const h = await setup();
      try {
        h.fx.llmReplies.push(reason === "malformed answer" ? { cast: "invalid" } : answer("wrong"), answer());
        await h.send(prefix);
        await h.requested();
        await h.resolve();
        if (reason === "different planner") h.fx.services.llm.analyzerTarget = async () => ({ provider: "openai", model: "other" });
        if (reason === "unapproved reply") Object.assign(h.fx.config.value.novelai, { artDirectionEarly: false });
        if (reason === "wrong connection") {
          const choices = await h.fx.services.llm.listConnections();
          h.fx.services.llm.listConnections = async () => [{ ...choices[0]!, id: "other" }];
        }
        await h.send(rest);
        await h.ready(1);
        expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual([identification, identification]);
        expect(h.queries.slice().sort()).toEqual(tags.slice().sort());
      } finally { h.dispose(); }
    }, 10000,
  );

  test.each(["before closure", "while pending"])("respects withdrawal of verification %s", async (when) => {
    const h = await setup();
    try {
      h.fx.llmReplies.push(answer());
      await h.send(prefix);
      await h.requested();
      if (when === "while pending") {
        await h.send(rest);
        await Bun.sleep(70);
      }
      Object.assign(h.fx.config.value.novelai, { artDirectionIdentity: false });
      if (when === "before closure") await h.send(rest);
      await h.resolve();
      await h.ready(1);
      expect(h.queries).toHaveLength(0);
      expect(h.fx.llmRequests).toHaveLength(1);
    } finally { h.dispose(); }
  }, 10000);

  test("a matching closure winning the preflight race never dispatches a second check", async () => {
    const h = await setup();
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    try {
      h.fx.llmReplies.push(answer());
      const resolveTarget = h.fx.services.llm.analyzerTarget;
      h.fx.services.llm.analyzerTarget = async (options) => { await gate; return resolveTarget(options); };
      await h.send(prefix);
      await h.send(rest);
      await h.requested();
      unblock();
      await h.resolve();
      await h.ready(1);
      expect(h.fx.llmRequests).toHaveLength(1);
      expect(h.queries.slice().sort()).toEqual(tags.slice().sort());
    } finally { unblock(); h.dispose(); }
  }, 10000);

  test.each(["same target edited", "different target", "different swipe", "dispose"])(
    "cancels the private request on %s even when the provider ignores abort", async (reason) => {
      const h = await setup();
      try {
        h.fx.llmReplies.push(answer());
        await h.send(prefix);
        await h.requested();
        if (reason === "same target edited") {
          await h.pipeline.handleHostEvent("MESSAGE_EDITED", { ...target, message: { id: "m1", swipe_id: 0, content: "New version" } });
        } else if (reason === "dispose") h.pipeline.dispose();
        else await h.pipeline.handleHostEvent("GENERATION_IN_PROGRESS", {
          ...target, targetMessageId: reason === "different target" ? "m2" : "m1", targetSwipeId: reason === "different swipe" ? 1 : 0,
        });
        await waitFor(() => !!h.signals[0]?.aborted, 1000);
        await h.resolve();
        h.privateOnly();
        expect(h.fx.llmRequests).toHaveLength(1);
      } finally { h.dispose(); }
    },
  );

  test.each(["unset", "no opt-in", "revoked", "no verification", "no direction", "V4", "no guess", "reasoning", "offset gap"])(
    "does not submit a partial reply with %s", async (reason) => {
      const config: Record<string, boolean> = {
        ...enabled, artDirection: reason !== "no direction", artDirectionIdentity: reason !== "no verification",
        artDirectionEarly: reason !== "no opt-in",
      };
      if (reason === "unset") delete config.artDirectionEarly;
      const h = await setup(config, reason === "V4" ? "nai-diffusion-4-5-full" : model);
      try {
        if (reason === "revoked") Object.assign(h.fx.config.value.novelai, { artDirectionEarly: false });
        if (reason === "reasoning" || reason === "offset gap") {
          await h.pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", {
            ...target, token: prefix, seq: 1, offset: reason === "offset gap" ? 1 : 0, ...(reason === "reasoning" && { type: "reasoning" }),
          });
        } else if (reason === "no guess") {
          const untagged = first + "\n\n" + slot(true, false);
          await h.send(untagged.slice(0, untagged.indexOf('"frame_placement"')));
        } else await h.send(prefix);
        await Bun.sleep(40);
        h.privateOnly();
        expect(h.fx.llmRequests).toHaveLength(0);
        if (reason === "no opt-in") {
          h.fx.llmReplies.push(answer());
          await h.send(rest);
          await h.requested();
          await h.resolve();
          await h.ready(1);
          await h.send(next);
          await h.ready(2);
          await h.settle();
          expect(h.fx.llmRequests.map((r) => r.purpose)).toEqual([identification]);
        }
      } finally { h.dispose(); }
    },
  );
});

describe("Verification timeout and reply lifetime", () => {
  async function delayed() {
    const fx = createPipelineFixture({
      config: {
        image: { provider: "novelai", model, connectionId: "img-1" },
        novelai: { analysisProfile: "v5-hybrid", ...enabled },
      },
      messages: [user], chatImageGeneration: {
        illustrationSource: "chat", autoGenerationEnabled: true, countPolicy: fixedCountPolicy(2),
      },
    });
    fx.config.value.analysis.timeoutMs = 100;
    const config = fx.config.value;
    const services = fx.services;
    const early = new EarlyIdentity();
    const chatArt = { model, connection: "img-1", checks: new Map(), early };
    const turn = {
      config, chatArt, streamText: prefix, contractInput: { context: {} }, controller: new AbortController(),
      messageId: "live", generationType: "normal", contract: { comic: false },
    } as unknown as ActiveChatAnalysisTurn;
    const complete = services.llm.complete;
    const signals: AbortSignal[] = [];
    fx.llmReplies.push(answer());
    let resolve!: () => void;
    const gate = new Promise<void>((r) => { resolve = r; });
    services.llm.complete = async (req, options) => {
      signals.push(options!.signal!);
      const res = await complete(req, options);
      await gate;
      return res;
    };
    early.consider(services, turn, prefix, () => true);
    await waitFor(() => fx.llmRequests.length === 1, 800);
    return { early, services, request: fx.llmRequests[0]!, life: signals[0]!, resolve };
  }

  test("a completed first check survives a slow tail longer than the planner timeout", async () => {
    const h = await delayed();
    try {
      h.resolve();
      await Bun.sleep(150);
      expect(h.life.aborted).toBe(false);
      const value = await h.early.claim(h.services, h.request, new AbortController().signal);
      expect(value?.parsed).toEqual(answer());
      expect(await h.early.claim(h.services, h.request, new AbortController().signal)).toBeUndefined();
    } finally { h.early.cancel(); }
  });

  test("a hung provider that ignores abort cannot hold a completed block indefinitely", async () => {
    const h = await delayed();
    try {
      const pending = h.early.claim(h.services, h.request, new AbortController().signal);
      const result = await Promise.race([pending, Bun.sleep(850).then(() => "blocked")]);
      expect(h.life.aborted).toBe(true);
      expect(result).toBeUndefined();
    } finally { h.resolve(); h.early.cancel(); }
  }, 2000);
});
