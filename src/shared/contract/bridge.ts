/**
 * Backend -> frontend fetch bridge for JSON.
 *
 * Some REST endpoints have no Spindle API yet (character gallery, LLM connection model lists). The backend asks the
 * frontend, which fetches them same-origin with the user's session. Image bytes do not use the bridge
 * (`spindle.images.readBinary`, src/backend/services/image-bytes.ts).
 * Transport: plain messages on the Spindle frontend/backend channel (not RPC envelopes).
 *
 * backend -> frontend  {@link FetchBridgeRequest}
 * frontend -> backend  {@link FetchBridgeResponse}   (exactly one per requestId; the backend times out after ~15 s)
 *
 * - Request: fetch the URL (GET, credentials same-origin, Accept: application/json), answer `{json}`.
 * - Errors: `{error: "<English message>", status?}`.
 * The generic bridge accepts only same-origin relative URLs starting with `/api/`.
 * Optional NovelAI tag suggestions use the separate, fixed-destination message below.
 */
export const FETCH_BRIDGE_REQUEST = "inlay-illustrator:fetch-request";
export const FETCH_BRIDGE_RESPONSE = "inlay-illustrator:fetch-response";

/** Separate, opt-in lookup. No URL, headers or free-form chat text on this channel. */
export const NAI_TAGS_REQUEST = "inlay-illustrator:novelai-tag-suggestions";
export interface NovelAITagsRequest {
  type: typeof NAI_TAGS_REQUEST;
  requestId: string;
  model: string;
  term: string;
}

export function supportsTagLookup(model: unknown): model is string {
  return typeof model === "string" && /^nai-diffusion-5-(?:full(?:-medium)?|curated)$/u.test(model);
}

export function validTagQuery(model: unknown, term: unknown): boolean {
  return supportsTagLookup(model) && typeof term === "string" && /^[a-z0-9][a-z0-9 !'().:-]{1,87}$/u.test(term)
    && /[a-z]/u.test(term) && !/::|  |(?:^| )(?:artist|style|rating):/u.test(term)
    && term.trim() === term && term.split(" ").length <= 12;
}

export function isNovelAITagsRequest(value: unknown): value is NovelAITagsRequest {
  const v = value as Record<string, unknown> | null;
  return !!v && typeof v === "object" && v.type === NAI_TAGS_REQUEST
    && typeof v.requestId === "string" && validTagQuery(v.model, v.term);
}

export interface FetchBridgeRequest {
  type: typeof FETCH_BRIDGE_REQUEST;
  requestId: string;
  url: string;
}
export interface FetchBridgeResponse {
  type: typeof FETCH_BRIDGE_RESPONSE;
  requestId: string;
  json?: unknown;
  error?: string;
  status?: number;
}

export function isFetchBridgeRequest(value: unknown): value is FetchBridgeRequest {
  const v = value as Record<string, unknown> | null;
  return !!v && typeof v === "object" && v.type === FETCH_BRIDGE_REQUEST && typeof v.requestId === "string" && typeof v.url === "string";
}
export function isFetchBridgeResponse(value: unknown): value is FetchBridgeResponse {
  const v = value as Record<string, unknown> | null;
  return !!v && typeof v === "object" && v.type === FETCH_BRIDGE_RESPONSE && typeof v.requestId === "string";
}
/** Allowed bridge URL: same-origin API path, no scheme / protocol-relative / traversal. */
export function isAllowedBridgeUrl(url: unknown): url is string {
  return typeof url === "string" && url.startsWith("/api/") && !url.startsWith("//") && !/\.\.(?:\/|$)/u.test(url) && !/[\s\\]/u.test(url);
}
