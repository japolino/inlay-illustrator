import { listNovelAIArtists, resolveNovelAIArtistSelection, type InlayConfig } from "../../shared/contract/index.js";
import type { BatchItem } from "../../engine/compose/batch.js";
import { type ArtDirection, type Shot } from "./novelai-direction.js";
import type { Span } from "./outfit-visibility.js";
import { identityFor, type VerifiedIdentity } from "./novelai-identity.js";
import { obscuredFace, visibleFaceMarks } from "./novelai-face-marks.js";

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => v && typeof v === "object" && !Array.isArray(v) ? v as Rec : {};
const str = (v: unknown) => typeof v === "string" ? v : "";

export function span(r: unknown, source: string): Span | undefined {
  const { start, end } = rec(r);
  if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return;
  return start >= 0 && end > start && end <= source.length ? { start, end } : undefined;
}

/** Split only between complete tags. Preserve numeric weight groups, escaped commas and titles. */
export function fragments(s: string): string[] {
  const result: string[] = [];
  let start = 0, depth = 0, weight = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === ":" && s[i + 1] === ":") { weight = !weight; i++; }
    else if (s[i] === "(") depth++;
    else if (s[i] === ")") depth = Math.max(depth - 1, 0);
    else if (s[i] === "," && !depth && !weight) {
      result.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(s.slice(start).trim());
  return result.filter(Boolean);
}

export function inkStyle(s: string): boolean {
  return fragments(s).some((t) => !/^-/u.test(t) && /(?:^|::|,)\s*(?:monochrome|greyscale|grayscale|black and white)\s*(?:$|::|,)/iu.test(t));
}

/** Use the same fallback as the painter when the card inherits a global artist. */
export function selectedInkStyle(config: InlayConfig, artistId?: string): boolean {
  const artists = config.characterPrompt;
  const { id } = resolveNovelAIArtistSelection(artists, artistId);
  return inkStyle(listNovelAIArtists(artists.artistPrompts).find((entry) => entry.id === id)?.prompt ?? "");
}

function cleanArtSegment(source: string, range: Span | undefined, remove: RegExp) {
  if (!range) return { value: source, range };
  const original = source.slice(range.start, range.end);
  const tags = fragments(original);
  const keep = tags.filter((t) => !remove.test(t));
  if (!keep.length || keep.length === tags.length) return { value: source, range };
  const replacement = keep.join(", ");
  return {
    value: source.slice(0, range.start) + replacement + source.slice(range.end),
    range: { start: range.start, end: range.start + replacement.length },
  };
}

/** Render a single, coherent visual sentence before per-actor captions. Keep the native
 * count, artist weights, setting tags, framing and all non-camera custom instructions. */
export function composeShot(positive: string, negative: string, segments: Rec, executed: Rec, shot: Shot) {
  const pos = span(segments.artistPositive, positive);
  const neg = span(segments.artistNegative, negative);
  const artist = pos ? positive.slice(pos.start, pos.end) : "";
  const ink = inkStyle(artist);
  const tone = ink && /\bscreentones?\b/iu.test(artist);
  const { value: base, range: nextPos } = cleanArtSegment(positive, pos, ink ? /^(?:simple background|depth of field)$/iu : /^simple background$/iu);
  const { value: uc, range: nextNeg } = cleanArtSegment(negative, neg,
    tone ? /^(?:halftone|screentones?|negative space)$/iu : /^negative space$/iu);
  const lane = rec(executed.global);
  const sentences = Array.isArray(lane.instructions) ? lane.instructions.map(str).filter(Boolean) : [];
  const suffix = "\n" + sentences.join(" ");
  const known = sentences.length && base.endsWith(suffix) && suffix.length <= base.length - (nextPos?.end ?? 0);
  const tags = known ? base.slice(0, -suffix.length) : base;
  const native = new Set((Array.isArray(executed.ledger) ? executed.ledger : []).flatMap((r) => {
    const v = rec(r);
    return v.semanticId === "camera.instruction" || v.semanticId === "scene.location.instruction" ? [str(v.value)] : [];
  }));
  const extra = known ? sentences.filter((t) => !native.has(t)) : [];
  const focus = shot.focus.filter((t) => t.split(/\s+/u).length <= 5);
  const accents = focus.length ? ["1.4::" + focus.join(", ") + "::"] : [];
  const seen = new Set([...fragments(tags), ...focus].map((v) => v.toLowerCase()));
  const additions = [...shot.tags, ...(ink ? ["pen and ink", "crosshatching", "deep blacks"] : [])];
  for (const t of additions) {
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    accents.push(t);
  }
  const header = [tags.trimEnd().replace(/,\s*$/u, ""), ...accents].filter(Boolean).join(", ");
  return {
    positive: [header, [shot.caption, ...extra].join(" ")].filter(Boolean).join("\n"),
    negative: uc,
    segments: { ...segments, ...(nextPos ? { artistPositive: nextPos } : {}), ...(nextNeg ? { artistNegative: nextNeg } : {}) },
  };
}

/** Fix conflicts between a persistent costume and the current pose. Restrict
 * this to removable accessories with explicit evidence from this wearer. */
const accessories = [
  { item: "(?:helmet|helm)", attached: /\bchin ?strap\b/iu },
  { item: "(?:eyeglasses|spectacles|glasses|sunglasses)" },
  { item: "hat" },
  { item: "mask" },
  { item: "crown" },
].map(({ item, attached }) => ({
  action: new RegExp("\\b(?:(?:hold|carry|clutch|grip|cradl|remov|tuck|dangl)\\w*|took off|takes off)\\b[^,.;\\n]{0,46}\\b" + item + "\\b|\\b" + item + " (?:in (?:one |his |her |their )?(?:left |right )?hand|under (?:his |her |their )?arm)\\b", "iu"),
  name: new RegExp("\\b" + item + "\\b", "iu"), attached,
}));

export function reconcileAccessory(prompt: string, outfit: Span | undefined) {
  if (!outfit) return;
  const before = fragments(prompt.slice(0, outfit.start));
  const tags = fragments(prompt.slice(outfit.start, outfit.end));
  const [tail, ...instructions] = prompt.slice(outfit.end).split("\n");
  const pose = fragments(tail ?? "");
  const notes = [...pose, ...instructions].filter((s) => !s.includes("#"));
  const apply = (prefix: string[], costume: string[], action: string[]) => {
    const base = prefix.join(", "), clothes = costume.join(", ");
    const start = base ? base.length + 2 : 0;
    return {
      prompt: [[base, clothes, ...action].filter(Boolean).join(", "), ...instructions].join("\n"),
      segment: clothes ? { start, end: start + clothes.length } : undefined,
    };
  };
  for (const { name, action, attached } of accessories) {
    const garment = tags.find((v) => name.test(v));
    if (!garment || /::|[{}<>#]|(?:^|\s)(?:without|no|holding)\s/iu.test(garment)) continue;
    const held = notes.some((s) => action.test(s) && !/\b(?:another|other|someone|extra|spare|wearing|not|never)\b|['’]s\b/iu.test(s));
    if (!held || notes.some((s) => name.test(s) && /\b(?:worn|wearing|on (?:his |her |their )?head)\b/iu.test(s))) continue;
    const rest = tags.filter((v) => !name.test(v) && !attached?.test(v));
    const props = pose.filter((v) => v.includes("#") || !name.test(v) && !attached?.test(v));
    return apply(before, rest, [...props, "holding " + garment.replace(/ (?:on (?:head|face|eyes|forehead)|worn)$/iu, "")]);
  }
  if (tags.some((s) => /\b(?:closed (?:\w+ ){0,2}visor|fully enclosed helm(?:et)?|full[- ]face helmet)\b/iu.test(s))
    && !notes.some((s) => /\b(?:open|lift|rais|remov)\w*\b.{0,24}\b(?:visor|helm(?:et)?)\b|\b(?:visor|helm(?:et)?)\b.{0,20}\b(?:up|open|lifted|removed|raised)\b|\bbareheaded\b/iu.test(s))) {
    const hidden = /\b(?:hair|bangs|sidelocks|beard|moustache|mustache|jaw|jawline|chin|nose|lips|mouth|eyebrows|eyes|eyelashes|stubble|freckles|cheekbones)\b/iu;
    const visible = before.filter((t) => /::|[{}()]/u.test(t) || !hidden.test(t));
    if (visible.length !== before.length) return apply(visible, tags, pose);
  }
}

export type Center = { centerX: number; centerY: number };
type Projection = { positive: string; negative: string; segments: Rec; prompts: string[]; centers?: Center[] };

export type Composition = Pick<BatchItem, "providerRef" | "actors" | "promptSegments" | "decision" | "promptPlan">;

function projectedPlan(item: Composition, next: Projection) {
  const plan = item.promptPlan;
  return {
    promptPlan: { ...plan, globalPositive: next.positive, negativePrompt: next.negative,
      characters: plan.characters.map((v, i) => ({ ...v, prompt: next.prompts[i]! })) },
    promptSegments: { ...next.segments, outfits: rec(next.segments.outfits) },
  };
}

/** Keep AM's actor array by reference. The engine uses it as a key for reference
 * images. Update the actual render, saved request and both generation closures. */
export function project(item: BatchItem, next: Projection): BatchItem {
  const { createNovelAIConfig, prepareProviderPrompt } = item;
  const update = <T extends { prompt: string; coordinateMode?: string }>(list: T[], useCenters: boolean): T[] =>
    list.length !== next.prompts.length ? list : list.map((v, i) => ({
      ...v, prompt: next.prompts[i]!,
      ...(useCenters && v.coordinateMode !== "automatic" ? next.centers?.[i] : {}),
    }));
  return {
    ...item,
    ...projectedPlan(item, next),
    createNovelAIConfig(seed) {
      const cfg = createNovelAIConfig(seed);
      const coords = cfg.useCoords && !cfg.characterPrompts?.some((v) => v.coordinateMode === "automatic");
      return { ...cfg, negativePrompt: next.negative,
        ...(cfg.characterPrompts && { characterPrompts: update(cfg.characterPrompts, !!coords) }) };
    },
    prepareProviderPrompt(ctx) {
      const original = prepareProviderPrompt(ctx);
      if (ctx.provider !== "novelai") return original;
      const coords = ctx.novelAIConfig.useCoords && !ctx.novelAIConfig.characterPrompts?.some((v) => v.coordinateMode === "automatic");
      return { ...original, globalPositivePrompt: next.positive, positivePrompt: next.positive,
        globalNegativePrompt: next.negative, negativePrompt: next.negative, characterPrompts: update(original.characterPrompts, !!coords) };
    },
  };
}

/** Preserve the wardrobe boundary, links and action verbatim. Only prune
 * generated appearance fragments that the engine itself attributed to this
 * actor. Offer details to the group painter without changing the library. */
export function identifyPrompt(prompt: string, range: unknown, identity: VerifiedIdentity, ledger: unknown, actorId: string,
  framing?: { shared: string[]; negative: string; panel?: boolean }) {
  const head = prompt.split("\n")[0]!;
  const outfit = span(range, head);
  const at = outfit?.start ?? (rec(range).start === rec(range).end ? rec(range).start : undefined);
  const hasBoundary = typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= head.length;
  const rows = (Array.isArray(ledger) ? ledger : []).map(rec).filter((r) =>
    r.status === "applied" && rec(r.destination).actorId === actorId);
  const prior = identity.previousTag || identity.tag;
  const supplied = rows.filter((r) => r.semanticId === "base.identity.character_tag");
  if (supplied.some((r) => r.value !== prior)) return;
  const correcting = prior !== identity.tag;
  if (correcting && (!hasBoundary || !identity.identityKey || !identity.formId || supplied.length !== 1)) return;
  const original = fragments(head);
  const start = /^(?:male|female)$/iu.test(original[0] ?? "") ? 1 : 0;
  // NAI's per-person field uses "boy"/"girl", leaving counts in the scene.
  // Apparent maturity is a separate visual trait, never inferred from sex.
  const role = start ? [original[0]!.toLowerCase() === "male" ? "boy" : "girl"] : [];
  const age = start && identity.mature ? ["mature " + original[0]!.toLowerCase()] : [];
  // Do not guess a missing segment boundary or split a weighted tag.
  if (!hasBoundary) {
    if (!start || range !== undefined || original.some((t) => t !== identity.tag && t.includes(identity.tag))) return;
    const tags = [...new Set([...role, identity.tag, ...age, ...original.slice(start)])];
    return { prompt: tags.join(", ") + prompt.slice(head.length) };
  }
  const base = fragments(head.slice(0, at));
  if (correcting && (base.filter((v) => v === prior).length !== 1 ||
      original.filter((v) => v.includes(prior)).length !== 1 || original.includes(identity.tag))) return;
  if (base.some((v) => v !== identity.tag && v.includes(identity.tag))) return;
  const signature = identity.signature.filter((v) => !original.slice(base.length).includes(v));
  const caption = prompt.slice(head.length).trim();
  // Keep the original signature replacement policy separate from the stricter
  // visibility test for extra marks. Otherwise a weighted rear view can undo
  // the verified hair/eye correction and restore the provisional appearance.
  const hidden = (framing?.panel && obscuredFace([...framing.shared, ...original.slice(base.length)]))
    || original.slice(base.length).some((v) => /^(?:back view|from behind|faceless|head out of frame|cropped head|headless|face hidden|closed visor)$/iu.test(v))
    || /\b(?:back to (?:us|the camera)|face (?:fully )?hidden|head out of frame|closed visor)\b/iu.test(caption);
  const replace = new Set(rows.filter((r) => /^base\.(?:hair\.|eyes\.|head\.other|body\.(?:skin|build|proportions|breast_size))/u.test(str(r.semanticId)))
    .map((r) => str(r.value)));
  const remaining = base.filter((v) => v !== prior);
  remaining.splice(0, start);
  const emphasize = !hidden && signature.length >= 3 && base.some((v) => replace.has(v));
  // A newly verified identity can replace whole AM appearance groups. Keep
  // distinctive, already-applied face details that would otherwise disappear.
  // Existing profiles and manually weighted details stay intact.
  let keep = remaining;
  if (emphasize && !identity.identityKey) {
    const marks = rows.filter((r) => /^base\.(?:head\.other|eyes\.structure)$/u.test(str(r.semanticId)))
      .map((r) => str(r.value)).filter((s) => remaining.includes(s) && !signature.includes(s));
    const retained = framing && marks.length ? visibleFaceMarks(marks, fragments(head.slice(outfit?.end ?? at)), caption,
      [...framing.shared, ...original.slice(base.length)], framing.negative) : [];
    keep = remaining.filter((v) => !replace.has(v) || retained.includes(v));
  }
  const tags = [...new Set([...role, identity.tag, ...age, ...(emphasize ? signature : []), ...keep])];
  const lead = tags.join(", ") + (head.length > at ? ", " : "");
  const segment = { start: lead.length, end: lead.length + (outfit ? outfit.end - outfit.start : 0) };
  return { prompt: lead + prompt.slice(at), segment };
}

function composition(item: Composition, run: ArtDirection): Projection | undefined {
  if (item.providerRef.providerId !== "novelai") return;
  const slot = item.decision.slot_number;
  const history = rec(item.decision.v5_interaction_led), executed = rec(history.executedPromptPlan);
  const mode = rec(history.normalizedGraph).presentationMode;
  if (mode !== "single-frame" && mode !== "multi-frame") return;
  // Comic cameras live in AM's individual panel instructions. Never overwrite
  // page layout, dialogue or cross-panel links with a single global shot.
  const shot = mode === "single-frame" && typeof slot === "number" ? run.shots.get(slot) : undefined;
  if (!shot && !run.identities?.verified.size) return;
  const plan = item.promptPlan, segments = rec(item.promptSegments);
  if (!Array.isArray(plan.characters) || !plan.globalPositive) return;
  const next = shot ? composeShot(plan.globalPositive, plan.negativePrompt, segments, executed, shot)
    : { positive: plan.globalPositive, negative: plan.negativePrompt, segments };
  const outfits = { ...rec(segments.outfits) };
  const prompts = plan.characters.map(({ prompt, actorId, uc }, i) => {
    const key = "actor_" + (i + 1);
    const identity = identityFor(item, i, run.identities);
    if (identity && actorId) {
      const applied = identifyPrompt(prompt, outfits[key], identity, identity.panel?.ledger ?? executed.ledger, actorId, {
        shared: [identity.panel?.instruction ?? next.positive], panel: !!identity.panel, negative: [plan.negativePrompt, uc].join(", "),
      });
      if (applied) {
        prompt = applied.prompt;
        if (applied.segment) outfits[key] = applied.segment;
      }
    }
    if (!shot) return prompt;
    const corrected = reconcileAccessory(prompt, span(outfits[key], prompt));
    if (!corrected) return prompt;
    if (corrected.segment) outfits[key] = corrected.segment;
    else delete outfits[key];
    return corrected.prompt;
  });
  if (mode === "multi-frame" && prompts.every((v, i) => v === plan.characters[i]?.prompt)) return;
  return { ...next, prompts, segments: { ...next.segments, outfits } };
}

/** A read-only view for planning ahead. No renderer, seed or history callback. */
export function previewComposition(item: Composition, run: ArtDirection): Composition | undefined {
  const next = composition(item, run);
  return next ? { ...item, ...projectedPlan(item, next) } : undefined;
}

function directItem(item: BatchItem, run: ArtDirection): BatchItem {
  if (typeof item.createNovelAIConfig !== "function" || typeof item.prepareProviderPrompt !== "function") return item;
  const next = composition(item, run);
  return next ? project(item, next) : item;
}

export function directIllustrations(run: ArtDirection, items: readonly unknown[], log: (message: string) => void): unknown[] {
  return items.map((item) => {
    try {
      const directed = directItem(item as BatchItem, run);
      const decision = rec(rec(item).decision);
      const comic = rec(rec(decision.v5_interaction_led).normalizedGraph).presentationMode === "multi-frame";
      const status = comic
        ? (directed === item ? "comic panels" : "comic panels with verified appearances")
        : (directed === item ? "original composition" : "applied");
      log(`Art direction · slot ${decision.slot_number} · ${status}`);
      return directed;
    } catch {
      log("Art direction unavailable, keeping the original composition.");
      return item;
    }
  });
}
