import type { InterceptorContextDTO, LlmMessageDTO } from "lumiverse-spindle-types";
import type { BackendServices } from "../services/types.js";

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields => v && typeof v === "object" && !Array.isArray(v) ? v as Fields : {};
const positive = (v: unknown): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

interface ChatLimits {
  maxContext: number;
  maxResponse: number;
}

/** Match Lumiverse's buildParameters and clipToContextBudget. A disabled sampler has no implicit context cap. */
export function presetLimits(parameters: Fields): ChatLimits {
  const overrides = fields(parameters.samplerOverrides);
  const enabled = overrides.enabled === true;
  const body = fields(parameters.customBody);
  let custom: Fields = {};
  if (body.enabled && typeof body.rawJson === "string") {
    try { custom = fields(JSON.parse(body.rawJson)); } catch { /* Lumiverse ignores malformed bodies. */ }
  }
  const limit = custom.max_context_length ?? parameters.max_context_length ?? (enabled ? overrides.contextSize : undefined);
  const reserve = custom.max_tokens ?? parameters.max_tokens ?? (enabled ? overrides.maxTokens ?? 16384 : undefined);
  return { maxContext: positive(limit), maxResponse: positive(reserve) || 4096 };
}

/** Only read the host's pinned preset. The default profile and Inlay composition preset can both be unrelated. */
export async function chatLimits(services: BackendServices, context: InterceptorContextDTO): Promise<ChatLimits | undefined> {
  const info = fields(context);
  const stats = fields(info.contextClipStats);
  const direct = positive(stats.maxContext ?? info.maxContext);
  if (direct) return { maxContext: direct, maxResponse: positive(stats.maxResponseTokens ?? info.maxResponse) };
  if (!context.presetId || !services.host.presets?.get) return;
  try {
    if (services.host.permissions?.has && !services.host.permissions.has("presets")) return;
    const preset = await services.host.presets.get(context.presetId, services.userId);
    if (preset) return presetLimits(preset.parameters);
  } catch {
    // AM also leaves injection available when the host cannot supply a limit.
    services.log.append("warn", "chat-analysis", "Could not read the chat preset's context limit.");
  }
}

/** AM 0.9.94 K4t.inject uses five tokens per message plus ceil(weighted characters / 3).
 * Count Unicode code points, not UTF-16 surrogates. Skip binary attachment data. */
export function estimateChatInput(messages: readonly LlmMessageDTO[]): number {
  let total = 0;
  for (const { content } of messages) {
    const text = typeof content === "string" ? content : content.map((part) => {
      switch (part.type) {
        case "text": return part.text;
        case "tool_result": return part.content;
        case "tool_use": return part.name + JSON.stringify(part.input);
        default: return "";
      }
    }).join("");
    total += 5 + Math.ceil(text.replace(/[^\x00-\x7f]/gu, "xxxx").length / 3);
  }
  return total;
}
