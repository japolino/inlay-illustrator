import { describe, expect, test } from "bun:test";
import type { BatchItem } from "../../engine/compose/batch.js";
import { createDefaultConfig } from "../../shared/contract/index.js";
import type { BackendServices } from "../services/types.js";
import type { GenerateMessageRequest } from "./generate.js";
import { ArtDirection } from "./novelai-direction.js";
import { createRefiner, makeFrame, renderFrame } from "./novelai-refine.js";

const focal = { focus: ["teacup"], tags: ["close-up"], caption: "Two friends reach for the same teacup." };
const instruction = { slot: 12, ...focal, subjects: [
  { id: 2, x: 0.76, y: 0.32, keep: [1, 3], tags: ["surprised"], caption: "Her hand stops above the hot porcelain." },
  { id: 1, x: 0.28, y: 0.68, keep: [1, 3], tags: ["reaching"], caption: "Her sleeve makes a diagonal across the table." },
] };
const make = (useCoords = true, automatic = false) => {
  const run = new ArtDirection(false);
  run.shots.set(12, focal);
  run.beats.set(12, "The same cup.");
  const art = "1.2::artist:first, artist:second::";
  const prefix = "2girls, ";
  const people = ["mary", "rose"];
  const outfits: Record<string, unknown> = {};
  const characters = people.map((name, i) => {
    const actorId = "actor_" + (i + 1);
    const base = "female, " + name + ", black hair, ";
    const outfit = "round glasses, blue blouse";
    outfits[actorId] = { start: base.length, end: base.length + outfit.length };
    return { actorId, prompt: base + outfit + ", standing", uc: "uc-" + name, centerX: 0.5, centerY: 0.5 };
  });
  const ledger = [
    { destination: { kind: "global" }, value: "bakery", status: "applied", lane: "tag", semanticId: "scene.location.free.bakery" },
    ...characters.map(({ actorId }, i) => ({ destination: { kind: "actor", actorId }, semanticId: "base.identity.character_tag", value: people[i], status: "applied" })),
  ];
  const item = {
    decision: { slot_number: 12, v5_interaction_led: {
      normalizedGraph: { presentationMode: "single-frame", systemDirection: { execution: { directionId: "default" } } },
      executedPromptPlan: { ledger },
    } },
    actors: characters.map(({ actorId }) => ({ actorId })),
    providerRef: { providerId: "novelai" },
    promptPlan: { globalPositive: prefix + art + ", bakery, counter", negativePrompt: "no text", characters, width: 832, height: 1216 },
    promptSegments: { artistPositive: { start: prefix.length, end: prefix.length + art.length }, outfits },
    createNovelAIConfig: (seed: string) => ({
      useCoords, seed, characterPrompts: characters.map((v) => ({ ...v, ...(automatic && { coordinateMode: "automatic" }) })),
    }),
    prepareProviderPrompt: () => ({ characterPrompts: characters }),
  } as unknown as BatchItem;
  const frame = makeFrame(item, run, "At a cafe")!;
  return { run, item, frame };
};

describe("final group pass", () => {
  test("matches out-of-order rows by id and keeps the artist, place, actor bindings, wardrobe, negatives, and seed", () => {
    const { frame, item } = make();
    const output = renderFrame(frame, instruction)!;
    expect(output.actors).toBe(item.actors);
    expect(output.decision).toBe(item.decision);
    expect(output.promptPlan.globalPositive).toStartWith("2girls, 1.2::artist:first, artist:second::");
    expect(output.promptPlan.globalPositive).toContain("bakery");
    expect(output.promptPlan.globalPositive).not.toContain("counter");
    const config = output.createNovelAIConfig("77");
    expect(config.seed).toBe("77");
    expect(config.negativePrompt).toBe("no text");
    const provider = output.prepareProviderPrompt({ provider: "novelai", novelAIConfig: config, comfyUIProfile: null, outfitReferenceEnabled: false });
    expect(provider.positivePrompt).toBe(output.promptPlan.globalPositive);
    expect(provider.characterPrompts[0]).toMatchObject({ centerX: 0.28, centerY: 0.68, actorId: "actor_1" });
    expect(config.characterPrompts![1]).toMatchObject({ centerX: 0.76, centerY: 0.32, uc: "uc-rose" });
    const p = config.characterPrompts![0]!.prompt;
    expect(p).toStartWith("female, mary, black hair, round glasses, blue blouse, reaching");
    const { start, end } = output.promptSegments!.outfits.actor_1 as { start: number; end: number };
    expect(p.slice(start, end)).toBe("round glasses, blue blouse");
    expect(item.promptPlan.characters[0]!.prompt).toEndWith("standing");
    expect(provider.characterPrompts[0]?.prompt).toBe(p);
  });

  test("leaves disabled and automatic coordinates to the engine", () => {
    for (const enabled of [true, false]) {
      const { frame } = make(enabled, enabled);
      const output = renderFrame(frame, instruction)!;
      const config = output.createNovelAIConfig("8");
      expect(config.useCoords).toBe(enabled);
      expect(config.characterPrompts![0]!.centerX).toBe(0.5);
      const provider = output.prepareProviderPrompt({ provider: "novelai", novelAIConfig: config, comfyUIProfile: null, outfitReferenceEnabled: false });
      expect(provider.characterPrompts[1]?.centerY).toBe(0.5);
    }
  });

  test("ignores a whole invalid frame, including duplicate, missing, foreign and out-of-range subject data", () => {
    const { frame } = make();
    const [r, l] = instruction.subjects;
    for (const subjects of [[r], [l, l], [r, { ...l, x: 1.01 }], [l, { ...r, id: 3 }], [r, { ...l, keep: [0] }], [l, { ...r, caption: "3::artist:injection::" }]]) {
      expect(renderFrame(frame, { ...instruction, subjects })).toBeUndefined();
    }
    expect(renderFrame(frame, { ...instruction, slot: 121 })).toBeUndefined();
  });

  test("falls back on service failure but propagates real cancellation or a stale target", async () => {
    const { run, item } = make();
    const controller = new AbortController();
    const config = createDefaultConfig();
    config.novelai.artDirectionRefine = true;
    const services = {
      llm: { complete: () => Promise.reject(new Error("offline")) },
      log: { append() {} },
    } as unknown as BackendServices;
    const req = { config, assertTarget: async () => {}, slots: [{ index: 12, beforeText: "tea" }] } as unknown as GenerateMessageRequest;
    const refine = createRefiner(services, req, run, controller.signal)!;
    expect((await refine([item]))[0]).toBe(item);
    req.assertTarget = async () => { throw new Error("stale"); };
    await expect(refine([item])).rejects.toThrow("stale");
    controller.abort();
    await expect(refine([item])).rejects.toThrow("cancelled");
    config.novelai.v5UserDirections.scene.presetId = "pov";
    expect(createRefiner(services, req, run, controller.signal)).toBeUndefined();
  });
});

describe("split group preparation", () => {
  function setup() {
    const { run } = make();
    const controller = new AbortController(), session = new AbortController(), batch = new AbortController();
    const config = createDefaultConfig();
    config.novelai.artDirectionRefine = true;
    const requests: Array<{ slot: number; signal: AbortSignal; finish: () => void }> = [];
    const services = {
      llm: { complete: ({ messages }: { messages: Array<{ content: string }> }, { signal }: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const slot = JSON.parse(messages[1]!.content).frames[0].slot as number;
          requests.push({ slot, signal, finish: () => resolve({ parsed: { frames: [{ ...instruction, slot }] } }) });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }) },
      log: { append() {} },
    } as unknown as BackendServices;
    const items = [12, 13, 14, 15].map((slot) => {
      const { item } = make();
      run.beats.set(slot, "The same cup.");
      run.shots.set(slot, focal);
      return { ...item, decision: { ...item.decision, slot_number: slot } };
    });
    const req = { config, slots: items.map(({ decision }) => ({ index: decision.slot_number, beforeText: "tea" })),
      assertTarget: async () => {} } as unknown as GenerateMessageRequest;
    const refine = createRefiner(services, req, run, controller.signal)!;
    const ready = (index: number) => {
      const { promptPlan, ...rest } = items[index]!;
      refine.onSplitItemReady({ ...rest, promptView: promptPlan }, session.signal, batch.signal);
    };
    return { requests, items, ready, refine, session, batch, controller, req };
  }

  test("prepares at most two groups, consumes once in FIFO order and never asks for the same item twice", async () => {
    const { ready, requests, items, refine } = setup();
    for (const n of [0, 0, 1, 2, 3]) ready(n);
    await Bun.sleep(0);
    expect(requests.map((v) => v.slot)).toEqual([12, 13]);
    requests[1]!.finish();
    await Bun.sleep(0);
    expect(requests.length).toBe(2);
    for (let i = 0; i < 4; i++) {
      requests[i]!.finish();
      const [improved] = await refine([items[i]]) as BatchItem[];
      expect(improved!.actors).toBe(items[i]!.actors);
      expect(improved!.promptPlan.globalPositive).toContain(focal.caption);
      await Bun.sleep(0);
      expect(requests.length).toBe(Math.min(3 + i, 4));
    }
    expect(requests.map((v) => v.slot)).toEqual([12, 13, 14, 15]);
    refine.close();
  });

  test.each(["controller", "session", "batch", "close"] as const)("cancels pending work on %s and does not start queued requests", async (kind) => {
    const group = setup();
    const { ready, items, requests, refine } = group;
    ready(0); ready(1); ready(2);
    await Bun.sleep(0);
    const waiting = refine([items[0]]);
    if (kind === "close") refine.close();
    else group[kind].abort();
    await expect(waiting).rejects.toThrow("cancelled");
    expect(requests).toHaveLength(2);
    expect(requests.every((v) => v.signal.aborted)).toBe(true);
    refine.close();
  });

  test("a stale-target rejection before dispatch cannot disappear, even when a later check would succeed", async () => {
    const { ready, items, requests, refine, req } = setup();
    req.assertTarget = async () => { throw new Error("message changed"); };
    ready(0);
    await Bun.sleep(0);
    req.assertTarget = async () => {};
    await expect(refine([items[0]])).rejects.toThrow("message changed");
    expect(requests).toHaveLength(0);
    refine.close();
  });

  test("a later costume change invalidates speculative text without a second request", async () => {
    const { ready, requests, items, refine } = setup();
    ready(0);
    await Bun.sleep(0);
    requests[0]!.finish();
    const base = items[0]!;
    const changed = { ...base, promptPlan: { ...base.promptPlan, characters: base.promptPlan.characters.map((c) =>
      ({ ...c, prompt: c.prompt.replace("blue blouse", "pink blouse") })) } };
    expect((await refine([changed]))[0]).toBe(changed);
    expect(requests.length).toBe(1);
    refine.close();
  });
});
