import { imageResultUrl } from "../../shared/contract/chat-dom.js";
import type { PreviewJob } from "./preview-handoff.js";

const TEXT = "p,li,h1,h2,h3,h4,h5,h6,pre,blockquote";
const FROZEN = "data-ii-display-hold";
const PRESENTATION = ["font", "letter-spacing", "word-spacing", "line-height", "color", "text-align",
  "white-space", "overflow-wrap", "text-indent", "direction", "word-break", "padding", "text-transform"];
interface Fragment { box: string; text?: string; tag?: string; url?: string; slot?: string }
interface Surface {
  row: HTMLElement;
  fragments: Fragment[];
  overlay?: Element;
  last?: Element;
  width: number;
  height: number;
  count: number;
}

/**
 * Lumiverse temporarily empties MessageContent and masks every child of
 * the virtual row during an asynchronous display pass. Keep just the last
 * painted prose and our result URLs in that same reserved box. Nothing
 * from an authored HTML card (styles, handlers, widgets, IDs) is replayed.
 * No scrolling, timers, chat writes or second live copy of the message.
 */
export function createPendingDisplay(
  inject: (target: Element, position: InsertPosition) => Element,
  remove: (wrapper: Element) => void,
) {
  const surfaces = new Map<string, Surface>();

  function show(surface: Surface) {
    const { row, fragments } = surface;
    if (surface.overlay?.isConnected || !fragments.length) return;
    const overlay = inject(row, "beforeend") as HTMLElement;
    surface.overlay = overlay;
    overlay.setAttribute(FROZEN, "");
    overlay.setAttribute("aria-hidden", "true");
    overlay.inert = true;
    overlay.style.cssText = "position:absolute;inset:0;visibility:visible!important;opacity:1!important;" +
      "overflow:hidden;pointer-events:none;user-select:none;contain:strict";
    for (const part of fragments) {
      const el = row.ownerDocument.createElement(part.tag ?? "div");
      el.style.cssText = part.box;
      if (part.url) {
        if (part.slot) el.setAttribute("data-ii-held-slot", part.slot);
        const image = row.ownerDocument.createElement("img");
        image.alt = "";
        image.src = part.url;
        image.style.cssText = "display:block;width:100%;height:100%;margin:0!important;object-fit:contain;border-radius:8px";
        el.appendChild(image);
      } else el.textContent = part.text ?? "";
      overlay.appendChild(el);
    }
  }

  function remember(row: HTMLElement, bubble: Element, job: PreviewJob, prior?: Surface): Surface | undefined {
    const body = bubble.querySelector('[data-component="MessageContent"]');
    const view = row.ownerDocument.defaultView;
    if (!body || !view || !row.offsetWidth) return;
    const last = body.querySelector("[data-ii-preview] img,[data-inlay-illustrator] img") ?? undefined;
    if (!last) return;
    const count = job.previews?.length ?? 0;
    if (prior && prior.row === row && last === prior.last && prior.width === row.offsetWidth &&
        prior.height === row.offsetHeight && prior.count === count && !prior.overlay) return prior;
    const bounds = row.getBoundingClientRect();
    const scale = bounds.width / row.offsetWidth || 1;
    const fragments: Fragment[] = [];
    const styles = new Map<string, string>();
    const urls = new Set(job.previews?.flatMap(p => p.imageId ? [imageResultUrl(p.imageId)] : []));
    for (const node of body.querySelectorAll(TEXT + ",[data-ii-preview] img,[data-inlay-illustrator] img")) {
      const image = node.tagName === "IMG";
      const url = image ? node.getAttribute("src") : undefined;
      if (image ? !url || !urls.has(url) : node.closest("[data-spindle-ext],[data-lumiverse-inline-html-card],button,[data-inlay-illustrator]") ||
          node.querySelector(TEXT + ",img,style,script,video,details") || !node.textContent?.trim()) continue;
      const r = node.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const box = "position:absolute;box-sizing:border-box;display:block;margin:0;overflow:hidden;" +
        "top:" + (r.top - bounds.top) / scale + "px;left:" + (r.left - bounds.left) / scale + "px;" +
        "width:" + r.width / scale + "px;height:" + r.height / scale + "px;";
      if (url) {
        const slot = node.closest("[data-ii-preview]")?.getAttribute("data-ii-preview") ??
          node.closest("[data-inlay-illustrator]")?.getAttribute("data-inlay-illustrator-slot-id") ?? undefined;
        fragments.push({ box, url, slot });
      } else {
        const tag = node.tagName.toLowerCase();
        const style = view.getComputedStyle(node);
        if (style.visibility !== "visible" || style.opacity === "0") continue;
        let css = styles.get(tag);
        if (!css) {
          css = PRESENTATION.map(name => name + ":" + style.getPropertyValue(name) + ";").join("");
          styles.set(tag, css);
        }
        fragments.push({ box: box + css, text: (node as HTMLElement).innerText ?? node.textContent ?? "", tag });
      }
    }
    return { row, fragments, last, width: row.offsetWidth, height: row.offsetHeight, count };
  }

  // Unmount the hold before the preview layer restores the reading anchor.
  // Otherwise the old paragraph is still connected and looks stationary
  // until the next animation frame, after the real message has painted.
  function releaseReady() {
    let released = false;
    for (const surface of surfaces.values()) {
      if (surface.overlay && !surface.row.hasAttribute("data-message-row-measuring") &&
          !surface.row.querySelector("[data-display-pending]")) {
        remove(surface.overlay);
        surface.overlay = undefined;
        surface.last = undefined;
        released = true;
      }
    }
    return released;
  }

  function sync(rows: Array<{ bubble: Element; job: PreviewJob }>) {
    const live = new Set<string>();
    for (const { bubble, job } of rows) {
      const row = bubble.closest<HTMLElement>("[data-virtual-index]");
      if (!row || !job.previews?.some(p => p.imageId)) continue;
      const key = job.chatId + "/" + job.messageKey;
      const surface = surfaces.get(key);
      if (bubble.querySelector("[data-display-pending]") || row.hasAttribute("data-message-row-measuring")) {
        if (surface?.row === row) {
          live.add(key);
          show(surface);
        }
        continue;
      }
      if (surface?.overlay) remove(surface.overlay);
      const next = remember(row, bubble, job, surface);
      if (next) {
        live.add(key);
        surfaces.set(key, next);
      }
    }
    for (const [key, surface] of surfaces) if (!live.has(key)) {
      if (surface.overlay) remove(surface.overlay);
      surfaces.delete(key);
    }
  }
  return { releaseReady, sync, destroy: () => sync([]) };
}
