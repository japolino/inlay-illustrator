import { illustrationBlockStyles, imageResultUrl } from "../../shared/contract/chat-dom.js";
import type { GenerationJobSnapshot, IllustrationPreview } from "../../shared/contract/rpc.js";
import { BLOCK_SELECTOR, type BakedBlock } from "./dom.js";

const PROSE = "p,h1,h2,h3,h4,h5,h6,li,pre,blockquote";
const EXCLUDED = "[data-ii-chat-wrapper],[data-spindle-mount],button,textarea," + BLOCK_SELECTOR;
const clean = (s: string) => s.replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

function paragraphs(bubble: Element): Element[] {
  return [...bubble.querySelectorAll(PROSE)].filter((p) => !p.closest(EXCLUDED) && !p.querySelector(PROSE));
}

/** Markdown can merge paragraphs, introduce headings or hide links. Match visible text on either side of the gap. */
function insertionPoint(bubble: Element, nodes: Element[], preview: IllustrationPreview) {
  const before = clean(preview.before).slice(-42);
  const after = clean(preview.after).slice(0, 42);
  const matches = nodes.map((node, index) => {
    const left = before && clean(node.textContent ?? "").endsWith(before);
    const right = after && clean(nodes[index + 1]?.textContent ?? "").startsWith(after);
    return { node, score: Number(!!left) + Number(!!right), distance: Math.abs(preview.slotIndex - index) };
  }).sort((a, b) => b.score - a.score || a.distance - b.distance);
  const match = matches[0];
  if (match?.score) return { target: match.node, position: "afterend" as const };
  // Plain-text renderers may have no safe paragraph boundary. Keep the preview within the same message.
  const text = clean(bubble.textContent ?? "");
  if ((!before || !text.includes(before)) && (!after || !text.includes(after))) return null;
  const end = bubble.querySelector('[data-spindle-mount="message_body_after"],[data-spindle-mount="message_footer"]');
  return { target: end ?? bubble, position: end ? "beforebegin" as const : "beforeend" as const };
}

function scrollParent(bubble: Element): Element | null {
  const doc = bubble.ownerDocument;
  for (let node = bubble.parentElement; node; node = node.parentElement) {
    if (node.clientHeight && /auto|scroll|overlay/.test(doc.defaultView?.getComputedStyle(node).overflowY ?? "")) return node;
  }
  return doc.scrollingElement;
}

/** Measure the reader's paragraph, including a following message if the changing bubble is above the viewport.
 * Resolve it again by message and paragraph after a host re-render. Never undo scrolling since the measurement. */
export function capturePosition(scroller: Element, synchronous = false): () => void {
  const top = scroller.scrollTop;
  if (!scroller.clientHeight) return () => {};
  const bottom = scroller.scrollHeight - scroller.clientHeight - top <= 3 && scroller.scrollHeight > scroller.clientHeight;
  const y = scroller === scroller.ownerDocument.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
  const anchor = !bottom && [...scroller.querySelectorAll("[data-message-id] :is(" + PROSE + ")")].find((el) => {
    if (el.closest(EXCLUDED)) return false;
    const rect = el.getBoundingClientRect();
    return rect.bottom > y && rect.top < y + scroller.clientHeight;
  });
  const message = anchor ? anchor.closest("[data-message-id]") : null;
  const id = message?.getAttribute("data-message-id");
  const index = message && anchor ? paragraphs(message).indexOf(anchor) : -1;
  const oldY = anchor ? anchor.getBoundingClientRect().top : 0;
  return () => {
    // Chromium can adjust scrollTop during layout in the same JS task. Only
    // delayed restores can race with a new scroll from the reader.
    if (!scroller.isConnected || (!synchronous && Math.abs(scroller.scrollTop - top) > 1)) return;
    if (bottom) {
      scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    } else if (anchor) {
      const current = message?.isConnected ? message :
        [...scroller.querySelectorAll("[data-message-id]")].reverse().find((el) => el.getAttribute("data-message-id") === id);
      const next = anchor.isConnected ? anchor : current && paragraphs(current)[index];
      if (next) {
        const delta = next.getBoundingClientRect().top - oldY;
        if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
      }
    }
  };
}

interface Frame {
  wrapper: Element;
  target: Element;
  frame: HTMLElement;
  layout: string;
  imageId?: string;
}

export function createPreviewLayer(
  inject: (target: Element, position: InsertPosition) => Element,
  remove: (wrapper: Element) => void,
) {
  const frames = new Map<string, Frame>();
  let scroller: Element | null = null;
  let restore: (() => void) | undefined;
  const measure = () => { restore = scroller && frames.size ? capturePosition(scroller) : undefined; };
  // History and single-slot rerolls replace baked HTML directly. Keep a one-shot anchor until that block leaves.
  const replacements = new Map<Element, { restore: () => void; expires: number }>();
  let pendingMeasure: number | undefined;
  const onScroll = () => {
    const view = scroller?.ownerDocument.defaultView;
    if (!view || pendingMeasure !== undefined) return;
    pendingMeasure = view.requestAnimationFrame(() => {
      pendingMeasure = undefined;
      measure();
    });
  };
  const watch = (next: Element | null) => {
    if (scroller === next) return;
    const events = (el: Element) => el === el.ownerDocument.scrollingElement ? el.ownerDocument : el;
    if (scroller) {
      events(scroller).removeEventListener("scroll", onScroll);
      if (pendingMeasure !== undefined) scroller.ownerDocument.defaultView?.cancelAnimationFrame(pendingMeasure);
      pendingMeasure = undefined;
    }
    scroller = next;
    if (next) events(next).addEventListener("scroll", onScroll, { passive: true });
    restore = undefined;
  };

  const layoutKey = (p: IllustrationPreview, width: number) => [p.width, p.height, width].join("/");
  const frameStyle = (p: IllustrationPreview, width: number) =>
    illustrationBlockStyles(p.width, p.height, width).frame +
    "background:linear-gradient(135deg,#84776818,#8477680a);box-shadow:inset 0 0 0 1px #84776826";

  function mount(target: Element, position: InsertPosition, p: IllustrationPreview, width: number, overlay: boolean): Frame {
    const wrapper = inject(target, position);
    const styles = illustrationBlockStyles(p.width, p.height, width);
    wrapper.setAttribute("data-ii-preview", p.slotId);
    wrapper.setAttribute("style", overlay ? "position:absolute;inset:0;pointer-events:none" : styles.wrapper);
    const frame = wrapper.ownerDocument.createElement("span");
    frame.style.cssText = overlay ? "display:block;position:absolute;inset:0" :
      frameStyle(p, width);
    wrapper.appendChild(frame);
    if (!overlay) {
      const status = wrapper.ownerDocument.createElement("span");
      status.style.cssText = "position:absolute;inset:0;display:grid;place-items:center;font-size:12px;opacity:.7";
      status.textContent = "Illustrating…";
      frame.appendChild(status);
    }
    return { wrapper, frame, target, layout: layoutKey(p, width) };
  }

  function reveal(current: Frame, p: IllustrationPreview) {
    if (!p.imageId || current.imageId === p.imageId) return;
    const image = current.frame.ownerDocument.createElement("img");
    current.imageId = p.imageId;
    image.alt = "Illustration " + (p.slotIndex + 1);
    image.width = p.width;
    image.height = p.height;
    image.decoding = "async";
    image.style.cssText = "position:absolute;inset:0;display:block;width:100%;height:100%;max-height:none;object-fit:contain;background:Canvas;opacity:0;transition:opacity .15s";
    const show = () => {
      if (current.imageId !== p.imageId || !image.isConnected) return;
      image.style.opacity = "1";
      current.frame.replaceChildren(image);
    };
    image.onload = () => { if (image.decode) void image.decode().then(show, show); else show(); };
    image.onerror = () => { image.remove(); };
    current.frame.appendChild(image);
    image.src = imageResultUrl(p.imageId);
  }

  return {
    protect(block: Element) {
      const parent = scrollParent(block);
      if (parent) replacements.set(block, { restore: capturePosition(parent), expires: Date.now() + 4000 });
    },
    sync(rows: Array<{ bubble: Element; job: GenerationJobSnapshot; blocks: BakedBlock[] }>, width: number) {
      for (const [block, saved] of replacements) {
        if (saved.expires < Date.now()) replacements.delete(block);
        else if (!block.isConnected) {
          saved.restore();
          replacements.delete(block);
        }
      }
      if (!rows.length && !frames.size) return;
      if (rows.length) watch(scrollParent(rows[0]!.bubble));
      // Restore after the host's final bake, then guard this batch of our own insertions/removals.
      if ([...frames.values()].some((f) => !f.wrapper.isConnected)) restore?.();
      const correct = scroller && capturePosition(scroller, true);
      const live = new Set<string>();
      for (const { bubble, job, blocks } of rows) {
        const nodes = paragraphs(bubble);
        for (const p of job.previews ?? []) {
          const key = job.jobId + "/" + p.slotId;
          const block = blocks.find((b) => b.attrs.slotId === p.slotId);
          if (block && (!p.imageId || block.attrs.imageId === p.imageId)) continue;
          const point = block ? { target: block.frame, position: "beforeend" as const } : insertionPoint(bubble, nodes, p);
          if (!point) continue;
          let current = frames.get(key);
          if (current && (!current.wrapper.isConnected || current.target !== point.target)) {
            remove(current.wrapper);
            frames.delete(key);
            current = undefined;
          }
          if (!current) {
            current = mount(point.target, point.position, p, width, !!block);
            frames.set(key, current);
          }
          // Keep the node and scroll anchor when the provider corrects the planned size.
          if (!block && current.layout !== layoutKey(p, width)) {
            current.layout = layoutKey(p, width);
            current.frame.style.cssText = frameStyle(p, width);
          }
          live.add(key);
          reveal(current, p);
        }
      }
      for (const [key, item] of frames) if (!live.has(key)) {
        remove(item.wrapper);
        frames.delete(key);
      }
      correct?.();
      if (!frames.size) watch(null);
      measure();
    },
    destroy() {
      watch(null);
      replacements.clear();
      for (const item of frames.values()) remove(item.wrapper);
      frames.clear();
    },
  };
}
