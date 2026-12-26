/**
 * Frontend side of the backend fetch bridge (src/shared/contract/bridge.ts): fetches same-origin `/api/...`
 * JSON with the user's session and answers exactly once per request.
 */
import {
  FETCH_BRIDGE_RESPONSE,
  isAllowedBridgeUrl,
  isNovelAITagsRequest,
  type NovelAITagsRequest,
  type FetchBridgeRequest,
  type FetchBridgeResponse
} from "../shared/contract/bridge.js";

/** Runs one bridge request. Never throws: errors become `{error}` responses. */
export async function answerFetchBridge(request: FetchBridgeRequest, fetcher: typeof fetch = fetch): Promise<FetchBridgeResponse> {
  const base = { type: FETCH_BRIDGE_RESPONSE, requestId: request.requestId } as const;
  if (!isAllowedBridgeUrl(request.url)) return { ...base, error: "URL not allowed (only same-origin /api/ paths)." };
  try {
    const response = await fetcher(request.url, { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (!response.ok) return { ...base, error: `HTTP ${response.status}`, status: response.status };
    return { ...base, json: await response.json(), status: response.status };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The public autocomplete endpoint accepts CORS. It never needs a key or a Lumiverse session. */
export async function answerNovelAITags(request: NovelAITagsRequest, fetcher: typeof fetch = fetch): Promise<FetchBridgeResponse> {
  const base = { type: FETCH_BRIDGE_RESPONSE, requestId: request.requestId } as const;
  if (!isNovelAITagsRequest(request)) return { ...base, error: "Invalid NovelAI character lookup." };
  try {
    const url = new URL("https://image.novelai.net/ai/generate-image/suggest-tags");
    url.search = new URLSearchParams({ model: request.model, prompt: request.term, lang: "en" }).toString();
    const res = await fetcher(url.href, {
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      headers: { Accept: "application/json" }, signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { ...base, error: "NovelAI tag suggestions unavailable.", status: res.status };
    const body = await res.json();
    if (!Array.isArray(body?.tags)) throw new Error();
    const tags = body.tags.slice(0, 24).map((v: { tag?: unknown } | null) => v?.tag)
      .filter((v: unknown) => typeof v === "string" && v.length <= 128);
    return { ...base, json: tags, status: res.status };
  } catch {
    return { ...base, error: "NovelAI tag suggestions unavailable." };
  }
}
