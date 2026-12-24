"""Copy a Lumiverse ComfyUI workflow entry and add a per-image Anima regional input.

No database access. Input and output are individual saved workflow entries.
"""
import argparse
import copy
import json
import time
from pathlib import Path


def add_layout(entry, patch, new_id, name, sampler="7", release_encoder=False):
    if not new_id or entry.get("id") == new_id:
        raise ValueError("Choose a new workflow id")
    dest = copy.deepcopy(entry)
    cfg = dest["config"]
    graph = cfg["workflow_api_json"]
    if cfg["workflow_format"] != "api_prompt" or graph != cfg["workflow_json"]:
        raise ValueError("Expected matching API graphs. Export an API-format workflow first.")
    if any(n["class_type"] == "InlaySceneLayout" for n in graph.values()):
        raise ValueError("This workflow already contains a layout node")
    if graph[sampler]["class_type"] not in ("KSampler", "SpectrumKSampler", "KSamplerAdvanced"):
        raise ValueError("Select the main sampler with --sampler")
    # Keep model transformations and references, upstream of the sampler. Never modify the Iris branch.
    target = graph[sampler]["inputs"]
    source = graph[target["model"][0]]
    visited = set()
    while graph[target["model"][0]]["class_type"] in ("AnimaModGuidance", "DCWModelPatch"):
        if target["model"][0] in visited:
            raise ValueError("Cycle in the source workflow")
        visited.add(target["model"][0])
        target = graph[target["model"][0]]["inputs"]
    loader, layout, release = [str(i) for i in range(50, 1000) if str(i) not in graph][:3]
    graph[loader] = {"class_type": "ModelPatchLoader", "inputs": {"name": patch}}
    graph[layout] = {"class_type": "InlaySceneLayout", "inputs": {
        "model": target["model"], "model_patch": [loader, 0], "layout_json": "",
        "strength": 1.0, "end_percent": 1.0,
    }}
    target["model"] = [layout, 0]
    if release_encoder:
        if source["class_type"] != "AnimaModGuidance" or "clip" not in source["inputs"]:
            raise ValueError("Releasing the encoder requires AnimaModGuidance directly before the sampler")
        main = graph[sampler]["inputs"]
        graph[release] = {"class_type": "InlayReleaseEncoder", "inputs": {
            "model": main["model"], "clip": source["inputs"]["clip"], "enabled": True,
        }}
        main["model"] = [release, 0]
    cfg["field_mappings"].extend({"nodeId": layout, "fieldName": field, "mappedAs": "custom"}
                                 for field in ("layout_json", "strength", "end_percent"))
    cfg["workflow_json"] = copy.deepcopy(graph)
    now = int(time.time() * 1000)
    cfg["imported_at"] = now
    dest.update(id=new_id, name=name, updated_at=now)
    return dest


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("source", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--patch", required=True, help="Regional LLLite filename, matching the block count of the model")
    p.add_argument("--id", required=True)
    p.add_argument("--name", required=True)
    p.add_argument("--sampler", default="7")
    p.add_argument("--release-encoder", action="store_true", help="Offload CLIP after Mod Guidance")
    args = p.parse_args()
    item = add_layout(json.loads(args.source.read_text(encoding="utf-8-sig")), args.patch, args.id, args.name,
                      args.sampler, args.release_encoder)
    with args.output.open("x", encoding="utf8") as f:
        json.dump(item, f, indent=2, ensure_ascii=False)

