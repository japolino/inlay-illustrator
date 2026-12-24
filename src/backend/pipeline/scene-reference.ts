import { normalizeAssetRef, type AssetRef } from "../../shared/contract/index.js";

/** A pointer into this user's library. Never put the prepared bytes or a Comfy input path in history. */
export interface SceneReference {
  connectionId: string;
  workflowId: string;
  role: "character" | "outfit";
  asset: AssetRef;
}

export function readSceneReference(raw: unknown): SceneReference | undefined {
  if (!raw || typeof raw !== "object") return;
  const { connectionId, workflowId, role, asset: source } = raw as Record<string, unknown>;
  if (!connectionId || typeof connectionId !== "string" || typeof workflowId !== "string" ||
      (role !== "character" && role !== "outfit")) return;
  const asset = normalizeAssetRef(source);
  const accepts = (v: string) => !!v && v.length <= 1024 && !/^(?:data:|https?:|blob:)/i.test(v);
  if (!accepts(asset.key)) return;
  const crop = asset.cropReference as { assetKey?: unknown } | undefined;
  if (typeof crop?.assetKey === "string" && accepts(crop.assetKey)) asset.cropReference = { assetKey: crop.assetKey };
  else delete asset.cropReference;
  const saved = { connectionId, workflowId, role, asset } satisfies SceneReference;
  return JSON.stringify(saved).length <= 4096 ? saved : undefined;
}

