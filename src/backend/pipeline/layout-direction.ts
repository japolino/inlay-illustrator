import { type BeatType, type LayoutMode } from "../../shared/contract/config.js";
import { type SceneLayout, readLayout, workInsideFigure } from "../../shared/scene-layout.js";

// Preserve each beat's visual job even when several beats share one prompt-writing guide.
const staging: Record<BeatType, [number, string]> = {
  everyday: [1, "Stage the exact task. Separate its tool from the user, trace the working arm into the handle, and show the supporting hand where visible. Keep some room for the ordinary setting."],
  intimacy: [0.85, "Block the distance between faces or hands first. Draw a shared item once. Give each person touching it a distinct contact. Preserve a gap if the gesture is unfinished."],
  tension: [0.9, "Keep visible space between threat and observer. Direct the line of sight into it. Use a cropped foreground obstruction only if present. No premature contact."],
  confrontation: [1.05, "Separate the two opposing silhouettes across a measurable gap. Preserve the specified near/far ratio and screen sides. Keep each weapon with its wielder."],
  action: [1.05, "Draw airborne limbs and trailing clothes along one line of motion. Foreshorten the near limb. Leave space to move into and keep the carried prop attached."],
  impact: [1.1, "Build outward from one contact coordinate. Trace both touching surfaces through it. Put the grip on the handle and the impact at the striking edge, with recoil in the body."],
  reaction: [0.75, "Use a cropped head, shoulder or hand. Leave room for the eyeline and omit the offscreen cause. A close crop can cross frame edges."],
  spectacle: [1.1, "Give the reveal a distinct outline. Use the scale ratio in the brief. In a deep shot a foreground shoulder may fill one edge while a far head is tiny. Protect the focal landmark."],
  aftermath: [0.85, "Repeat one established screen position or prop. Stage the changed state, preserve vacated space and show where an object has come to rest."],
};

export function layoutBrief(beat: BeatType, mode: LayoutMode = "auto") {
  if (mode === "off") return;
  const [normal, direction] = staging[beat];
  return { direction, auto: mode === "auto", strength: mode === "auto" ? normal : { soft: 0.7, balanced: 1, firm: 1.25 }[mode] };
}

export const layoutContract = `For each shot with a stage field add a ninth field layout, drawn by you. The shot's canvas is the SVG viewBox [width,height] in PIXELS, origin top left, x right, y down. Return SVG path data in JSON only. Never emit XML. Follow explicit camera, crop, empty side, screen positions and scale above any default. Read stage for this beat's blocking. The tags, camera and pose must describe this exact drawing in ordinary spatial language. Mention where and how the object is held. Never put coordinates in the prompt.
Preserve the visible signatures from the moment even with an empty actors list. Use a single total per gender, e.g. two adult men = "2boys, male focus, adult". Never stack counts. For a group use one phrase PER PERSON in cast, ordered from left to right. Bind clothing and equipment directly to their wearer ("samurai with red scarf on left, knight with blue cape on right"). Preserve those sides in pose. Use one continuous view. Avoid face details like eyes, teeth, stares and expressions in fight choreography, helmets, overhead tasks, distant and rear views. Convey emotion through posture there.
If the subject is distant or explicitly tiny, start view with "scenery, very wide shot, distant, full body" and draw the figure under one quarter of the frame height. For a vertical overhead task use "from above, overhead view, top of head, hands focus" and vp:null. Draw the crown AT an edge overlapping cropped shoulders, never a standing torso. Project the forearms inward towards the work. Prefer the bottom edge with left and right hands on their natural sides unless the moment specifies otherwise. Use a large enough tool silhouette to read. For a rear view say "from behind, facing away" and identify the back silhouettes. Keep an explicit camera request even if the default beat mentions another view.
Choose one vertical angle. Never combine "eye level" or "straight-on" with "from above" or "from below". Use "top of head" for hair seen from above. Reserve "crown" for actual royal headwear. Over a shoulder, start view with "from behind, over shoulder, back of head, facing away". Omit every expression, mouth and eye tag for an unseen face, even from a character anchor. For a profile facing right keep the nose, gaze and held object to the RIGHT of the head center. Reverse this for a profile facing left. For a near/far pair keep the far silhouette clearly detached from the near head. A fully occluded feature does not need a shape.
Match the head ellipse to the view FIRST. Use head diameter (twice ry) around 60–95% of canvas height for a close-up, 38–55% for a medium close-up, 20–32% for waist up and 10–16% for full body. Keep any stated crop or scale. Allow the near silhouette to exit the frame. Draw each held item exactly once. If a surface has a drawing or reflection, show only the requested subject on it.
Validate every interaction. The object must reach BOTH the gripping fingers and the target it touches. A shared cup at the lips must overlap the edge of the face as well as the hand. A tool handle goes through the palm. Give its working end a distinct silhouette and draw it touching the work. Both contact points belong in contacts. Keep a visible gap if the story says the object has not reached its target.
"layout":{"vp":[x,y],"regions":[{"label":"visible subject","head":[cx,cy,rx,ry],"shapes":["M x y L x y L x y Z",["s",width,"M x y L x y L x y"],["e",cx,cy,rx,ry]]}],"contacts":[[0,1,x,y,"right hand around handle"]]}
vp is the principal vanishing point, possibly off frame. For a straight overhead or flat detail use null. Project depth into the shapes themselves, using scale, occlusion and foreshortening. Draw 1 to 6 separate silhouettes in back-to-front paint order on an empty background. Each person is ONE region including hair, head (ellipse added automatically), torso, clothing, bent limbs and hands. Draw recognizable organic silhouettes with rounded joints. For each arm draw a thick round stroke through shoulder, elbow and wrist and a palm ellipse. Separate legs with space. Use 6 to 12 shapes per full figure. Head null for props, cropped-out heads or hands-only views. Give each key held object or creature its OWN region. Leave the background black. Omit furniture, architecture, windows, light rays, labels or tiny facial features. For an empty landscape with no distinct subject return layout:null.
Use absolute integer pixels, only filled closed M L ... Z paths, thick round open strokes ["s",width,"M ... L ..."] and ellipses ["e",cx,cy,rx,ry]. No curves, other commands or markup. Clip at most half a frame outside the canvas. Contacts are [first region index, second region index, x, y, short physical description], indices start at ZERO in paint order. Use [] when nothing touches. For every visible grip put a shared vertex in BOTH the hand stroke and prop handle at exactly the listed point, e.g. arm ends at 425 310 and the handle passes through 425 310. Do the same at a collision. Keep misses apart. Check that the hand, handle and any point of impact are on the correct sides before returning the frame. Do not copy the example coordinates.`;

/** Anima counts are totals. Repeating "1boy" after "2boys" can summon a third character. */
export function layoutCast(cast: string) {
  const counts = new Map<string, number>();
  const tags = cast.split(",").map(t => t.trim());
  const group = (tag: string) => {
    const match = /^([1-6])\s*(boys?|men|man|girls?|women|woman)$/i.exec(tag);
    if (!match) return;
    return { key: /^(?:girl|w)/i.test(match[2]!) ? "girls" : "boys", value: Number(match[1]) };
  };
  for (const tag of tags) {
    const count = group(tag);
    if (count) counts.set(count.key, Math.max(count.value, counts.get(count.key) ?? 0));
  }
  const distinct = new Set<string>();
  return tags.filter(tag => {
    const count = group(tag);
    if (!count) return true;
    if (distinct.has(count.key) || counts.get(count.key) !== count.value) return false;
    distinct.add(count.key);
    return true;
  }).join(", ");
}

// Hard silhouettes can turn narrow leg strokes into stick figures, or fuse a large
// foreground shoulder to the hands working behind it. Only soften these cases on Auto.
function autoStrength(layout: SceneLayout) {
  const { height, regions, contacts, strength } = layout;
  // A top-down work surface disappears when the entire task falls inside the torso.
  if (layout.beat === "everyday" && !layout.vp &&
      /\b(?:overhead|top[- ]down|from above|(?:steeply|straight|directly) down)\b/i.test(layout.camera) &&
      workInsideFigure(layout)) return 0.4;
  for (const { head, shapes } of regions) {
    if (!head) continue;
    const [, y, rx, ry] = head;
    if (2 * ry > height * 0.45 && contacts.length >= 2 &&
        regions.some(r => !r.head && r.shapes.some(s => s[0] === "e" && Math.max(s[3], s[4]) < height * 0.08))) {
      return Math.min(strength, 0.61);
    }
    if (2 * ry < height * 0.1 || 2 * ry > height * 0.25) continue;
    const legs = shapes.filter(s => s[0] === "s" && s[1] < rx * 0.9 &&
      s[3] > y + 2.6 * ry && Number(s.at(-1)) - s[3] > 2 * ry);
    if (legs.length >= 2) return Math.min(strength, 0.57);
  }
  return strength;
}

export function plannedLayout(
  raw: unknown, beat: BeatType, strength: number, camera: string, width: number, height: number, auto = false,
): SceneLayout | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const layout = readLayout({ ...raw, version: 1, width, height, beat, strength, camera });
  if (auto && layout) layout.strength = autoStrength(layout);
  return layout;
}

// Face inserts can appear when an action prompt asks for details too small for the planned heads.
// Filter the director's action tags only. Actor anchors, user text and artist presets stay intact.
export function layoutGesture(tags: string, layout: SceneLayout, view = "") {
  const largest = Math.max(0, ...layout.regions.map(r => r.head ? 2 * r.head[3] / layout.height : 0));
  const hidden = /\b(?:from behind|back of (?:the )?head|facing away|rear view|top of head)\b/i.test(view);
  if (!hidden && (largest >= 0.27 || !["action", "impact", "confrontation", "spectacle"].includes(layout.beat))) return tags;
  const face = /^(?:(?:gritted|gritting|clenched|clenching) teeth|[\w -]+ (?:eyes|stare|expression|pupils)|(?:stare|staring|glaring|gazing)(?: (?:ahead|forward|straight ahead|at (?:the )?viewer|intently))?|(?:mouth|eyes) (?:wide )?(?:open|closed)|(?:frown|smile|smirk|grimace))$/i;
  return tags.split(",").map(s => s.trim()).filter(s => !face.test(s)).join(", ") || tags;
}

