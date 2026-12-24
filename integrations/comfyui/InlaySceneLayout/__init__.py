"""Optional, per-shot regional control for Inlay Illustrator with Anima LLLite."""
import logging
from .raster import rasterize


class InlaySceneLayout:
    CATEGORY = "Anima/Inlay"
    RETURN_TYPES = ("MODEL", "IMAGE")
    RETURN_NAMES = ("model", "regional_map")
    FUNCTION = "apply"
    DESCRIPTION = "Draw Inlay's SVG silhouettes into an Anima regional map. An empty layout leaves the model untouched."

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model": ("MODEL",),
            "model_patch": ("MODEL_PATCH",),
            "layout_json": ("STRING", {"default": "", "multiline": True, "dynamicPrompts": False}),
            "strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.5, "step": 0.05}),
            "end_percent": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
        }}

    def apply(self, model, model_patch, layout_json, strength, end_percent):
        import numpy as np
        import torch
        if not layout_json.strip() or strength == 0 or end_percent == 0:
            return model, torch.zeros((1, 64, 64, 3), device="cpu")
        try:
            image, weight = rasterize(layout_json)
        except (ValueError, TypeError, OverflowError, RecursionError):
            logging.warning("[Inlay] Bad layout geometry. Rendering with the original model.")
            return model, torch.zeros((1, 64, 64, 3), device="cpu")

        from comfy.patcher_extension import WrappersMP
        from comfy_extras.nodes_model_patch import AnimaLLLiteApply
        # Dynamic attention patches change per frame. Keep the loader and the separate Iris pass untouched.
        if model.get_wrappers(WrappersMP.APPLY_MODEL, "torch.compile"):
            model = model.clone()
            model.remove_wrappers_with_key(WrappersMP.APPLY_MODEL, "torch.compile")
            model.model_options.pop("torch_compile_kwargs", None)
        pixels = torch.from_numpy(np.array(image, dtype=np.float32) / 255.0).unsqueeze(0)
        effective = min(strength * weight, 1.75)
        result, = AnimaLLLiteApply().apply_patch(model, model_patch, pixels, effective, 0.0, end_percent)
        logging.info("[Inlay] Scene layout applied at %sx%s, strength %.2f, end %.2f", *image.size, effective, end_percent)
        return result, pixels


class InlayReleaseEncoder:
    """Free just this shot's text encoder, after all conditioning and before the sampler."""

    CATEGORY = "Anima/Inlay"
    RETURN_TYPES = ("MODEL",)
    FUNCTION = "release"
    DESCRIPTION = "Place after Anima Mod Guidance to leave space for reference, layout and LoRA weights on small GPUs."

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model": ("MODEL",),
            "clip": ("CLIP",),
            "enabled": ("BOOLEAN", {"default": True}),
        }}

    def release(self, model, clip, enabled):
        if enabled:
            import comfy.model_management as mm
            unload = getattr(mm, "unload_model_and_clones", None)
            if unload is not None:
                unload(clip.patcher, unload_additional_models=False)
                logging.info("[Inlay] Released the text encoder before sampling")
            else:
                logging.warning("[Inlay] This ComfyUI build manages encoder memory automatically")
        return (model,)


NODE_CLASS_MAPPINGS = {"InlaySceneLayout": InlaySceneLayout, "InlayReleaseEncoder": InlayReleaseEncoder}
NODE_DISPLAY_NAME_MAPPINGS = {
    "InlaySceneLayout": "Inlay • Scene layout (Anima regional)",
    "InlayReleaseEncoder": "Inlay • Release text encoder",
}

