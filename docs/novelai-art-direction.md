# NovelAI V5 art direction

Inlay preserves character tags with a colon in the parenthesized series name by default. For example, a character tag ending in `(re:zero)` survives catalog validation, including during Simultaneous generation. This works locally, requires no extra calls and leaves the rules for other catalog fields intact.

For creative controls, open **Inlay Illustrator → Settings → Image model** with a NovelAI V5 image connection selected. All switches start off. **Art direction** enables shot composition and reveals three independent options. **Verify character tags** also reveals **Start verification early**. Turning off a parent switch bypasses its options while keeping your choices for later.

## Simultaneous generation

With **Art direction** on, the chat model adds shot details to each hidden illustration plan as it writes the reply. Inlay can start the image when that plan closes. It uses the plan directly and counts the extra instructions toward the chat context limit. With streaming off, Inlay processes the plans after the reply arrives.

If you enable **Verify character tags** or **Refine group scenes**, the planner selected in the analysis settings handles those extra checks. Each new cast member or group shot can trigger more work during streaming. Inlay shares pending and finished checks across matching previews and the final reply. **Continue** keeps the existing images and processes the new plans. A later reply can require fresh checks.

In Auto and Manual, the selected planner supplies the initial shot details as part of normal analysis.

## Art direction

The planner chooses the visual turning point, camera, lighting, and an English caption for each illustration. The initial split request labels valid paragraph positions with their actual slot numbers. A uniquely named, eligible library character can remain available even if the roster selector missed them. Mentioning someone never forces them into a frame.

The same call supplies the ordinary Asset Maid plan. The extra composition is attached to that slot after normal character, form, and costume selection. Weighted artist groups remain intact. For this request only, conflicting plain backdrop tags can be removed. Ink presets can also drop conflicting unweighted blur and screentone exclusions. The saved artist presets remain unchanged.

### Comic pages

Art direction works in **Illustration** and **Comic**. For a comic page, the model plans how the eye moves through the panels, then describes the angle, distance, focal action and light in each panel’s own instruction. Comic keeps its frame, panel limits, reading order, dialogue settings and cross-panel effects. The normal planning request carries these directions.

**Verify character tags** checks a recurring character with the cast. Inlay matches the result to each appearance using its actor, form, panel and placement. A person can speak in one panel and be seen from behind in another. Each appearance keeps its own pose, crop, center and speech bubble. If a placement is ambiguous, Inlay leaves that caption as composed. **Start verification early** uses the same safeguards in both modes.

## Verify character tags

Use this when the cast includes published characters. After a plan selects a cast, the configured planner identifies the series and depicted form for up to 12 eligible subjects. It sees their short names and aliases, any proposed character tag, and up to 24,000 characters from the current scene. This costs one extra planner call per new batch of eligible subjects and sometimes a second call to distinguish similar spellings. A planning retry can repeat the check.

An open Lumiverse tab sends short candidate tag or name queries and the image model ID to NovelAI’s public autocomplete. These requests omit cookies, credentials, the page address, and the scene. Keep this setting off if those names should stay local. The extension checks spelling, series and variant before accepting a result. It ignores popularity as a selection criterion. If the lookup fails, unconfirmed new identities keep their physical descriptions. The job log reports the number of matches.

Inlay saves confirmed tags in new automatic profiles. With an existing automatic, untagged single-form character, it applies the tag to the render and leaves the stored profile alone. A single plain tag that copies the automatic profile’s full name is also eligible for a spelling check. Inlay keeps an exact autocomplete match. If none exists, a correction needs a unique close spelling and a second planner vote. The correction applies to the render only. Manual profiles, custom aliases, qualified tags, personas and multiple saved forms stay under your control.

Some catalog tags use a role shared by several characters, such as `archer (fate)`. For a new character Inlay can check such an alias when the full label, recognition keys, proposed tag and planner agree on the person and role. It requires an exact catalog hit and a separate planner vote naming the depicted incarnation. A conflicting cast member, a different form or an uncertain vote blocks that match. Inlay does not add alternative names to the library from autocomplete.

The same user can reuse verified matches for unchanged automatic forms for up to an hour in memory. A restart clears the cache. A saved character tag remains available even when you turn the switch off. Edit the character’s identity group to override it.

The renderer keeps the confirmed tag with its actor and can favor a few defining features over generic anatomy. The planner may still misidentify an ambiguous name. A correct tag cannot force a particular costume, age, expression, pose or likeness in every seed.

When a verified actor’s face is clearly visible, Inlay can keep up to two distinctive details already present in the actor’s appearance, such as freckles or a facial scar. This works even when group refinement is off. It adds no model calls. The extra details exclude colors and respect hidden faces, cropped shots and negative prompts.

### Start verification early

This switch requires **Verify character tags**. In Simultaneous, the configured planner can start identifying the cast before the first illustration block closes. It receives the opening paragraph and short names, aliases, sex and proposed tags for up to four new characters. The early check excludes previous messages, library descriptions, wardrobe and camera instructions. Public autocomplete, image requests and library updates still wait for the ordinary processing of the completed block.

Only a continuous, ordinary reply with a single plain opening paragraph, a complete new roster and a proposed character tag qualifies. Existing casts, Continue, incomplete rosters and other layouts use normal timing. An exact match of the private request and planner route lets the completed scene reuse the pending or finished check. A valid empty result counts as a completed check.

Inlay discards a mismatched answer and cancels pending work on interruption, a gap in the stream or a changed target. A failed or mismatched early check can require one ordinary planner call. The provider may charge for text it has already received, including a partial reply that never finishes. Leave this option off to send only completed blocks for verification.

## Refine group scenes

Group refinement applies only to single illustrations. Comic keeps the positions chosen for each panel. The planner sees a short description of the moment and the assembled appearance, wardrobe, and gesture tags for the chosen cast. It can select visible details, change the framing and place subjects in the image. Character tags, artist weights, negative prompts, chosen references and the sampling settings stay under Inlay's control. The chosen coordinate mode still applies.

This costs one extra planner request per group of up to four eligible frames in the same batch. Split analysis sends individual frames. It can prepare two group requests at a time while the image queue continues in its original order. It compares each prepared request with the final cast, framing and costume before using it. Cancellation stops queued work, though a planner may already have billed a request that started. No extra image is rendered. The pass targets two to six characters in the default scene preset, and skips hidden identities, custom directions and unsupported prompt formats. A missing actor, invalid placement or service failure leaves the first composition in place. Cancelling the job or changing the target still stops the run.

## Include nearby chat context

In Auto and Manual, the initial or single-pass planner can receive the associated user message and previous assistant reply, if available, as continuity evidence. The two share a limit of 8,000 characters with priority given to the user message. This option sends extra text to the configured planner. In Simultaneous, the chat model uses the history already in its request. Inlay can match names from the previous reply to eligible roster entries without copying that reply into the instructions.

## Scope and limitations

These options affect newly planned NovelAI V5 illustrations and comic pages. V4.5, ComfyUI, direct edits, POV mode and previously generated images keep their existing paths. Enabling an option changes the individual request only. The base instructions and saved presets stay untouched.

To check a result, inspect the positive prompt, character captions and centers recorded in History. A reference point locates a character approximately. It cannot force the exact position of fingers or the joint between a hand and a prop. Complex contacts are worth checking at full resolution.
