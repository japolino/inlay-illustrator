/**
 * Chat illustration pipeline module (Asset Maid 0.9.94 on Lumiverse).
 *
 *   const { pipeline } = createPipelineModule(services, getModules);
 *   spindle.on("GENERATION_ENDED", (p) => pipeline.handleGenerationEnded(p));
 *   for (const name of ["GENERATION_STARTED", "GENERATION_IN_PROGRESS", "STREAM_TOKEN_RECEIVED", "GENERATION_STOPPED", ...])
 *     spindle.on(name, (p) => pipeline.handleHostEvent(name, p));
 *   spindle.registerInterceptor((messages, context) => pipeline.interceptRequest(messages, context));
 *   await pipeline.recover();
 *
 * Files: controller.ts (jobs + flows), generate.ts (one message run over the engine), engine-port.ts + providers.ts
 * (engine wiring, image provider adapters), markup.ts (strip / suppression / bake), chat-data.ts (plans <-> History),
 * records.ts (sidecar), host-chat.ts (Lumiverse messages / swipes), labels.ts (UI strings).
 */
import type { BackendModules } from "../rpc/types.js";
import type { BackendServices } from "../services/types.js";
import { createChatPipelineController, type ChatPipeline, type ControllerOptions } from "./controller.js";
import { createEnginePort, type EnginePort } from "./engine-port.js";
import { sharePictures } from "./shared-pictures.js";

export type { ChatPipeline, PublishResult } from "./controller.js";
export type { EnginePort, EngineRunContext } from "./engine-port.js";
export { stripForInterceptor, cleanMessageContent, bakeMessage } from "./markup.js";
export { CHAT_ANALYSIS_HIDE_REGEX, CHAT_ANALYSIS_REGEX_SCRIPT_ID, syncChatAnalysisDisplayRegex } from "./chat-analysis.js";

declare module "../rpc/types.js" {
  interface BackendModules {
    pipeline: ChatPipeline;
  }
}

export interface PipelineModuleOptions extends ControllerOptions {
  /** Inject an engine port (tests); default: the real engine over the services. */
  engine?: EnginePort;
}

export function createPipelineModule(services: BackendServices, getModules?: () => BackendModules, options: PipelineModuleOptions = {}): { pipeline: ChatPipeline } {
  const engine =
    options.engine ??
    createEnginePort(services, {
      onAnalyzerDiagnostic: (event) => {
        try {
          // Keep the 250-entry run log readable: large details (whole analyzer requests) are summarized.
          const text = event.detail === undefined ? "" : JSON.stringify(event.detail);
          services.log.append("debug", "analyzer", event.event, text.length > 2000 ? { size: text.length } : event.detail);
        } catch {
          /* ignore */
        }
      },
    });
  const pipeline = createChatPipelineController(services, engine, { ...(getModules ? { getModules } : {}), ...options });
  // Pictures for other extensions (Gambit's Parley moments and cut-ins), made by the same engine.
  const pictures = options.engine ? null : sharePictures(services, engine, getModules);
  if (pictures) {
    const dispose = pipeline.dispose.bind(pipeline);
    pipeline.dispose = () => {
      pictures.dispose();
      dispose();
    };
  }
  return { pipeline };
}
