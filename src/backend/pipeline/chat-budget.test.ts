import { describe, expect, test } from "bun:test";
import type { InterceptorContextDTO, LlmMessageDTO } from "lumiverse-spindle-types";
import { chatLimits, estimateChatInput, presetLimits } from "./chat-budget.js";
import { createPipelineModule } from "./index.js";
import { CHAT_ID, createPipelineFixture, finished } from "./testing/fixtures.js";

const messages: LlmMessageDTO[] = [{ role: "user", content: "Please continue the story." }];
const ctx = {
  chatId: CHAT_ID, generationId: "g1", generationType: "normal", presetId: "bound", userId: "user-1", isDryRun: false,
} as InterceptorContextDTO;
const params = (contextSize: number, maxTokens = 4096) => ({ samplerOverrides: { enabled: true, contextSize, maxTokens } });

describe("Simultaneous chat context safeguard", () => {
  test("estimates the full request using AM's Unicode weights and per-message overhead", () => {
    expect(estimateChatInput([{ role: "user", content: "abc" }])).toBe(6);
    expect(estimateChatInput([
      { role: "system", content: "abcd" },
      { role: "assistant", content: "가😀" },
      { role: "user", content: [{ type: "image", mime_type: "image/png", data: "ignore bytes" }, { type: "text", text: "ok" }] },
    ])).toBe(7 + 8 + 6);
  });

  test("respects sampler overrides, explicit custom body limits, and the host's reply default", () => {
    expect(presetLimits(params(65536))).toEqual({ maxContext: 65536, maxResponse: 4096 });
    expect(presetLimits({ samplerOverrides: { enabled: true, contextSize: 30000 } })).toEqual({ maxContext: 30000, maxResponse: 16384 });
    expect(presetLimits({ samplerOverrides: { enabled: false, contextSize: 8192 } }).maxContext).toBe(0);
    expect(presetLimits({ ...params(32000), customBody: { enabled: true, rawJson: '{"max_context_length":40000,"max_tokens":5000}' } }))
      .toEqual({ maxContext: 40000, maxResponse: 5000 });
    expect(presetLimits({ ...params(32000), customBody: { enabled: true, rawJson: "invalid" } }).maxContext).toBe(32000);
  });

  test("unknown limits and a revoked permission never read a different chat preset", async () => {
    const { services } = createPipelineFixture();
    let calls = 0;
    Object.assign(services.host, { permissions: { has: () => false }, presets: { get: async () => { calls++; return null; } } });
    expect(await chatLimits(services, ctx)).toBeUndefined();
    expect(await chatLimits(services, { ...ctx, presetId: null })).toBeUndefined();
    expect(calls).toBe(0);
  });

  for (const late of [false, true]) {
    test("overflow sends text only without a phantom failed job, then the next turn can fit (late start " + late + ")", async () => {
      const fx = createPipelineFixture({
        config: { image: { provider: "novelai", model: "nai-diffusion-5-full", connectionId: "img-1" } },
        messages: [{ id: "u", is_user: true, content: "A scene." }],
        chatImageGeneration: { illustrationSource: "chat", autoGenerationEnabled: true },
      });
      let cap = 8192;
      const reads: unknown[] = [];
      const notices: string[] = [];
      Object.assign(fx.services.host, {
        permissions: { has: (name: string) => name === "presets" },
        presets: { get: async (id: string, userId: string) => {
          reads.push([id, userId]);
          return { id, parameters: params(cap) };
        } },
        toast: { info: (text: string) => notices.push(text) },
      });
      const { pipeline } = createPipelineModule(fx.services);
      try {
        const start = () => pipeline.handleHostEvent("GENERATION_STARTED", ctx);
        if (!late) await start();
        expect(await pipeline.interceptRequest(messages, ctx)).toEqual(messages);
        if (late) await start();
        expect(notices).toHaveLength(1);
        expect(reads).toEqual([["bound", fx.services.userId]]);
        const body = "The story continues without illustrations.";
        fx.setMessages([{ id: "m", content: body }]);
        await pipeline.handleHostEvent("GENERATION_IN_PROGRESS", { ...ctx, targetMessageId: "m", targetSwipeId: 0 });
        await pipeline.handleHostEvent("STREAM_TOKEN_RECEIVED", { ...ctx, token: body, offset: 0, seq: 1 });
        await pipeline.handleGenerationEnded({ ...ctx, messageId: "m", content: body });
        expect(fx.message("m").content).toBe(body);
        expect(fx.events.some((e) => e.event === "generation.progress")).toBe(false);
        expect(finished(fx)).toEqual([]);
        expect(fx.imageRequests).toEqual([]);
        expect(fx.llmRequests).toEqual([]);

        async function next(id: string) {
          const context = { ...ctx, generationId: id };
          await pipeline.handleHostEvent("GENERATION_STARTED", context);
          const result = await pipeline.interceptRequest(messages, context);
          await pipeline.handleHostEvent("GENERATION_STOPPED", context);
          return result;
        }
        cap = 131072;
        const large = await next("g2");
        if (Array.isArray(large)) throw new Error("The next reply should allow the inline plan");
        expect(large.breakdown).toHaveLength(2);
        cap = estimateChatInput(large.messages) + 4096;
        expect(await next("g3")).toHaveProperty("breakdown");
        cap--;
        expect(await next("g4")).toEqual(messages);
        expect(notices).toHaveLength(2);
        expect(reads).toHaveLength(4);
      } finally { pipeline.dispose(); }
    });
  }
});
