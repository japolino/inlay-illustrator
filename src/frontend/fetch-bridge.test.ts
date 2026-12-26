import { describe, expect, test } from "bun:test";
import { answerFetchBridge, answerNovelAITags } from "./fetch-bridge.js";
import { NAI_TAGS_REQUEST } from "../shared/contract/bridge.js";

const req = (url: string) => ({ type: "inlay-illustrator:fetch-request" as const, requestId: "r1", url });

describe("fetch bridge", () => {
  test("autocomplete accepts only short V5 terms and cannot send a session, referrer or redirects", async () => {
    const calls: [string, RequestInit][] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return Response.json({ tags: [{ tag: "test (s:1)", count: 5 }, {}, null, { tag: 4 }] });
    }) as unknown as typeof fetch;
    const q = { requestId: "r4", type: NAI_TAGS_REQUEST, term: "test (s:1)", model: "nai-diffusion-5-full" } as const;
    for (const term of ["a", "a\nb", "x".repeat(89), "a&lang=de", "https://example.org", "1.5::test::", "artist:foo"]) {
      expect((await answerNovelAITags({ ...q, term }, fake)).error).toBeTruthy();
    }
    expect((await answerNovelAITags({ ...q, model: "nai-diffusion-4-5-full" }, fake)).error).toBeTruthy();
    expect(calls).toHaveLength(0);
    expect(await answerNovelAITags(q, fake)).toMatchObject({ json: ["test (s:1)"], requestId: "r4", status: 200 });
    const [url, init] = calls[0]!;
    expect(new URL(url).origin + new URL(url).pathname).toBe("https://image.novelai.net/ai/generate-image/suggest-tags");
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ model: q.model, prompt: q.term, lang: "en" });
    expect(init).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store" });
    expect(Object.keys(init.headers!)).toEqual(["Accept"]);
  });
  test("refuses non-API URLs", async () => {
    const calls: string[] = [];
    const fake = (async (url: string) => { calls.push(url); return new Response("x"); }) as unknown as typeof fetch;
    expect((await answerFetchBridge(req("https://evil.example/api/x"), fake)).error).toContain("not allowed");
    expect((await answerFetchBridge(req("/api/../secret"), fake)).error).toContain("not allowed");
    expect(calls).toEqual([]);
  });
  test("returns json and HTTP errors", async () => {
    const fake = (async (url: string) => url.endsWith("/missing") ? new Response("no", { status: 404 }) : Response.json({ a: 1 })) as unknown as typeof fetch;
    expect(await answerFetchBridge(req("/api/v1/characters/c/gallery"), fake)).toMatchObject({ requestId: "r1", json: { a: 1 } });
    expect(await answerFetchBridge(req("/api/v1/missing"), fake)).toMatchObject({ error: "HTTP 404", status: 404 });
  });
});
