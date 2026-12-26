/**
 * Asset Maid normalizes most catalog values to ASCII tags. NovelAI has
 * character identifiers whose series qualifier contains a colon. Keep that
 * exception local to identity.character_tag, including the generated cores.
 */
export function qualifiedCharacterTag(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 256) return "";
  const tag = raw.toLowerCase().replace(/[_\s]+/gu, " ").trim();
  if (tag.length > 128 || !tag.includes(":") || !/^[a-z0-9][a-z0-9 '!.():-]*$/u.test(tag)) return "";
  // Only one colon per flat parenthesized qualifier, between word characters.
  // Never reinterpret weight delimiters, namespaces or arbitrary prompt text.
  const rest = tag.replace(/\([a-z0-9 '!.-]*[a-z0-9]:[a-z0-9][a-z0-9 '!.-]*\)/gu, "(series)");
  return /^[a-z0-9][a-z0-9 '!.-]*(?: \([a-z0-9 '!.-]+\))+$/u.test(rest) ? tag : "";
}

export function inlayCharacterTags(value: unknown, ordinary: (input: unknown) => string[]): string[] {
  const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,;|\r\n]+/gu) : [];
  const tags = values.flatMap((v) => qualifiedCharacterTag(v) || ordinary([v]));
  return [...new Set(tags)];
}
