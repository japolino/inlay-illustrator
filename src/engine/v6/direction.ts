/**
 * Inlay V6 keeps one story, candidate roster and response schema. Individual illustrations
 * own their Atelier rules during recovery, compilation and provider coordinate selection.
 * No mutable "current direction" on the analyzer shared by concurrent jobs.
 */
import {
  assertDirectingRules,
  createV5NovelAIConfig,
  fAe as resolveSystemExecution,
  gp as HISTORY_KEY,
  nOe as renderSystemRules,
  resolveAnalysisDocument,
} from "../core/asset-maid-core.js";
import type { V5ResolvedAnalysis } from "../v5/analyzer.js";
import type { V5AnalyzerRequest, V5RuleRuntime } from "../v5/runtime.js";

export interface BeatRoute {
  directionId: string;
  slots: number[];
}

interface Execution {
  directionId: string;
  rules: unknown[];
}
interface Routing {
  routes: { slots: number[]; execution: Execution }[];
  version: 6;
}

/** The plan travels with the run snapshot, including retries. Resolve preset-owned rules and
 * option defaults against that frozen library, never the toolbar's current selection. */
export function routeAnalysis(snapshot: unknown, analysis: V5ResolvedAnalysis, catalog: unknown): V5ResolvedAnalysis {
  const plan = (snapshot as { inlayBeatRoutes?: BeatRoute[] }).inlayBeatRoutes;
  if (!plan?.length) return analysis;
  const document = resolveAnalysisDocument(snapshot, undefined);
  const routes = plan.map(({ directionId, slots }) => {
    assertDirectingRules(document, catalog, directionId);
    const execution = resolveSystemExecution({ ...document, scene: { ...document.scene, selected: directionId } }) as Execution;
    return { slots, execution };
  });
  if (!routes.some((r) => r.execution.rules.length)) return analysis;
  // resolveV5UserDirections carries systemExecution through the split cache key and JEV's JSON clone.
  const systemExecution: Routing = { version: 6, routes };
  return { ...analysis, directions: { ...analysis.directions, systemExecution } };
}

interface RecoveryGroup {
  slots: readonly number[];
  request: Pick<V5AnalyzerRequest, "localRecovery" | "enabledModifierRefs" | "localProjection">;
}

/** Compile a native recovery contract per distinct direction. The common wire schema must
 * remain wide enough for every beat, e.g. do not remove the persona from third-person shots. */
export function withBeatDirections(runtime: V5RuleRuntime): V5RuleRuntime {
  return Object.freeze<V5RuleRuntime>({
    ...runtime,
    buildAnalyzerRequest(context, directions = {}) {
      const routing = directions.systemExecution as Routing | undefined;
      if (routing?.version !== 6) return runtime.buildAnalyzerRequest(context, directions);
      const groups: RecoveryGroup[] = [];
      const instructions = [directions.sceneDirection];
      for (const { slots, execution } of routing.routes) {
        if (!execution.rules.length) continue;
        const { localRecovery, enabledModifierRefs, localProjection } = runtime.buildAnalyzerRequest(context, {
          ...directions, systemExecution: execution,
        });
        groups.push({ slots, request: { localRecovery, enabledModifierRefs, localProjection } });
        instructions.push(
          "Apply the following Atelier rules ONLY to slot_number " + slots.join(", ") + ".\n" +
          renderSystemRules(localRecovery.systemDirection) + "\nEnd of rules for these slots.",
        );
      }
      const shared = runtime.buildAnalyzerRequest(context, {
        ...directions, systemExecution: undefined, sceneDirection: instructions.filter(Boolean).join("\n\n"),
      });
      // The local recovery contract is included in the checkpoint fingerprint, but never sent
      // to the LLM. Even a change to a coordinate-only rule must invalidate an older graph.
      return Object.freeze({
        ...shared,
        localRecovery: Object.freeze({ ...shared.localRecovery, inlayGroups: groups }),
      });
    },

    recoverAnalyzerResponse(raw, candidates, refs, scene, local, hints, requested, mode, free) {
      const recover = (enabled = refs, settings = local) =>
        runtime.recoverAnalyzerResponse(raw, candidates, enabled, scene, settings, hints, requested, mode, free);
      const base = recover();
      const groups = local?.inlayGroups as RecoveryGroup[] | undefined;
      if (!groups) return base;

      // Recover the intact envelope so shared actor/outfit proposals, duplicate slot repair
      // and split-plan membership keep their original semantics. Only take each group's graphs.
      const illustrations = [...base.illustrations];
      for (const { slots, request } of groups) {
        if (!illustrations.some((g) => slots.includes(g.slotNumber))) continue;
        const scoped = recover(request.enabledModifierRefs, request.localRecovery);
        for (const [index, graph] of scoped.illustrations.entries()) {
          if (!slots.includes(graph.slotNumber)) continue;
          if (base.illustrations[index]?.slotNumber !== graph.slotNumber) throw new Error("Inconsistent V6 slot recovery");
          illustrations[index] = Object.freeze({ ...graph, inlayCoordinates: request.localProjection.characterCoordinates });
        }
      }
      return Object.freeze({ ...base, illustrations: Object.freeze(illustrations) });
    },
  });
}

interface BatchItem {
  decision?: Record<string, {
    normalizedGraph: { inlayCoordinates?: string; systemDirection?: { persona?: string } };
    executedPromptPlan: unknown;
  }>;
}

/** The original executor captures one coordinate policy for the whole batch. Reuse its
 * native config builder with the recovered graph's policy before the outfit repair runs. */
export function routeCoordinates(input: Record<string, unknown>, items: readonly unknown[]): readonly unknown[] {
  const config = input.novelAIConfig as { v5UserDirections?: { systemExecution?: Routing } } | undefined;
  if (config?.v5UserDirections?.systemExecution?.version !== 6) return items;
  return items.map((item) => {
    const history = (item as BatchItem).decision?.[HISTORY_KEY];
    const graph = history?.normalizedGraph;
    if (!history || !graph?.inlayCoordinates || graph.inlayCoordinates === "fixed") return item;
    return {
      ...(item as object),
      createNovelAIConfig: (seed: unknown) => createV5NovelAIConfig(
        input, history.executedPromptPlan, seed, graph.inlayCoordinates, graph.systemDirection?.persona,
      ),
    };
  });
}
