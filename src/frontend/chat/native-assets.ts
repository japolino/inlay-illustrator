import { BLOCK_SELECTOR } from "./dom.js";

/** Risu can draw either a lightbox, a raw image, or a background with a
 * character and VFX on top. Collapse the tile, not the dialogue around it.
 * Keep the same rules in the light DOM and the host's isolated HTML cards. */
function rules(scope: string): string {
  const outside = ':not([data-part="user"] *,[data-ii-chat-wrapper] *,[data-spindle-ext] *,[data-spindle-mount] *,' +
    BLOCK_SELECTOR + ' *,button *,[data-emoji],.emoji)';
  const local = 'img[src*="/api/v1/images/"]';
  return [
    local,
    'img:not([data-lightbox],[src*="/api/v1/image-gen/"])',
    '.image-container[style*="background" i][style*="/api/v1/images/"]',
    '.asset-container.asset-scene',
    '.asset-container:has(img:is(.asset-character,.asset-nsfw-img))',
    'span[class*="proseImageWrap"]:has(> ' + local + ')',
  ].map(selector => scope + selector + outside).join(",") + "{display:none!important}";
}

export function nativeAssetStyle(messageIds: string[]): string {
  return [...new Set(messageIds)].filter(id => /^[a-zA-Z0-9_.:-]+$/.test(id))
    .map(id => rules('[data-message-id="' + id + '"] :is([data-component="MessageContent"],[data-message-streaming="true"]) '))
    .join("\n");
}

/** Document styles cannot cross an HTML island boundary. A constructed
 * sheet survives Lumiverse replacing the island's children. Release it on
 * Show, swipe, cancellation, virtualization, or extension teardown. */
export function createIslandStyles(doc: Document) {
  const owned = new Set<ShadowRoot>();
  let sheet: CSSStyleSheet | undefined;
  const update = (hidden: Element[]) => {
    const current = new Set<ShadowRoot>();
    for (const bubble of hidden) {
      for (const island of bubble.querySelectorAll('[data-lumiverse-html-island]')) {
        const root = island.shadowRoot;
        if (!root || !("adoptedStyleSheets" in root) || island.closest("[data-spindle-ext],[data-part=user]")) continue;
        if (!sheet) {
          const Sheet = doc.defaultView?.CSSStyleSheet;
          if (!Sheet?.prototype.replaceSync) continue;
          sheet = new Sheet();
          sheet.replaceSync(rules(""));
        }
        if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        current.add(root);
        owned.add(root);
      }
    }
    for (const root of owned) if (!current.has(root)) {
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter(s => s !== sheet);
      owned.delete(root);
    }
  };
  return { update, destroy: () => update([]) };
}
