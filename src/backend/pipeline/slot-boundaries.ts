/**
 * Lumiverse's display pass runs on every prefix of the reply, before the
 * extension can see the DOM. A missing closing tag must not hide the prose
 * after a complete object. This pattern is display-only. The parser still
 * requires an actual scene and applies the original Asset Maid validators.
 */
const opening = String.raw`\[\[AM[-_](?:(?:SLOT|SETUP)(?:\]\]|:)|V5:)`;
const closing = String.raw`\[\[\/AM[-_](?:SLOT|SETUP|V5)\]\]`;
// Only suppress a literal prefix of a tag at the end of the buffer.
const suffixes = ["SLOT]]", "SETUP]]", "V5:", "V5]]"].flatMap(name =>
  Array.from(name, (_, i) => name.slice(0, i).replace(/\]/g, "\\]")));
const partial = "\\[\\[/?(?:|A|AM|AM[-_](?:" + [...new Set(suffixes)].join("|") + "))$";

// Each alternative consumes a different leading character. Ignore braces and
// AM markers in quoted strings, including escaped quotes. Bound nesting so the
// expression stays small. Deeper or unfinished payloads use the marker path.
const stringBody = String.raw`(?:[^"\\\r\n]|\\[^\r\n])*`;
const atom = '[^{}"]|"' + stringBody + '"';
let object = '\\{(?:' + atom + ')*\\}';
for (let level = 1; level < 12; level++) object = '\\{(?:' + atom + '|' + object + ')*\\}';

// The usual single-line form can be skipped without walking all nested
// fields. A comma or closing bracket on the next line may still be JSON.
const compact = String.raw`[ \t]*(?:\r?\n[ \t]*)?\{[^\r\n]*\}[ \t]*(?:${closing}(?=[ \t]*(?:\r?\n|$))|(?=\r?\n[ \t]*[^\s,}\]\[]))`;

// Do not consume the newline before returning to prose. It can also be the
// start of another scene. A closing tag can arrive one character at a time.
const complete = '[ \\t\\r\\n]*' + object + '(?:[ \\t\\r\\n]*(?:' + closing + '|\\[$|' + partial + ')|[ \\t]*(?=\\r?\\n|$))';
const quotedPrefix = '"' + stringBody + String.raw`(?:"|\\?(?=\r?\n|$))`;
const unfinished = '(?:[^"]|' + quotedPrefix + ')*?(?:' + closing + '|(?=\\r?\\n[ \\t]*' + opening + ')|$)';
export const CHAT_ANALYSIS_HIDE_REGEX =
  '(?:^|\\r?\\n)[ \\t]*(?:' + opening + '(?:' + compact + '|' + complete + '|' + unfinished + ')|' + partial + ')';

/**
 * Check for an explicit close or for the first text line after a possible
 * JSON object. Inspect only the new chunk and the short marker overlap. A
 * newline alone can still be the lead-in to a properly split closing tag.
 */
export function crossesSlotBoundary(tail: string, chunk: string): boolean {
  const start = tail.length - chunk.length;
  const marker = /\[\[\/AM[-_](?:SLOT|SETUP|V5)\]\]/giu;
  while (marker.exec(tail)) if (marker.lastIndex > start) return true;
  // A lone "[" could be the first token of a closer. Wait for the next
  // character to distinguish it from an ordinary [bracketed] paragraph.
  const boundary = /\}[ \t]*\r?\n\s*(?:[^\s,}\]\[]|\[[^\[\]\s])/gu;
  while (boundary.exec(tail)) if (boundary.lastIndex > start) return true;
  return false;
}
