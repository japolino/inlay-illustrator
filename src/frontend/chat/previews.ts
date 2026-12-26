import { illustrationBlockStyles, imageResultUrl } from "../../shared/contract/chat-dom.js";
import type { GenerationJobSnapshot, IllustrationPreview } from "../../shared/contract/rpc.js";
import { BLOCK_SELECTOR, type BakedBlock } from "./dom.js";

/**
 * Lumiverse expands Risu tags into local lightbox images, or leaves raw
 * <img> tags in prose. Scope to the message, so a markdown replacement
 * inherits the rule before paint. Never edit host nodes or the reply.
 */
export function nativeAssetStyle(messageIds: string[]): string {
  const rules: string[] = [];
  for (const id of messageIds) {
    if (!/^[a-zA-Z0-9_.:-]+$/.test(id)) continue;
    const body = '[data-message-id="' + id + '"] :is([data-component="MessageContent"],[data-message-streaming="true"])';
    const outside = ':not([data-part="user"] *,[data-ii-chat-wrapper] *,[data-spindle-ext] *,[data-spindle-mount] *,' +
      BLOCK_SELECTOR + ' *,button *,[data-emoji],.emoji)';
    const local = 'img[src*="/api/v1/images/"]';
    rules.push(body + ' ' + local + outside + ',' +
      body + ' img:not([data-lightbox],[src*="/api/v1/image-gen/"])' + outside + '{display:none!important}');
    // Risu display scripts can replace <img="..."> with a focusable
    // 510px background tile. Hide the tile itself, not a parent paragraph.
    // Leave other backgrounds alone (e.g. themed dialogue boxes).
    const tile = '.image-container[style*="background" i][style*="/api/v1/images/"]';
    rules.push(body + ' ' + tile + outside + '{display:none!important}');
    // Also collapse the border and margin on the host's lightbox wrapper.
    rules.push(body + ' span[class*="proseImageWrap"]' + outside + ':has(> ' + local + '){display:none!important}');
  }
  return rules.join("\n");
}

const PROSE = "p,h1,h2,h3,h4,h5,h6,li,pre,blockquote";
const EXCLUDED = "[data-ii-chat-wrapper],[data-spindle-mount],button,textarea," + BLOCK_SELECTOR;
const clean = (s: string) => s.replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

function paragraphs(bubble: Element): Element[] {
  return [...bubble.querySelectorAll(PROSE)].filter((p) => !p.closest(EXCLUDED) && !p.querySelector(PROSE) &&
    (p.textContent?.trim() || !p.querySelector("img")));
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
  const list = bubble.closest('[data-chat-scroll="true"]');
  if (list) return list;
  const doc = bubble.ownerDocument;
  for (let node = bubble.parentElement; node; node = node.parentElement) {
    if (node.clientHeight && /auto|scroll|overlay/.test(doc.defaultView?.getComputedStyle(node).overflowY ?? "")) return node;
  }
  return doc.scrollingElement;
}

const MEDIA = "[data-ii-preview]," + BLOCK_SELECTOR;
const frameId = (el: Element) => el.getAttribute("data-ii-preview") ?? el.getAttribute("data-inlay-illustrator-slot-id");

/** Preserve a visible paragraph or image, even when a virtualized row has
 * been replaced. Only follow the end if the user was actually at the end. */
export function capturePosition(scroller: Element, synchronous = false): () => void {
  const top = scroller.scrollTop;
  if (!scroller.clientHeight) return () => {};
  const bottom = scroller.scrollHeight - scroller.clientHeight - top <= 3 && scroller.scrollHeight > scroller.clientHeight;
  // Lumiverse owns end-follow. Away from the end, a virtual resize can
  // move scrollTop even if the entire insertion was below the reader.
  const virtual = scroller.matches('[data-chat-scroll="true"]') && !!scroller.querySelector("[data-virtual-index]");
  if (virtual && bottom) return () => {};
  const root = scroller === scroller.ownerDocument.scrollingElement;
  const rect = scroller.getBoundingClientRect();
  const scale = !root && rect.height && (scroller as HTMLElement).offsetHeight ? rect.height / (scroller as HTMLElement).offsetHeight : 1;
  const y = root ? 0 : rect.top;
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    return box.bottom > y && box.top < y + scroller.clientHeight * scale && box.bottom > box.top;
  };
  const anchor = !bottom ? [...scroller.querySelectorAll("[data-message-id] :is(" + PROSE + "," + MEDIA + ")")].find((el) => {
    if (!el.matches(MEDIA) && (el.closest(EXCLUDED) || el.querySelector(PROSE) || !el.textContent?.trim())) return false;
    return visible(el);
  }) : undefined;
  // A viewport full of a card or widget may have no visible prose.
  const row = virtual && !anchor ? [...scroller.querySelectorAll("[data-virtual-index]")].find(visible) : undefined;
  const message = anchor?.closest("[data-message-id]");
  const streaming = !!message?.querySelector('[data-message-streaming="true"]');
  const id = message?.getAttribute("data-message-id");
  const media = anchor && frameId(anchor);
  const index = message && anchor && !media ? paragraphs(message).indexOf(anchor) : -1;
  const sample = index >= 0 ? clean(anchor?.textContent ?? "").slice(0, 68) : "";
  const reference = anchor ?? row;
  const oldY = reference ? reference.getBoundingClientRect().top - y : 0;
  return () => {
    if (!scroller.isConnected || (!synchronous && Math.abs(scroller.scrollTop - top) > 1)) return;
    if (bottom) {
      const end = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (Math.abs(scroller.scrollTop - end) > 0.5) scroller.scrollTop = end;
      return;
    }
    if (!reference) return;
    let next: Element | undefined = reference.isConnected ? reference : undefined;
    // Reconciliation can keep a paragraph node while changing its text.
    if (sample && next && !clean(next.textContent ?? "").startsWith(sample)) next = undefined;
    if (!next && anchor) {
      const current = message?.isConnected ? message :
        [...scroller.querySelectorAll("[data-message-id]")].reverse().find(el => el.getAttribute("data-message-id") === id);
      if (!current) return;
      if (media) next = [...current.querySelectorAll(MEDIA)].find(el => frameId(el) === media);
      else {
        const candidates = paragraphs(current);
        next = candidates[index];
        if (sample && !clean(next?.textContent ?? "").startsWith(sample)) {
          next = candidates.find(el => clean(el.textContent ?? "").startsWith(sample));
        }
      }
    }
    if (next) {
      const delta = (next.getBoundingClientRect().top - (root ? 0 : scroller.getBoundingClientRect().top) - oldY) / scale;
      if (virtual && (!streaming || !next.closest('[data-message-id]')?.querySelector('[data-message-streaming="true"]'))) {
        // Lumiverse handles actual movement of saved content. Undo only
        // a downward scroll that left the reader's block at the same
        // document position. A gesture cancels the entire correction.
        const drift = scroller.scrollTop - top;
        if (drift > 1 && Math.abs(delta + drift) <= 1) scroller.scrollTop = top;
        return;
      }
      if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
    }
  };
}

interface Frame {
  wrapper: Element;
  target: Element;
  frame: HTMLElement;
  layout: string;
  imageId?: string;
  overlay: boolean;
  jobId?: string;
}

export function createPreviewLayer(
  inject: (target: Element, position: InsertPosition) => Element,
  remove: (wrapper: Element) => void,
) {
  const frames = new Map<string, Frame>();
  let nextWrapper = 0;
  let scroller: Element | null = null;
  let restore: (() => void) | undefined;
  // A wheel event precedes the actual scroll. Do not take a new bottom
  // lock at the old position during that gap or during inertial scrolling.
  let quietUntil = 0;
  const reading = () => Date.now() < quietUntil;
  const measure = () => { restore = scroller && frames.size && !reading() ? capturePosition(scroller, true) : undefined; };
  const replacements = new Map<Element, { restore: () => void; expires: number }>();
  let pendingMeasure: number | undefined;
  let correcting: number | undefined;
  let resize: ResizeObserver | undefined;
  const stopResize = () => { resize?.disconnect(); resize = undefined; };
  let locked: (() => void) | undefined;
  const events = (el: Element) => el === el.ownerDocument.scrollingElement ? el.ownerDocument : el;
  const onScroll = () => {
    if (reading()) quietUntil = Date.now() + 160;
    if (!locked) restore = undefined;
    const view = scroller?.ownerDocument.defaultView;
    if (!view || pendingMeasure !== undefined || locked) return;
    pendingMeasure = view.requestAnimationFrame(() => {
      pendingMeasure = undefined;
      if (!locked) measure();
    });
  };
  // Never pull a reader back after a wheel, touch, drag or keyboard gesture.
  const interrupt = () => {
    quietUntil = Date.now() + 240;
    stopResize();
    if (correcting !== undefined) scroller?.ownerDocument.defaultView?.cancelAnimationFrame(correcting);
    correcting = undefined;
    locked = undefined;
    restore = undefined;
    replacements.clear();
    onScroll();
  };
  const watch = (next: Element | null) => {
    if (scroller === next) return;
    stopResize();
    if (scroller) {
      events(scroller).removeEventListener("scroll", onScroll);
      for (const type of ["wheel", "touchstart", "touchmove", "pointerdown"]) events(scroller).removeEventListener(type, interrupt, true);
      scroller.ownerDocument.removeEventListener("keydown", interrupt, true);
      if (pendingMeasure !== undefined) scroller.ownerDocument.defaultView?.cancelAnimationFrame(pendingMeasure);
      if (correcting !== undefined) scroller.ownerDocument.defaultView?.cancelAnimationFrame(correcting);
      pendingMeasure = correcting = undefined;
    }
    scroller = next;
    quietUntil = 0;
    if (next) {
      events(next).addEventListener("scroll", onScroll, { passive: true });
      for (const type of ["wheel", "touchstart", "touchmove", "pointerdown"]) events(next).addEventListener(type, interrupt, { capture: true, passive: true });
      next.ownerDocument.addEventListener("keydown", interrupt, true);
    }
    locked = restore = undefined;
  };

  // Lumiverse measures its absolute-positioned rows a frame later. A synchronous
  // correction alone can be clamped to the previous virtual scroll range.
  function settle(correct: () => void) {
    const view = scroller?.ownerDocument.defaultView;
    if (correcting !== undefined) view?.cancelAnimationFrame(correcting);
    let remaining = 4;
    locked = correct;
    stopResize();
    // Saved messages have a second anchor owned by Lumiverse. Its observer
    // adjusts scrollTop from the row-relative delta, independent of our
    // scrollTop correction. Read the *remaining* displacement after that
    // observer, before paint, including the host's delayed size update.
    if (view?.ResizeObserver && scroller) {
      resize = new view.ResizeObserver(() => { if (locked === correct) correct(); });
      resize.observe(scroller);
      for (const row of scroller.querySelectorAll("[data-virtual-index]")) resize.observe(row);
    }
    const tick = () => {
      if (locked !== correct) return;
      correct();
      if (remaining-- > 0 && view?.requestAnimationFrame) correcting = view.requestAnimationFrame(tick);
      else {
        locked = undefined;
        correcting = undefined;
        stopResize();
        if (!frames.size) watch(null);
        else measure();
      }
    };
    tick();
  }
  const detached = () => [...frames.values()].some(f => !f.wrapper.isConnected);

  const layoutKey = (p: IllustrationPreview, width: number) => [p.width, p.height, width].join("/");
  const frameStyle = (p: IllustrationPreview, width: number) =>
    illustrationBlockStyles(p.width, p.height, width).frame +
    "background:linear-gradient(135deg,#84776818,#8477680a);box-shadow:inset 0 0 0 1px #84776826";

  function mount(target: Element, position: InsertPosition, p: IllustrationPreview, width: number, overlay: boolean, reuse?: Frame): Frame {
    const wrapper = inject(target, position);
    const styles = illustrationBlockStyles(p.width, p.height, width);
    // Lumiverse reconciles sibling DIVs by tag and id. An anonymous preview
    // is otherwise recycled as the next native card tile. That removes the
    // frame while leaving its wrapper connected, bypassing detached().
    wrapper.id = "ii-inlay-preview-" + (++nextWrapper);
    wrapper.setAttribute("data-ii-preview", p.slotId);
    wrapper.setAttribute("style", overlay ? "position:absolute;inset:0;pointer-events:none" : styles.wrapper);
    if (reuse && reuse.overlay === overlay) {
      wrapper.appendChild(reuse.frame);
      reuse.wrapper = wrapper;
      reuse.target = target;
      return reuse;
    }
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
    return { wrapper, frame, target, overlay, layout: layoutKey(p, width) };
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
    // Keep the image flush with the frame even when prose adds spacing.
    image.style.setProperty("margin", "0", "important");
    const show = () => {
      // A host redraw can detach the frame during decode. It will be
      // reattached with the same image, which won't fire load a second time.
      if (current.imageId !== p.imageId || image.parentElement !== current.frame) return;
      // Decoding a large image can outlast the original resize pass. Guard
      // the reveal independently, using where the reader is *now*.
      const correct = scroller && !locked && !reading() && current.wrapper.isConnected &&
        current.wrapper.getBoundingClientRect().top >= scroller.getBoundingClientRect().bottom
        ? capturePosition(scroller, true) : undefined;
      image.style.opacity = "1";
      current.frame.replaceChildren(image);
      if (correct) settle(correct);
    };
    image.onload = () => { if (image.decode) void image.decode().then(show, show); else show(); };
    image.onerror = () => { image.remove(); };
    current.frame.appendChild(image);
    image.src = imageResultUrl(p.imageId);
  }

  return {
    detached,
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
      if (!rows.length && !frames.size) { watch(null); return; }
      if (rows.length) watch(scrollParent(rows[0]!.bubble));
      // Measure once per layout change. A host markdown swap needs the
      // position from before the swap, including during the final bake.
      let correct: (() => void) | undefined;
      const preserve = () => {
        // Only use the earlier measurement when markdown already removed a
        // preview. For a new arrival read the actual current viewport, even
        // if its scroll event has not been delivered yet.
        if (!correct && scroller && !reading()) {
          correct = locked ?? (detached() ? restore : undefined) ?? capturePosition(scroller, true);
        }
      };
      const live = new Set<string>();
      for (const { bubble, job, blocks } of rows) {
        if (!job.previews?.length) continue;
        const nodes = paragraphs(bubble);
        for (const p of job.previews ?? []) {
          // The toast carries progress for automatic jobs. Adding a full
          // empty block for every queued image would shove the reader ahead.
          if (job.attemptKind === "automatic" && !p.imageId) continue;
          // The preview and final job have different IDs but share the slot.
          const key = job.chatId + "/" + job.messageKey + "/" + p.slotId;
          const block = blocks.find((b) => b.attrs.slotId === p.slotId);
          if (block && (!p.imageId || block.attrs.imageId === p.imageId)) continue;
          const point = block ? { target: block.frame, position: "beforeend" as const } : insertionPoint(bubble, nodes, p);
          if (!point) continue;
          let current = frames.get(key);
          if (!current || !current.wrapper.isConnected || current.target !== point.target || current.overlay !== !!block) {
            preserve();
            if (current) remove(current.wrapper);
            current = mount(point.target, point.position, p, width, !!block, current);
            frames.set(key, current);
          }
          // Host footer controls can appear on the stream -> saved-message
          // handoff, even when the image nodes stay mounted.
          if (current.jobId !== job.jobId) {
            preserve();
            current.jobId = job.jobId;
          }
          // Keep the node and scroll anchor when the provider corrects the planned size.
          if (!block && current.layout !== layoutKey(p, width)) {
            preserve();
            current.layout = layoutKey(p, width);
            current.frame.style.cssText = frameStyle(p, width);
          }
          live.add(key);
          reveal(current, p);
        }
      }
      for (const [key, item] of frames) if (!live.has(key)) {
        preserve();
        remove(item.wrapper);
        frames.delete(key);
      }
      if (correct) settle(correct);
      else if (!frames.size && !locked && !rows.length) watch(null);
      else if (!locked && !restore) measure();
    },
    destroy() {
      watch(null);
      replacements.clear();
      for (const item of frames.values()) remove(item.wrapper);
      frames.clear();
    },
  };
}
