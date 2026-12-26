# Inlay Illustrator

Inlay Illustrator draws illustrations into your Lumiverse chats and manages the look of your characters. Version 0.10
replaces the old Lightboard pipeline of 0.9.x.

## What it does

- **Scene illustrations.** The chat model can plan illustrations as it writes, or a separate analyzer can plan them
  after the reply. Inlay sends each plan to your Lumiverse image connection, places the result between paragraphs
  and removes illustration markup from the next request.
- **Chat controls.** Under each reply: generate, reroll, retry and cancel, plus a revision pager. On each image: previous /
  next image, regenerate, and a click opens the zoom viewer.
- **Zoom viewer.** Image history, prompt editing, character coordinates, seed and size, artist and outfit choice,
  AI prompt edit, delete image or slot, and the accumulated chat state.
- **[Scene layout for Anima](integrations/comfyui/README.md)** is optional. The director draws people and props in
  the camera view, marks grips and impacts, and sends the silhouettes to ComfyUI. In zoom you can inspect the SVG,
  reframe the shot and adjust the strength before regenerating.
- **Character asset manager.** A full-screen workspace per character: roster (lorebook characters, custom characters,
  personas), prompt analysis from text or images, forms and outfits, reference images, outfit image generation,
  artist presets, per-character settings.
- **Count panel** in the chat: how many images per reply (fixed, range or automatic) and the scene preset.

## Setup

1. Install the extension and grant its permissions. `app_manipulation` is a privileged permission: an admin must
   approve it. Without it, the workspace opens in a full-screen float widget (`ui_panels`) instead.
2. Open the workspace and go to **Settings**.
3. **Model settings:** choose the Lumiverse connection profile (and model) for the analyzer. JSON mode and a vision
   model give the best results. Use **Message test** to check it.
4. In **Image generation model settings**, choose your Lumiverse connection. NovelAI V5 and V4.5 use structured
   character prompts and coordinates. For V5 Full, Full Medium and Curated, **Enable reference** is a separate opt-in.
   It sends selected images to NovelAI. Set the reference type, strength (0–5) and optional outfit preference.
   With multiple references off, the planner can select a depicted character when several have references.
   ComfyUI gets a flat prompt and can also receive character references and a scene layout when the workflow supports them.
5. In the workspace, select the character, register the roster entries you want illustrated, and run the prompt
   analysis on the **Assets** or **Prompts** tab.
6. In the **Inlay Illustrator** drawer, choose **Generation mode**. This setting applies across chats.

## When images appear

- **Simultaneous** uses Asset Maid 0.9.94's V5 instructions in the chat request. The chat model writes a hidden
  scene plan after each illustrated passage. Inlay starts an image as soon as it receives a complete plan and shows
  it when the image is ready. Use streaming in the chat connection to see images before the reply finishes.
  The count panel uses your fixed count or range. Your split count is preserved for Auto.
- **Auto** has a separate analyzer plan the images once the reply is complete. Use this mode for split analysis.
- **Manual** waits until you click the illustration control.

Simultaneous hides scene plans while the reply streams. **Continue** keeps the illustrations already in the
reply and generates only the new ones. Changing the generation mode leaves your composition preset and image
provider intact.

Inlay uses the **Presets** permission to read the current chat's context and reply limits. It never edits your
presets. When a context limit is available, Inlay estimates the space needed for the chat, illustration instructions
and reply. If they would exceed that limit, Inlay shows a notice and skips illustrations for that reply. You can
still illustrate the saved reply manually.

Inlay keeps automatic progress in the toast until images are ready. It keeps the visible paragraph in place when
an image appears above it and follows the bottom if you were already there. On renderers without paragraph
boundaries the preview may appear at the end. The finished reply reuses matching previews. Cancelling removes
temporary images.

## NovelAI V5 character tags and art direction

Inlay keeps character tags with a series qualifier such as `(re:zero)` by default. No lookup is required.
For optional shot composition, open **Settings → Image model → Art direction**. It works with Simultaneous,
Auto and Manual. Illustration and Comic both support character verification and nearby chat context.
Comic uses each panel’s own camera and keeps the page layout. Group refinement applies to single illustrations.
Verification also offers a separate switch to start the first identity check while a reply streams.
All switches start off. See [NovelAI V5 art direction](docs/novelai-art-direction.md) for examples,
extra planner calls and the information sent to NovelAI autocomplete.

## Open the workspace

- Drawer tab **Inlay Illustrator** → **Open Inlay Illustrator**.
- Input-bar action **Inlay Illustrator**.
- Click an illustration in a message to open the image viewer (zoom) on that chat's images.

The count toggle above the composer sets how many images a message gets. Its expanded panel also has a button that
illustrates the latest reply (or rerolls it when it has images). The drawer tab sets the screen corner of the toggle and
its toast stack.

## V6 automatic direction and progressive images

Choose **Auto · JEV (V6)** from the scene menu in the count panel. This is opt-in and applies across chats.
It sends excerpts around candidate paragraph gaps to the configured Lumiverse decision connection.
JEV identifies each beat independently of the existing character roster setting. The analyzer chooses which gaps to
illustrate and receives the corresponding directions, plus framing cues from up to three preceding illustrations on
the active chat path.

In **Settings → Model**, map Everyday, Intimacy, Tension, Confrontation, Action, Impact, Reaction, Spectacle and Aftermath to your own Atelier illustration
guidelines or leave the built-in choices. For a two-style setup, map Everyday and Intimacy to a quiet style, and
Action and Spectacle to a dynamic one. Tension can keep its built-in direction. A missing mapping uses the built-in
direction. If JEV fails, the run uses your last manual style. Selecting a manual style in chat turns Auto off.
V6 applies each guideline’s system rules to its own shots. A first-person shot can require the persona’s hands
while the next shot shows their face. The cast, outfits and image count stay shared. Split analysis and retries
keep the original slot assignments. Comic layouts stay manual. V6 is the direction layer and works with the existing
V5 analyzer and image providers.

With Auto and the ComfyUI Anima format, **Cinematic prompts for Anima** uses the configured analysis
connection for one additional request per group of up to five eligible shots. It sends the selected
passages, nearby context, framing cues and visible cast notes to compose each frame. The shot stays
at its original paragraph. Guidelines with system rules keep their original prompts. A failed request
or malformed shot keeps its original prompt and shows a warning. Turn this option off in **Settings → Model**
to skip the extra requests. Manual direction and NovelAI don't use this pass.

Confrontation establishes the gap between opponents. Impact asks for contact and a visible consequence.
Reaction isolates the response. Aftermath returns to the changed setting. Spectacle handles changes of scale,
and Tension handles anticipation. During a run the director can reuse a character's visible appearance
tags across shots with the same form and outfit. Cropped views can retain only the visible details.
This is text conditioning. It cannot guarantee the same face or exact contact geometry in every render.

To match the widescreen studies, set a custom size of 1280 × 720 in the ComfyUI profile, use Euler with
the simple scheduler, 24 steps and CFG 4, and set the Anima positive prefix to
`masterpiece, best quality, very aesthetic, anime screencap, scenery, cinematic lighting`.

For ComfyUI workflows with a mapped InlayMix3 prefix, start an Anima artist title with [Full] followed by a space to
replace the matching default style with the preset's full prompt. Include quality and LoRA tags in that preset.
Ordinary artist entries still add to the default style.

## Known gaps

- Unique tag search (Danbooru) and community preset sharing are not available.
- All LLM calls go through Lumiverse connection profiles: there are no direct provider settings, prompt caching or PDF
  transport.
- Settings and character data from 0.9.x are not migrated. Old 0.9.x images stay in the messages but have no controls.
- The UI is in English only.

## Development

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
bun run build
```

`build` compiles the scoped Tailwind CSS, type-checks the runtime code and bundles `dist/backend.js` (readable) and
`dist/frontend.js` (minified, identifiers kept). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
[docs/BACKEND.md](docs/BACKEND.md) and [docs/CONTRACT.md](docs/CONTRACT.md), and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution.

## Credits

The analyzer, prompt engine and workspace design are ported from the RisuAI plugin
[Asset Maid](https://github.com/acahaAM/Asset-Maid) by acahaAM. The generation, asset analysis and automatic character/outfit engines
follow [0.9.94](https://github.com/acahaAM/Asset-Maid/commit/0eafd3f195e05526e5a383f715cd932af4da3187).
Inlay keeps its own Lumiverse UI, storage, streaming and provider adapters for NovelAI and ComfyUI.
