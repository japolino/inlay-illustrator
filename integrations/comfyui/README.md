# Scene layout for Anima

The director plans a single view for each illustration. It describes the shot and draws a small set of SVG silhouettes in the same response. ComfyUI uses their placement, size and overlap as a regional guide. Dialogue, artist tags, contact labels and camera notes stay out of the guide.

## Use a saved layout workflow

1. In **Inlay → Settings → Model settings**, select the analyzer and decision connections. Enable **Automatic scene direction** and **Cinematic prompts for Anima**.
2. In **Image generation model settings**, select a ComfyUI connection and the layout entry under **Saved workflow**. Check for **Scene layout · Ready**. The workflow selection applies only to Inlay.
3. Illustrate a new reply or request new illustrations. For a quick test, try *Two travelers seen from behind frame a distant rider on the far shore. The traveler on the left wears a red scarf. The one on the right wears a blue cloak.*
4. Open a generated image and choose **Layout → Shot plan**. Fade the guide in, select a region to isolate it, and compare the numbered contacts to the image. **Save regional map as SVG** exports the drawing with its black background. The white guides and numbers are annotations in the viewer.
5. Use **Adjust shot** for a pan, zoom or strength change. Select a person or prop first for **Adjust selection**. Drag in the image, or use the arrows and scale buttons. Objects connected by a grip or collision move together. **Done** keeps an edit pending in this zoom session. **Reset layout** restores the original. Fix the seed before regenerating for a direct comparison. Regenerating creates a new entry with its own plan and leaves the original intact.
6. Clear **Reuse layout when regenerating** for a prompt-only reroll. To return to your old workflow, select it again under **Saved workflow**.

A drawing is available on entries generated with a valid plan. Selecting a layout workflow does not create drawings retroactively. A saved drawing can still be inspected and exported when the current workflow cannot use it. Manual direction, infill, existing revision routes and special Atelier system rules retain their existing paths.

## Choose how strongly to guide the image

Open **Model settings → Scene layout strength by beat**. Each row controls one kind of moment. The decision model routes each candidate gap. The analyzer chooses shots and the director draws up to two per request, using the current cast, prior framing and selected guideline. Longer replies can take more planning calls.

| Beat | What the plan emphasizes | Auto |
| --- | --- | ---: |
| Everyday | Tools, hand position, space for the setting | 1.00 |
| Intimacy | Distance between people, shared objects | 0.85 |
| Tension | Unoccupied space before movement | 0.90 |
| Confrontation | Near and far positions, eyelines, the gap between sides | 1.05 |
| Action | Motion, foreshortening and space ahead | 1.05 |
| Impact | Grips and the striking surfaces at contact | 1.10 |
| Reaction | A close crop and room for a gaze | 0.75 |
| Spectacle | Contrast in scale and a clear outline for the reveal | 1.10 |
| Aftermath | A changed object or empty position in the scene | 0.85 |

Auto can reduce the weight to 0.57 for very thin leg strokes, 0.61 for crowded small details behind a large foreground head, or 0.40 when every contact in a top-down everyday task falls inside the same body shape. These are empirical starting values. **Soft** uses 0.70, **Balanced** 1.00 and **Firm** 1.25. A fixed choice bypasses the automatic reductions. **Prompt only** skips drawing for that beat. In zoom, the range 0.40–1.50 applies to a single reroll. The workflow multiplier is applied independently and the final weight is capped at 1.75.

## Install the ComfyUI nodes

Use a ComfyUI version with `ModelPatchLoader` and `comfy_extras.nodes_model_patch.AnimaLLLiteApply`. Copy [InlaySceneLayout](InlaySceneLayout/) into the active custom node directory. If your launcher uses a whitelist, include that directory name. The nodes use the existing ComfyUI Python environment with Pillow, NumPy and PyTorch. Restart an idle server and confirm that both `InlaySceneLayout` and `InlayReleaseEncoder` are available in `/object_info`.

Use an Anima **regional** LLLite patch compatible with the diffusion model. The tested expanded model has 40 blocks and uses the locally adapted `anima_regional_4335_map40.safetensors` under `models/model_patches`. This repository does not include the weights. Check compatibility again when changing base models.

### Copy an existing workflow

[add_layout.py](add_layout.py) accepts a single Lumiverse saved workflow entry with matching API-format graphs in `config.workflow_json` and `config.workflow_api_json`. It writes a new entry to a new file. It never opens the database. For the tested workflow the sampler is node 7.

```sh
python add_layout.py original-entry.json scene-entry.json --id anima-layout --name "Anima Scene Layout" --patch anima_regional_4335_map40.safetensors --sampler 7 --release-encoder
```

Use `--release-encoder` only when Anima Mod Guidance directly precedes the sampler. It releases that CLIP instance after conditioning to reduce peak memory use on smaller cards. Keep the original CLIP loader device for LoRA compatibility. The helper supports KSampler, KSamplerAdvanced and SpectrumKSampler. It preserves the original reference, dynamic LoRA and postprocessing branches.

Alternatively, copy the API graph into a second saved workflow in Lumiverse. Connect the regional patch and the model after reference conditioning to **Inlay • Scene layout (Anima regional)**. Route its model output to the main model chain before DCW or Mod Guidance. Keep separate detail or eye passes on their original model. You can connect the second output to a preview to inspect the actual RGB map. Map these fields on exactly one layout node.

| Input | Mapping | Default |
| --- | --- | --- |
| `layout_json` | custom | empty string |
| `strength` | custom | 1.0 |
| `end_percent` | custom | 1.0 |

Keep the existing prompt, negative, size, seed and reference mappings. SnapRef uses the independent `init_image` mapping. A missing or disabled reference does not disable the layout. The optional workflow strips the bundled emphasis on detailed eyes when it would compete with the composition. Explicit art overrides and full LoRA profiles take priority.

## Interpretation and fallback

The director emits absolute paths inside JSON. Inlay accepts bounded geometry and stores a normalized plan in the image record. It validates up to six regions and eight contacts. Markers can snap to nearby overlap within 3.5% of the short edge. An impossible contact, unsupported drawing or invalid aspect ratio causes the affected frame to use its prompt alone. A blank guide passes the model through. A missing patch or node is a workflow error and requires a working installation.

The node receives only the dimensions, weight and numeric shapes. It draws the colors in layer order on a black canvas. The map constrains broad placement. A vanishing point helps inspect the drawing and the shot description carries the intended angle. Exact perspective, fingers, left and right hands, clothing identity, weapon type and gaze can still drift. Try reducing strength if figures look rigid, increasing it if the composition drifts, or rephrasing an ambiguous prompt. A selected region moves with every region connected by a marked contact.

An active map uses an uncompiled model clone when the main loader applies a torch.compile wrapper. The original workflow keeps its compile settings. Cold loads, additional reference encoders, LoRAs and memory pressure can make timings vary considerably. The first frame includes planning time. Use the same prompt and fixed seed when measuring changes.

## Validate the integration

Run `bun run typecheck`, `bun run test` and `bun run build` at repository root. In this directory run `python -m unittest test_scene_layout.py` with Pillow available. For an end-to-end check, compare the saved plan with the last ComfyUI job, confirm that a plain reroll has an empty `layout_json`, and verify that changing the workflow in Inlay leaves the connection's own default intact.
