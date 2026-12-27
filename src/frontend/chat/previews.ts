import { illustrationBlockStyles, imageResultUrl } from "../../shared/contract/chat-dom.js";
import type { IllustrationPreview } from "../../shared/contract/rpc.js";
import { BLOCK_SELECTOR, type BakedBlock } from "./dom.js";
import type { PreviewJob } from "./preview-handoff.js";

const PROSE = "p,h1,h2,h3,h4,h5,h6,li,pre,blockquote";
const EXCLUDED = "[data-ii-chat-wrapper],[data-spindle-mount],button,textarea,.asset-container,.image-container,details:not([open])," + BLOCK_SELECTOR;
const clean = (s: string) => s.replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

function readable(p: Element, held: boolean) {
  return (!p.closest(EXCLUDED) || (held && p.closest("[data-ii-display-hold]"))) &&
    !p.querySelector(PROSE) && !!p.textContent?.trim();
}

function paragraphs(bubble: Element, held = false): Element[] {
  return [...bubble.querySelectorAll(PROSE)].filter(p => readable(p, held));
}

/** Markdown can merge paragraphs, introduce headings or hide links. Match visible text on either side of the gap. */
function insertionPoint(bubble: Element, nodes: Element[], preview: IllustrationPreview, anchored: boolean) {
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
  const body = bubble.querySelector('[data-component="MessageContent"],[data-message-streaming="true"]') ?? bubble;
  const text = clean(body.textContent ?? "");
  // Once a frame has been placed in this exact swipe a late display
  // rewrite can consume both text anchors. Stay in its closest safe gap.
  if (anchored && nodes.length) {
    const target = nodes[Math.min(Math.max(preview.slotIndex, 0), nodes.length - 1)]!;
    return { target, position: "afterend" as const };
  }
  if (!anchored && (!before || !text.includes(before)) && (!after || !text.includes(after))) return null;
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

const MEDIA = "[data-ii-preview],[data-ii-held-slot]," + BLOCK_SELECTOR;
const frameId = (el: Element) => el.getAttribute("data-ii-preview") ?? el.getAttribute("data-ii-held-slot") ??
  el.getAttribute("data-inlay-illustrator-slot-id");

/** Preserve a visible paragraph or image, even when a virtualized row has
 * been replaced. Only follow the end if the user was actually at the end. */
type RestorePosition = (keepMovement?: boolean) => void;
export function capturePosition(scroller: Element, synchronous = false, preview = false,
  reserve?: (scroller: Element, height: number) => void): RestorePosition {
  const top = scroller.scrollTop;
  if (!scroller.clientHeight) return () => {};
  const oldGap = scroller.scrollHeight - scroller.clientHeight - top;
  const bottom = oldGap <= 1 && scroller.scrollHeight > scroller.clientHeight;
  // Lumiverse owns end-follow. Away from the end, a virtual resize can
  // move scrollTop even if the entire insertion was below the reader.
  const virtual = scroller.matches('[data-chat-scroll="true"]') && !!scroller.querySelector("[data-virtual-index]");
  if (virtual && bottom && !preview) return () => {};
  const root = scroller === scroller.ownerDocument.scrollingElement;
  const rect = scroller.getBoundingClientRect();
  const scale = !root && rect.height && (scroller as HTMLElement).offsetHeight ? rect.height / (scroller as HTMLElement).offsetHeight : 1;
  const y = root ? 0 : rect.top;
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    return box.bottom > y && box.top < y + scroller.clientHeight * scale && box.bottom > box.top;
  };
  // A long reply may have hundreds of paragraphs before the reader.
  // Skip offscreen rows, then narrow the search in normal vertical flow.
  // Fall back to a full scan for hidden or non-linear card content.
  const findAnchor = (root: Element) => {
    const nodes = root.querySelectorAll("[data-message-id] :is(" + PROSE + "," + MEDIA + ")");
    let start = 0, end = nodes.length;
    while (end - start > 16) {
      const mid = (start + end) >>> 1;
      const box = nodes[mid]!.getBoundingClientRect();
      if (box.height <= 0) { start = 0; break; }
      if (box.bottom <= y) start = mid + 1;
      else end = mid;
    }
    const scan = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        const el = nodes[i]!;
        if (visible(el) && (el.matches(MEDIA) || readable(el, true))) return el;
      }
    };
    return scan(start, nodes.length) ?? scan(0, start);
  };
  const rows = virtual && !bottom ? [...scroller.querySelectorAll("[data-virtual-index]")].filter(visible) : [];
  let anchor: Element | undefined;
  if (!bottom) for (const root of rows.length ? rows : [scroller]) {
    anchor = findAnchor(root);
    if (anchor) break;
  }
  // A viewport full of a card or widget may have no visible prose.
  const row = !anchor ? rows[0] : undefined;
  const message = anchor?.closest("[data-message-id]");
  const streaming = !!message?.querySelector('[data-message-streaming="true"]');
  const id = message?.getAttribute("data-message-id");
  const media = anchor && frameId(anchor);
  const index = message && anchor && !media ? Array.prototype.indexOf.call(message.querySelectorAll(PROSE), anchor) as number : -1;
  const sample = index >= 0 ? clean(anchor?.textContent ?? "").slice(0, 68) : "";
  const reference = anchor ?? row;
  const oldY = reference ? reference.getBoundingClientRect().top - y : 0;
  return (keepMovement = false) => {
    if (!scroller.isConnected || (!synchronous && Math.abs(scroller.scrollTop - top) > 1)) return;
    if (bottom) {
      if (keepMovement) return;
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
        next = current.querySelectorAll(PROSE)[index];
        if (!next || !readable(next, true) || (sample && !clean(next.textContent ?? "").startsWith(sample))) {
          next = paragraphs(current, true).find(el => clean(el.textContent ?? "").startsWith(sample));
        }
      }
    }
    if (next) {
      // During a gesture compare positions in the document, not the
      // viewport. The wheel/touch distance must survive a markdown swap.
      const delta = (next.getBoundingClientRect().top - (root ? 0 : scroller.getBoundingClientRect().top) - oldY) / scale +
        (keepMovement ? scroller.scrollTop - top : 0);
      if (virtual && !preview && (!streaming || !next.closest('[data-message-id]')?.querySelector('[data-message-streaming="true"]'))) {
        // Lumiverse handles actual movement of saved content. Undo only
        // a downward scroll that left the reader's block at the same
        // document position. A gesture cancels the entire correction.
        const drift = scroller.scrollTop - top;
        if (drift > 1 && Math.abs(delta + drift) <= 1) scroller.scrollTop = top;
        return;
      }
      if (Math.abs(delta) <= 0.5) return;
      const destination = scroller.scrollTop + delta;
      if (virtual && reserve && delta > 0 && oldGap > 1 &&
          destination >= scroller.scrollHeight - scroller.clientHeight - 2) {
        // The message has grown, but TanStack's virtual space still
        // describes the previous frame. Clamping even once to that stale
        // maximum tells Lumiverse the reader wants to follow the end.
        reserve(scroller, Math.ceil(destination + scroller.clientHeight + Math.min(oldGap, scroller.clientHeight)));
      }
      scroller.scrollTop = destination;
    }
  };
}

interface Frame {
  wrapper: Element;
  target: Element;
  frame: HTMLElement;
  layout: string;
  imageId?: string;
  image?: HTMLImageElement;
  retry?: ReturnType<typeof setTimeout>;
  held?: boolean;
  overlay: boolean;
  jobId?: string;
}

export function createPreviewLayer(
  inject: (target: Element, position: InsertPosition) => Element,
  remove: (wrapper: Element) => void,
) {
  const frames = new Map<string, Frame>();
  // Keep only the already decoded image node for a just-published slot.
  // A second card redraw can remove the saved block after its first paint.
  // Never retain the old message tree or reuse an image on another swipe.
  // Lumiverse reuses images by URL anywhere in the row. An adopted
  // image now belongs to the host. Do not remove it or hold its DOM tree.
  const decoded = new Map<string, { src: string; image: HTMLImageElement | WeakRef<HTMLImageElement> }>();
  const observing = () => frames.size > 0 || decoded.size > 0;
  let nextWrapper = 0;
  let scroller: Element | null = null;
  let reservePoint: Element | undefined;
  let reserveTick: number | undefined;
  function dropReserve() {
    if (reserveTick !== undefined) reservePoint?.ownerDocument.defaultView?.cancelAnimationFrame(reserveTick);
    reserveTick = undefined;
    if (reservePoint) remove(reservePoint);
    reservePoint = undefined;
  }
  function reserve(parent: Element, height: number) {
    const view = parent.ownerDocument.defaultView;
    if (!view?.requestAnimationFrame) return;
    if (!reservePoint?.isConnected) reservePoint = inject(parent, "beforeend");
    reservePoint.setAttribute("aria-hidden", "true");
    reservePoint.setAttribute("data-ii-scroll-extent", "");
    // An out-of-flow point extends the scroll range only. It neither
    // participates in row measurement nor adds height to the reply.
    reservePoint.setAttribute("style", "position:absolute;left:0;width:1px;height:1px;top:" + (height - 1) +
      "px;visibility:hidden;pointer-events:none;overflow-anchor:none");
    if (reserveTick !== undefined) view.cancelAnimationFrame(reserveTick);
    reserveTick = view.requestAnimationFrame(() => {
      reserveTick = view.requestAnimationFrame(() => { reserveTick = view.requestAnimationFrame(dropReserve); });
    });
  }
  let restore: RestorePosition | undefined;
  // A wheel event precedes the actual scroll. Do not take a new bottom
  // lock at the old position during that gap or during inertial scrolling.
  let quietUntil = 0;
  const reading = () => Date.now() < quietUntil;
  const measure = () => {
    // A display script may be holding a frozen row for several seconds.
    // Readers can move inside that row. Sample its inert text/images too.
    if (restore && scroller && [...frames.values()].some(f => f.held) &&
        !scroller.querySelector("[data-ii-display-hold]")) return;
    restore = scroller && observing() ? capturePosition(scroller, true, true, reserve) : undefined;
  };
  const replacements = new Map<Element, { restore: () => void; expires: number }>();
  let pendingMeasure: number | undefined;
  let correcting: number | undefined;
  let resize: ResizeObserver | undefined;
  let moved: MutationObserver | undefined;
  const stopResize = () => {
    resize?.disconnect();
    moved?.disconnect();
    resize = moved = undefined;
  };
  let locked: (() => void) | undefined;
  const events = (el: Element) => el === el.ownerDocument.scrollingElement ? el.ownerDocument : el;
  const onScroll = () => {
    if (reading()) quietUntil = Date.now() + 160;
    else if (locked) locked();
    // Keep the last pre-layout sample while a scroll event and markdown
    // replacement overlap. A missing sample must never be taken from the
    // temporary collapsed row between removal and reattachment.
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
    replacements.clear();
    onScroll();
    measure();
  };
  let viewport: ResizeObserver | undefined;
  let viewportWidth = 0;
  const reflow = () => {
    if (!scroller || viewportWidth === scroller.clientWidth) return;
    viewportWidth = scroller.clientWidth;
    if (restore && !locked && !reading() && observing()) settle(restore);
  };
  const watch = (next: Element | null) => {
    if (scroller === next) return;
    dropReserve();
    stopResize();
    viewport?.disconnect();
    viewport = undefined;
    if (scroller) {
      events(scroller).removeEventListener("scroll", onScroll);
      for (const type of ["wheel", "touchstart", "touchmove", "pointerdown"]) events(scroller).removeEventListener(type, interrupt, true);
      scroller.ownerDocument.removeEventListener("keydown", interrupt, true);
      scroller.ownerDocument.defaultView?.removeEventListener("resize", reflow);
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
      const view = next.ownerDocument.defaultView;
      viewportWidth = next.clientWidth;
      view?.addEventListener("resize", reflow);
      if (view?.ResizeObserver) {
        viewport = new view.ResizeObserver(reflow);
        viewport.observe(next);
      }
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
      // The virtualizer can translate a row without resizing it, e.g. when
      // the sidebar reflows earlier messages. Listen only while settling.
      if (view.MutationObserver) moved = new view.MutationObserver(() => { if (locked === correct) correct(); });
      for (const row of scroller.querySelectorAll("[data-virtual-index]")) {
        resize.observe(row);
        moved?.observe(row, { attributes: true, attributeFilter: ["style"] });
      }
    }
    const tick = () => {
      if (locked !== correct) return;
      correct();
      if (remaining-- > 0 && view?.requestAnimationFrame) correcting = view.requestAnimationFrame(tick);
      else {
        locked = undefined;
        correcting = undefined;
        stopResize();
        if (!observing()) watch(null);
        else measure();
      }
    };
    tick();
  }
  const damaged = (f: Frame) => !f.wrapper.isConnected || !f.target.isConnected ||
    f.frame.parentElement !== f.wrapper || !f.wrapper.hasAttribute("data-ii-preview") ||
    !!(f.image && (f.image.parentElement !== f.frame || f.image.getAttribute("src") !== imageResultUrl(f.imageId!)));
  const detached = () => [...frames.values()].some(f => !f.held && damaged(f));
  const prefix = (job: PreviewJob) => job.chatId + "/" + job.messageKey + "/";
  const release = (item: Frame) => {
    clearTimeout(item.retry);
    if (item.image) item.image.onload = item.image.onerror = null;
    remove(item.wrapper);
  };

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
    if (reuse) {
      if (reuse.overlay !== overlay) {
        reuse.frame.style.cssText = overlay ? "display:block;position:absolute;inset:0" : frameStyle(p, width);
      }
      wrapper.appendChild(reuse.frame);
      reuse.wrapper = wrapper;
      reuse.target = target;
      reuse.overlay = overlay;
      reuse.held = false;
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

  function reveal(current: Frame, p: IllustrationPreview, key: string) {
    if (!p.imageId) return;
    if (current.imageId === p.imageId && current.image) {
      // The host may have recycled just the inner span or image. Reuse
      // the decoded bitmap instead of waiting for another network load.
      if (current.image.parentElement !== current.frame) current.frame.appendChild(current.image);
      if (current.image.getAttribute("src") !== imageResultUrl(p.imageId)) current.image.src = imageResultUrl(p.imageId);
      return;
    }
    clearTimeout(current.retry);
    const item = decoded.get(key)?.image;
    const cached = item && "deref" in item ? item.deref() : item;
    decoded.delete(key);
    if (cached && !cached.isConnected && cached.getAttribute("src") === imageResultUrl(p.imageId)) {
      cached.style.setProperty("margin", "0", "important");
      current.image = cached;
      current.imageId = p.imageId;
      current.frame.replaceChildren(cached);
      return;
    }
    const image = current.frame.ownerDocument.createElement("img");
    current.image = image;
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
    let retries = 0;
    image.onerror = () => {
      if (current.image !== image) return;
      if (retries++ < 2) {
        current.retry = setTimeout(() => {
          if (current.image === image) image.src = imageResultUrl(p.imageId!);
        }, retries * 500);
      } else {
        image.alt = "Illustration unavailable";
        image.style.opacity = "1";
        current.frame.replaceChildren(image);
      }
    };
    current.frame.appendChild(image);
    image.src = imageResultUrl(p.imageId);
  }

  return {
    detached,
    hasMessage: (job: PreviewJob) => [...frames.keys(), ...decoded.keys()].some(key => key.startsWith(prefix(job))),
    protect(block: Element) {
      const parent = scrollParent(block);
      if (parent) replacements.set(block, { restore: capturePosition(parent), expires: Date.now() + 4000 });
    },
    sync(rows: Array<{ bubble: Element; job: PreviewJob; blocks: BakedBlock[] }>, width: number, released = false) {
      for (const [block, saved] of replacements) {
        if (saved.expires < Date.now()) replacements.delete(block);
        else if (!block.isConnected) {
          saved.restore();
          replacements.delete(block);
        }
      }
      if (decoded.size) {
        const keep = new Set(rows.flatMap(({ job }) => job.previews?.flatMap(p => {
          const key = prefix(job) + p.slotId;
          return p.imageId && decoded.get(key)?.src === imageResultUrl(p.imageId) ? [key] : [];
        }) ?? []));
        for (const key of decoded.keys()) if (!keep.has(key)) decoded.delete(key);
      }
      if (!rows.length && !frames.size) { watch(null); return; }
      // A virtualizer eviction is not a renderer replacement. Never restore
      // a detached bottom snapshot when the reader leaves this list/row.
      if (!rows.length && ![...frames.values()].some(f => f.wrapper.isConnected || f.target.isConnected)) {
        watch(null);
        for (const item of frames.values()) release(item);
        frames.clear();
        return;
      }
      if (rows.length) watch(scrollParent(rows[0]!.bubble));
      // Measure once per layout change. A host markdown swap needs the
      // position from before the swap, including during the final bake.
      // A second async display pass can return already-decoded blocks.
      // Even when no frame needs mounting the text can move by a full tile.
      let correct: RestorePosition | undefined = released ? locked ?? restore : undefined;
      const preserve = () => {
        // Only use the earlier measurement when markdown already removed a
        // preview. For a new arrival read the actual current viewport, even
        // if its scroll event has not been delivered yet.
        if (!correct && scroller) {
          const removed = detached() || [...frames.values()].some(f => f.held) ||
            (decoded.size > 0 && rows.some(({ job, blocks }) => job.previews?.some(p =>
              decoded.has(prefix(job) + p.slotId) && !blocks.some(b => b.attrs.slotId === p.slotId))));
          correct = locked ?? (removed ? restore : capturePosition(scroller, true, true, reserve));
        }
      };
      const live = new Set<string>();
      for (const { bubble, job, blocks } of rows) {
        if (!job.previews?.length) continue;
        let nodes: Element[] | undefined;
        for (const p of job.previews ?? []) {
          // The toast carries progress for automatic jobs. Adding a full
          // empty block for every queued image would shove the reader ahead.
          if (job.attemptKind === "automatic" && !p.imageId) continue;
          // The preview and final job have different IDs but share the slot.
          const key = prefix(job) + p.slotId;
          let current = frames.get(key);
          // The host can assign a message ID or re-align a slot after the
          // bitmap is visible. Keep that exact decoded node across the rekey.
          if (!current && p.imageId) {
            const old = [...frames].find(([id, frame]) => !live.has(id) && frame.imageId === p.imageId &&
              (id.startsWith(prefix(job)) || (id.startsWith(job.chatId + "/stream:") && frame.jobId === job.jobId)));
            if (old) {
              preserve();
              frames.delete(old[0]);
              current = old[1];
              current.wrapper.setAttribute("data-ii-preview", p.slotId);
              frames.set(key, current);
            }
          }
          const block = blocks.find(b => b.attrs.slotId === p.slotId && b.attrs.messageKey === job.messageKey);
          // The new revision can arrive in the DOM ahead of its RPC.
          // Don't overlay a stale published selection on a newer block.
          if (block && job.jobId.startsWith("published:") && block.attrs.imageId !== p.imageId) continue;
          if (block && (!p.imageId || (block.attrs.imageId === p.imageId && block.image &&
              (current?.image === block.image || (!current && !decoded.has(key)) ||
                (block.image.complete && block.image.naturalWidth > 0))))) {
            if (current?.image?.naturalWidth && current.imageId === p.imageId) {
              const image = current.image;
              image.onload = image.onerror = null;
              const adopted = block.image === image;
              if (!adopted) {
                image.remove();
                image.style.opacity = "1";
              }
              decoded.set(key, { src: imageResultUrl(current.imageId!), image: adopted ? new WeakRef(image) : image });
              while (decoded.size > 12) decoded.delete(decoded.keys().next().value!);
            }
            continue;
          }
          if (bubble.querySelector("[data-display-pending]")) {
            if (current) {
              current.held = true;
              live.add(key);
            }
            continue;
          }
          const point = block ? { target: block.frame, position: "beforeend" as const } :
            insertionPoint(bubble, nodes ??= paragraphs(bubble), p, !!current || job.jobId.startsWith("published:"));
          if (!point) continue;
          if (!current || damaged(current) || current.target !== point.target || current.overlay !== !!block) {
            preserve();
            if (current) remove(current.wrapper);
            current = mount(point.target, point.position, p, width, !!block, current);
            frames.set(key, current);
          }
          current.held = false;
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
          reveal(current, p, key);
        }
      }
      for (const [key, item] of frames) if (!live.has(key)) {
        preserve();
        release(item);
        frames.delete(key);
      }
      if (correct && reading()) {
        // Respect native momentum. Compensate only our synchronous DOM
        // change, never a subsequent wheel/touch/key scroll.
        correct(true);
        measure();
      } else if (correct) settle(correct);
      else if (!observing() && !locked && !rows.some(r => !r.job.jobId.startsWith("published:"))) watch(null);
      else if (!locked && !restore) measure();
    },
    destroy() {
      watch(null);
      replacements.clear();
      decoded.clear();
      for (const item of frames.values()) release(item);
      frames.clear();
    },
  };
}
