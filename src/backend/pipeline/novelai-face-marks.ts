/** Only preserve existing, plain, non-colour details. A verified character
 * name by itself is not evidence for any of these features. */
const marks = [
  /^(?:bandaged face|face bandages|one eye visible|single exposed eye)$/iu,
  /^(?:freckles|facial scar|scar (?:on|across|over) (?:the )?(?:(?:left|right) )?(?:face|nose|eye|cheek|forehead)|(?:cheek|nose|forehead) scar)$/iu,
  /^(?:gaunt face|sunken cheeks|high cheekbones|pronounced brow ridge|angular jaw|prominent nose|deep[- ]set eyes|dark circles under eyes|dark eye bags)$/iu,
];

/** Framing from a shared shot can veto restoration, never authorize it.
 * Ignore relationship tokens such as source#hug from behind. */
export function obscuredFace(cues: readonly string[]): boolean {
  return cues.some((cue) => {
    if (/^(?:source|target|mutual)#/iu.test(cue)) return false;
    const s = cue.replace(/[_-]/gu, " ");
    return /\b(?:faceless|headless|cropped|head out|out of (?:the )?frame|silhouette|hidden|obscured|occluded|blindfold(?:ed)?|mask(?:ed)?|visor|helm(?:et)?|face covered|covered face|covering (?:\w+ )?face)\b/iu.test(s)
      || /\b(?:from behind|back view|rear view|(?:facing|turned|turns) away|back turned|back (?:facing|to|towards?) (?:us|(?:the )?(?:camera|viewer)))\b/iu.test(s)
      || /\b(?:(?:hand|finger|arm|eye|foot|leg|lip)s? (?:only|focus)|only (?:\w+ )?(?:hands?|arms?|eyes?)|lower body)\b/iu.test(s);
  });
}

/** A portrait plus a direct gaze, or explicit confirmation in this actor's
 * caption. Never infer visibility from the global caption or another face. */
export function visibleFaceMarks(
  candidates: readonly string[], action: readonly string[], caption: string, context: readonly string[], negative: string,
): string[] {
  const framing = action.some((s) => /^(?:portrait|face focus|front view)$/iu.test(s));
  const gaze = action.some((s) => /^(?:looking at viewer|eye contact)$/iu.test(s));
  const explicit = /^(?:(?:his|her|their|the) )?face (?:is )?(?:clearly |fully )?visible\b/iu.test(caption.trim());
  if (!(framing && gaze || (framing || gaze) && explicit)) return [];
  const cues = [...action, caption, ...context];
  if (obscuredFace(cues) || cues.some((s) => /\b(?:only|not|no|never|without|behind|looking away|extreme close[- ]?up|poster|reflection|mirror|photograph|partially|profile|obstructed|removed|unbandaged|scarless)\b/iu.test(s))) return [];
  if (/\b(?:scars?|freckles|bandages?|bandaged|wrinkles|face|cheeks|cheekbones|brow ridge|jaw|nose|eye bags|one eye|exposed eye|deep[- ]set eyes|dark circles)\b/iu.test(negative.replace(/_/gu, " "))) return [];
  return candidates.filter((s) => marks.some((pattern) => pattern.test(s))).slice(0, 2);
}
