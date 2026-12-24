"""Offline tests. Run with Python and Pillow, without importing the ComfyUI server."""
import copy
import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from add_layout import add_layout
from InlaySceneLayout import InlayReleaseEncoder
from InlaySceneLayout.raster import rasterize


def entry():
    graph = {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {}},
        "5": {"class_type": "InlaySnapRef", "inputs": {"model": ["1", 0]}},
        "7": {"class_type": "SpectrumKSampler", "inputs": {"model": ["11", 0]}},
        "10": {"class_type": "DCWModelPatch", "inputs": {"model": ["5", 0]}},
        "11": {"class_type": "AnimaModGuidance", "inputs": {"model": ["10", 0], "clip": ["1", 1]}},
        "50": {"class_type": "SnapIris", "inputs": {"model": ["1", 0]}},
    }
    return {"id": "old", "config": {
        "workflow_format": "api_prompt", "workflow_json": copy.deepcopy(graph),
        "workflow_api_json": graph, "field_mappings": [{"nodeId": "5", "fieldName": "weight", "mappedAs": "custom"}],
    }}


class WorkflowTest(unittest.TestCase):
    def test_additive_and_preserves_iris(self):
        old = entry()
        guided = add_layout(old, "regional.safetensors", "new", "Test", release_encoder=True)
        self.assertEqual(old, entry())
        graph = guided["config"]["workflow_api_json"]
        self.assertEqual(graph, guided["config"]["workflow_json"])
        self.assertEqual(graph["50"], old["config"]["workflow_json"]["50"])
        self.assertEqual(graph["10"]["inputs"]["model"], ["52", 0])
        self.assertEqual(graph["52"]["inputs"]["model"], ["5", 0])
        self.assertEqual(graph["52"]["inputs"]["layout_json"], "")
        self.assertEqual(graph["51"]["inputs"]["name"], "regional.safetensors")
        self.assertEqual(graph["7"]["inputs"]["model"], ["53", 0])
        self.assertEqual(graph["53"]["inputs"]["model"], ["11", 0])
        self.assertEqual(graph["53"]["inputs"]["clip"], ["1", 1])
        fields = guided["config"]["field_mappings"]
        self.assertEqual(fields[:1], old["config"]["field_mappings"])
        self.assertIn({"nodeId": "52", "fieldName": "layout_json", "mappedAs": "custom"}, fields)
        with self.assertRaises(ValueError):
            add_layout(guided, "regional", "double", "Duplicate")

    def test_rejects_reuse_different_graphs_and_cycles(self):
        original = entry()
        with self.assertRaises(ValueError):
            add_layout(original, "x", "old", "Copy")
        original["config"]["workflow_api_json"]["10"]["inputs"]["model"] = ["11", 0]
        with self.assertRaises(ValueError):
            add_layout(original, "x", "new", "Copy")
        original["config"]["workflow_json"]["10"]["inputs"]["model"] = ["11", 0]
        with self.assertRaises(ValueError):
            add_layout(original, "x", "new", "Copy")

    def test_only_release_given_encoder(self):
        mm = SimpleNamespace(unload_model_and_clones=Mock())
        clip = SimpleNamespace(patcher=object())
        fake = {"comfy": SimpleNamespace(model_management=mm), "comfy.model_management": mm}
        with patch.dict("sys.modules", fake):
            model = object()
            release = InlayReleaseEncoder().release
            self.assertEqual(release(model, clip, False), (model,))
            mm.unload_model_and_clones.assert_not_called()
            self.assertEqual(release(model, clip, True), (model,))
            mm.unload_model_and_clones.assert_called_once_with(clip.patcher, unload_additional_models=False)


class RasterTest(unittest.TestCase):
    sample = dict(version=1, width=128, height=80, strength=1.1, regions=[
        [["p", -5, 20, 40, 20, 40, 50, 0, 50], ["s", 6, 12, 26, 70, 26, 74, 36]],
        [["e", 32, 25, 9, 8]],
    ])

    def test_clipping_paint_order_and_round_caps(self):
        image, weight = rasterize(json.dumps(self.sample))
        self.assertEqual(weight, 1.1)
        self.assertEqual(image.size, (128, 80))
        self.assertEqual(image.getpixel((0, 25)), (255, 64, 64))
        self.assertEqual(image.getpixel((30, 24)), (64, 128, 255))
        self.assertEqual(image.getpixel((74, 38)), (255, 64, 64))
        self.assertEqual(image.getpixel((118, 76)), (0, 0, 0))

    def test_bad_plans_are_rejected_before_sampling(self):
        for fields in ({"width": True}, {"height": 50000}, {"strength": float("nan")},
                       {"regions": []}, {"regions": [[["s", 5, 1, 2, 4, 99999]]]},
                       {"regions": [["<image>"]]}, {"regions": self.sample["regions"] * 5},
                       {"regions": [[["e", 15, 12, 2, 4]] * 26]},
                       {"regions": [[["e", -31, 15, 4, 4]]]}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                rasterize(json.dumps({**self.sample, **fields}))
        with self.assertRaises(ValueError):
            rasterize(" " * 25000)


if __name__ == "__main__":
    unittest.main()

