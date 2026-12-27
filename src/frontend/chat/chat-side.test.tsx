import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { RpcClient } from "../rpc/client.js";
import { AppController } from "../state/app-state.js";
import { createFakeSpindleContext } from "../dev/fake-context.js";
import { createFullMockBackend } from "../dev/mock/index.js";
import { mockChat } from "../dev/mock/chat.js";
import { renderChatFixture } from "../dev/chat-fixture.js";
import { createChatSide, type ChatSideController, type ChatSideOptions } from "./controller.js";
import { capturePosition, createPreviewLayer } from "./previews.js";
import { bakedBlocks, findBakedImage } from "./dom.js";
import { renderIllustrationBlock } from "../../shared/contract/chat-dom.js";
import { runtimeCornerPreference } from "./corner.js";
import { createZoomViewer, type ZoomViewer } from "../zoom/index.js";

// Private happy-dom window (other test files install DOM fakes on globalThis).
const win = new Window({ url: "http://localhost/", width: 1440, height: 900 });
const doc = win.document as unknown as Document;

const frameGlobals = globalThis as { requestAnimationFrame?: unknown; cancelAnimationFrame?: unknown };
const savedFrames = { request: frameGlobals.requestAnimationFrame, cancel: frameGlobals.cancelAnimationFrame };
beforeAll(() => {
  frameGlobals.requestAnimationFrame = (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0);
  frameGlobals.cancelAnimationFrame = (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle);
});
afterAll(() => {
  frameGlobals.requestAnimationFrame = savedFrames.request;
  frameGlobals.cancelAnimationFrame = savedFrames.cancel;
  win.happyDOM.abort();
});

async function until<T>(read: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("until: timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Rig { mock: ReturnType<typeof createFullMockBackend>; app: AppController; chat: ChatSideController; zoom: ZoomViewer; opened: Array<{ slotId: string; entryId?: string }>; host: ReturnType<typeof createFakeSpindleContext>; destroy(): void }

const rigs: Rig[] = [];
function rig(extra: Partial<ChatSideOptions> = {}): Rig {
  doc.body.innerHTML = '<div id="ii-preview-chat"></div>';
  const mock = createFullMockBackend({ latencyMs: 0, timeScale: 0 });
  const fake = createFakeSpindleContext(doc, mock);
  const app = new AppController(new RpcClient(mock.transport, { clientId: "test" }));
  const fixture = renderChatFixture(doc, mock);
  const opened: Rig["opened"] = [];
  const zoom = createZoomViewer(fake.ctx, app, { doc });
  const chat = createChatSide(fake.ctx, app, { doc, debounceMs: 0, getActiveChatId: () => "chat-1", openZoom: (target) => { opened.push(target); zoom.open(target); }, ...extra });
  const r: Rig = { mock, app, chat, zoom, opened, host: fake, destroy: () => { chat.destroy(); zoom.destroy(); app.destroy(); fixture.destroy(); } };
  rigs.push(r);
  return r;
}
afterEach(() => {
  for (const r of rigs.splice(0)) r.destroy();
  doc.body.innerHTML = "";
});

const q = (selector: string) => doc.querySelector(selector) as HTMLElement | null;
const calls = (r: Rig, method: string) => r.mock.calls.filter((c) => c.method === method);

describe("chat side (DOM, dev mock)", () => {
  test("injects footers for eligible messages and edge controls over baked images", async () => {
    const r = rig();
    await until(() => q('[data-message-id="msg-2"] .ii-am-chat-footer'));
    expect(q('[data-message-id="msg-1"] .ii-am-chat-footer')).toBeNull();
    expect(q('[data-message-id="msg-4"] .ii-am-chat-footer__generate')?.getAttribute("data-ii-attempt")).toBe("initial");
    expect(q('[data-message-id="msg-5"] .ii-am-chat-footer__generate')?.getAttribute("data-ii-attempt")).toBe("retry");
    const footer = q('[data-message-id="msg-2"] .ii-am-chat-footer')!;
    expect(footer.querySelector(".ii-am-chat-footer__revision-count")?.textContent).toBe("2/2");
    // Footers live in the host's message_footer mount, inside our own wrapper.
    expect(footer.closest('[data-spindle-mount="message_footer"]')).not.toBeNull();
    const edges = await until(() => doc.querySelectorAll('[data-message-id="msg-2"] .ii-am-chat-edge').length === 2 && doc.querySelectorAll('[data-message-id="msg-2"] .ii-am-chat-edge'));
    expect(edges[0]!.querySelector(".ii-am-chat-edge__count")?.textContent).toBe("2/3");
    expect(edges[1]!.querySelector(".ii-am-chat-edge__count")).toBeNull();
    expect(edges[1]!.querySelector(".ii-am-chat-edge__regenerate")).not.toBeNull();
    // Edge controls sit inside the baked frame (positioned overlay).
    expect(edges[0]!.closest(".inlay-illustrator-frame")).not.toBeNull();
    void r;
  });

  test("preview reserves a gap, fills in place, survives a remount and disappears on cancel", async () => {
    const r = rig();
    await r.app.init();
    await until(() => q('[data-message-id="msg-4"] .ii-am-chat-footer'));
    const bubble = q('[data-message-id="msg-4"]')!;
    const preview = { slotId: "slot-4", slotIndex: 0, before: "theme for our class booth.", after: "Mina finally", width: 1216, height: 832 };
    const send = (imageId?: string) => r.mock.emit("generation.progress", {
      jobId: "progress", chatId: "chat-1", messageKey: "illustration:msg-4@0", attemptKind: "initial",
      status: "running", phase: "generating", progress: { label: "Image 1/2" }, requestedCount: 2,
      completedSlots: 0, failedSlots: 0, canRetry: false, canRestart: false, previews: [{ ...preview, imageId }],
    });
    send();
    const wrapper = await until(() => bubble.querySelector("[data-ii-preview]"));
    expect(wrapper.previousElementSibling?.tagName).toBe("P");
    expect(wrapper.nextElementSibling?.tagName).toBe("P");
    const style = wrapper.firstElementChild?.getAttribute("style");
    expect(style).toMatch(/1216\s*\/\s*832/);
    send("ready");
    const img = await until(() => wrapper.querySelector("img"));
    expect(img.getAttribute("src")).toBe("/api/v1/image-gen/results/ready");
    // A theme's normal image spacing must stay outside the fixed-size frame.
    const theme = doc.createElement("style");
    theme.textContent = '[data-message-id] img { margin: 34px 0; }';
    doc.body.appendChild(theme);
    const other = doc.createElement("img");
    bubble.appendChild(other);
    for (const image of [img, q(".inlay-illustrator-frame > img.inlay-illustrator-img")!]) {
      const css = doc.defaultView!.getComputedStyle(image);
      expect(css.marginTop).toBe("0px");
      expect(css.marginBottom).toBe("0px");
    }
    expect(doc.defaultView!.getComputedStyle(other).marginTop).toBe("34px");
    expect(wrapper.firstElementChild?.getAttribute("style")).toBe(style);
    const frame = wrapper.firstElementChild;
    Object.assign(preview, { width: 1024, height: 576 });
    send("ready");
    await until(() => frame?.getAttribute("style")?.match(/1024\s*\/\s*576/));
    expect(wrapper.firstElementChild).toBe(frame);
    expect(wrapper.querySelector("img")).toBe(img);
    wrapper.remove();
    r.chat.reconcileNow();
    expect(bubble.querySelectorAll("[data-ii-preview] img")).toHaveLength(1);
    r.mock.emit("generation.finished", { jobId: "progress", chatId: "chat-1", messageKey: "illustration:msg-4@0", result: "cancelled" });
    await until(() => !bubble.querySelector("[data-ii-preview]"));
    expect(bubble.querySelectorAll("p")).toHaveLength(2);
  });

  test("shows ready images in the live reply before a saved state exists, without inserting queued placeholders", async () => {
    const r = rig();
    await r.app.init();
    const row = doc.createElement("div");
    row.dataset.messageId = "staged";
    doc.body.appendChild(row);
    const html = '<article data-message-id="staged" data-part="streaming"><div data-message-streaming="true"><p>The train slowed.</p><p>The platform was empty.</p></div></article>';
    row.innerHTML = html;
    const preview = { slotId: "c", slotIndex: 0, before: "The train slowed.", after: "", width: 832, height: 1216 };
    const send = (id?: string, chatId = "chat-1", messageId = "staged", jobId = "stream:g") => r.mock.emit("generation.progress", {
      jobId, chatId, messageKey: "illustration:" + messageId + "@0", attemptKind: "automatic",
      status: "running", phase: "streaming-preview", progress: { label: "Image 1/2" }, requestedCount: 2,
      completedSlots: id ? 1 : 0, failedSlots: 0, canRetry: false, canRestart: false, previews: [{ ...preview, imageId: id }],
    });
    send("foreign", "chat-2", "staged", "stream:foreign");
    send("another", "chat-1", "elsewhere", "stream:unrelated");
    send();
    r.chat.reconcileNow();
    expect(row.querySelector("[data-ii-preview]")).toBeNull();
    send("arrival");
    const img = await until(() => row.querySelector("[data-ii-preview] img"));
    expect(img.getAttribute("src")).toEndWith("/arrival");
    expect(row.querySelector(".ii-am-chat-footer")).toBeNull();
    expect(row.querySelector("[data-ii-preview]")?.previousElementSibling?.textContent).toBe("The train slowed.");
    row.innerHTML = html.replace("empty.", "empty. A whistle sounded.");
    await until(() => row.querySelector("[data-ii-preview] img"));
    expect(row.querySelector("[data-ii-preview] img")).toBe(img);
    expect(row.querySelectorAll("[data-ii-preview]")).toHaveLength(1);
    r.mock.emit("generation.finished", { jobId: "stream:g", chatId: "chat-1", messageKey: "illustration:staged@0", result: "completed" });
    send("arrival", "chat-1", "staged", "job:final");
    r.chat.reconcileNow();
    expect(row.querySelector("[data-ii-preview] img")).toBe(img);
    expect(row.querySelectorAll("[data-ii-preview]")).toHaveLength(1);
  });

  test("hides card images while waiting and through host redraws without hiding the Inlay preview", async () => {
    const r = rig();
    await r.app.init();
    const row = doc.createElement("div");
    const asset = '<span class="_proseImageWrap_1"><img src="/api/v1/images/alice" data-lightbox></span>';
    const html = '<article data-message-id="live" data-part="streaming"><img class="avatar" src="/api/v1/images/avatar">' +
      '<div data-component="MessageContent" data-message-streaming="true"><p>At the gate.</p><p>' + asset + '</p>' +
      '<div class="image-container" style="background-image: url(&quot;/api/v1/images/alice&quot;);height:510px" tabindex="0">\n</div>' +
      '<div class="themed" style="background-image:url(/api/v1/images/paper)">Dialogue</div>' +
      '<img class="raw" src="alice"><p>She waved.</p><img data-lightbox class="link" src="https://example.org/foo"></div></article>';
    row.innerHTML = html + html.replace('id="live"', 'id="other"').replace('part="streaming"', 'part="character"');
    const display = (selector: string) => doc.defaultView!.getComputedStyle(row.querySelector(selector)!).display;
    const target = { jobId: "stream:card", chatId: "chat-1", messageKey: "illustration:live@0" };
    const waiting = { ...target, attemptKind: "automatic", status: "running", phase: "waiting-chat", suppressNativeAssets: true,
      progress: { label: "Waiting" }, requestedCount: 1, completedSlots: 0, failedSlots: 0, canRetry: false, canRestart: false } as const;
    r.mock.emit("generation.progress", waiting);
    await until(() => r.app.state.generationJobs[target.jobId]);
    r.chat.reconcileNow();
    doc.body.appendChild(row);
    expect(display("span img[data-lightbox]")).toBe("none");
    expect(display(".raw")).toBe("none");
    expect(display(".image-container")).toBe("none");
    expect(display(".themed")).not.toBe("none");
    expect(display('[data-message-id="other"] .image-container')).not.toBe("none");
    expect(display(".avatar")).not.toBe("none");
    expect(display(".link")).not.toBe("none");
    expect(display('[data-message-id="other"] span img')).not.toBe("none");
    r.mock.emit("generation.progress", { ...waiting, phase: "streaming-preview", completedSlots: 1,
      previews: [{ slotId: "c", slotIndex: 0, before: "At the gate.", after: "She waved.", width: 832, height: 1216, imageId: "arrival" }] });
    const img = await until(() => row.querySelector<HTMLImageElement>("[data-ii-preview] img"));
    // Lumiverse's nodeKey uses the id of each non-image sibling. A card
    // tile and a preview must never be candidates for the same node.
    const preview = img.closest("[data-ii-preview]")!;
    expect(!!preview.id).toBe(true);
    expect(preview.id).not.toBe(row.querySelector(".image-container")!.id);
    // Re-render the whole message while the image is detached and finishes decoding.
    row.innerHTML = html.replace("alice", "alice2");
    Object.defineProperty(img, "decode", { value: undefined });
    img.dispatchEvent(new doc.defaultView!.Event("load"));
    expect(display("span img[data-lightbox]")).toBe("none");
    r.chat.reconcileNow();
    expect(row.querySelector("[data-ii-preview] img")).toBe(img);
    expect(img.style.opacity).toBe("1");
    expect(display("[data-ii-preview] img")).not.toBe("none");
    r.mock.emit("generation.finished", { ...target, result: "completed" });
    await until(() => r.app.isFinishedJob(target.jobId));
    r.chat.reconcileNow();
    expect(display("span img[data-lightbox]")).toBe("none");
    r.host.emitHostEvent("MESSAGE_SWIPED", { message: { id: "live", swipe_id: 1 } });
    r.chat.reconcileNow();
    expect(display("span img[data-lightbox]")).not.toBe("none");
    expect(display(".image-container")).not.toBe("none");
  });

  test("a recycled preview's missing inner nodes, source and both prose anchors recover before paint", async () => {
    const r = rig();
    await r.app.init();
    const row = doc.createElement("article");
    row.dataset.messageId = "recycled";
    row.dataset.part = "streaming";
    row.innerHTML = '<div data-message-streaming="true"><p>The tram stopped.</p><p>In the rain.</p></div>';
    doc.body.appendChild(row);
    const preview = { slotId: "slot-a", slotIndex: 0, imageId: "tram", before: "The tram stopped.", after: "In the rain.", width: 832, height: 1216 };
    r.mock.emit("generation.progress", {
      jobId: "stream:recycle", chatId: "chat-1", messageKey: "illustration:recycled@0", attemptKind: "automatic",
      status: "running", phase: "streaming-preview", progress: { label: "Live" }, requestedCount: 1,
      completedSlots: 1, failedSlots: 0, canRetry: false, canRestart: false, previews: [preview], suppressNativeAssets: true,
    });
    const selector = "[data-ii-preview] img";
    const img = await until(() => row.querySelector(selector));
    row.querySelector("[data-ii-preview]")!.replaceChildren();
    await until(() => row.querySelector(selector) === img);
    img.remove();
    await until(() => row.querySelector(selector) === img);
    img.setAttribute("src", "/api/v1/images/native");
    await until(() => row.querySelector(selector)?.getAttribute("src")?.endsWith("/tram"));
    row.innerHTML = '<div data-message-streaming="true"><p>New heading</p><div class="asset-container asset-scene" style="height:300px"></div><p>Formatted.</p></div>';
    await until(() => row.querySelector(selector) === img);
    expect(row.querySelectorAll(selector)).toHaveLength(1);
    expect(img.closest("[data-ii-preview]")?.previousElementSibling?.textContent).toBe("New heading");
    expect(doc.defaultView!.getComputedStyle(row.querySelector(".asset-scene")!).display).toBe("none");
  });

  test("stream handoff merges incremental arrivals, preserves updated swipes and clears real failures", async () => {
    const r = rig();
    await r.app.init();
    const row = doc.createElement("article");
    row.dataset.messageId = "handoff";
    row.dataset.part = "streaming";
    row.innerHTML = '<div data-message-streaming="true"><p>First.</p><p>Second.</p><p>Third.</p></div>';
    doc.body.appendChild(row);
    const target = { chatId: "chat-1", messageKey: "illustration:handoff@0" };
    const first = { slotId: "first", slotIndex: 0, before: "First.", after: "Second.", width: 700, height: 920, imageId: "one" };
    const next = { ...first, slotId: "second", slotIndex: 1, before: "Second.", after: "Third.", imageId: "two" };
    const send = (jobId: string, previews: typeof first[]) => r.mock.emit("generation.progress", {
      ...target, jobId, attemptKind: "automatic", status: "running", phase: "generating", progress: { label: "Live" },
      requestedCount: 2, completedSlots: previews.length, failedSlots: 0, canRetry: false, canRestart: false, previews,
    });
    const images = () => row.querySelectorAll("[data-ii-preview] img");
    send("stream:first", [first]);
    const img = await until(() => images()[0]);
    r.mock.emit("generation.finished", { ...target, jobId: "stream:first", result: "completed" });
    await until(() => r.app.isFinishedJob("stream:first"));
    expect(r.chat.runtime.finished.some(f => f.jobId === "stream:first")).toBe(false);
    r.host.emitHostEvent("MESSAGE_SWIPED", { action: "updated", message: { id: "handoff", swipe_id: 0 } });
    r.chat.reconcileNow();
    expect(images()[0] === img).toBe(true);
    send("final:first", []);
    send("final:first", [next]);
    await until(() => images().length === 2);
    expect(images()[0] === img).toBe(true);
    r.mock.emit("generation.finished", { ...target, jobId: "final:first", result: "cancelled" });
    await until(() => images().length === 0);
    send("stream:second", [first]);
    await until(() => images().length === 1);
    r.mock.emit("generation.finished", { ...target, jobId: "stream:second", result: "completed" });
    await until(() => r.app.isFinishedJob("stream:second"));
    r.mock.emit("generation.finished", { ...target, jobId: "final:declined", result: "failed" });
    await until(() => images().length === 0);
  });

  test("restores native assets on cancellation and leaves Show alone", async () => {
    const r = rig();
    await r.app.init();
    const row = doc.createElement("article");
    row.dataset.messageId = "cancel";
    row.dataset.part = "streaming";
    row.innerHTML = '<div data-message-streaming="true"><img src="/api/v1/images/card"></div>';
    doc.body.appendChild(row);
    const target = { jobId: "stream:cancel", chatId: "chat-1", messageKey: "stream:cancel" };
    const waiting = { ...target, attemptKind: "automatic", status: "running", phase: "waiting-chat",
      progress: { label: "Waiting" }, requestedCount: 1, completedSlots: 0, failedSlots: 0, canRetry: false, canRestart: false } as const;
    const display = () => doc.defaultView!.getComputedStyle(row.querySelector("img")!).display;
    r.mock.emit("generation.progress", waiting);
    await until(() => r.app.state.generationJobs[target.jobId]);
    r.chat.reconcileNow();
    expect(display()).not.toBe("none");
    r.mock.emit("generation.progress", { ...waiting, suppressNativeAssets: true });
    await until(() => r.app.state.generationJobs[target.jobId]?.suppressNativeAssets);
    r.chat.reconcileNow();
    expect(display()).toBe("none");
    r.mock.emit("generation.finished", { ...target, result: "cancelled" });
    await until(() => r.app.isFinishedJob(target.jobId));
    r.chat.reconcileNow();
    expect(display()).not.toBe("none");
  });

  test("anchor follows the visible paragraph through replacement, respects scrolling and pins only the bottom", () => {
    const scroller = doc.createElement("div");
    doc.body.appendChild(scroller);
    scroller.innerHTML = '<div data-message-id="m"><p>read here</p></div>';
    let height = 1000;
    Object.defineProperties(scroller, { clientHeight: { value: 250 }, scrollHeight: { get: () => height } });
    const place = (y: number) => {
      scroller.querySelector("p")!.getBoundingClientRect = () => ({ top: y, bottom: y + 100 } as DOMRect);
    };
    scroller.scrollTop = 200;
    place(15);
    const restore = capturePosition(scroller);
    scroller.firstElementChild!.innerHTML = "<p>read here</p>";
    place(135);
    restore();
    expect(scroller.scrollTop).toBe(320);
    const interrupted = capturePosition(scroller);
    scroller.scrollTop = 40;
    place(200);
    interrupted();
    expect(scroller.scrollTop).toBe(40);
    scroller.scrollTop = 750;
    const follow = capturePosition(scroller);
    height += 120;
    follow();
    expect(scroller.scrollTop).toBe(870);
    // Native scroll anchoring can move only partway through a synchronous batch.
    const insert = capturePosition(scroller, true);
    height += 500;
    scroller.scrollTop += 205;
    insert();
    expect(scroller.scrollTop).toBe(1370);
    scroller.scrollTop = 100;
    place(10);
    const partial = capturePosition(scroller, true);
    scroller.scrollTop += 50;
    place(25);
    partial();
    expect(scroller.scrollTop).toBe(165);
  });

  test("leaves the virtual tail and saved rows to Lumiverse, even across handoff", () => {
    const scroller = doc.createElement("div");
    scroller.dataset.chatScroll = "true";
    scroller.innerHTML = '<article data-virtual-index="1" data-message-id="staged"><div data-message-streaming="true"><p>Story</p></div></article>';
    doc.body.appendChild(scroller);
    let height = 1000, y = 5;
    Object.defineProperties(scroller, { clientHeight: { value: 250 }, scrollHeight: { get: () => height } });
    scroller.querySelector("p")!.getBoundingClientRect = () => ({ top: y, bottom: y + 30 } as DOMRect);
    scroller.scrollTop = 750;
    const follow = capturePosition(scroller, true);
    height += 510;
    follow();
    expect(scroller.scrollTop).toBe(750);
    scroller.scrollTop = 300;
    const reading = capturePosition(scroller, true);
    y += 90;
    reading();
    expect(scroller.scrollTop).toBe(390);
    scroller.querySelector("div")!.removeAttribute("data-message-streaming");
    const saved = capturePosition(scroller, true);
    y += 90;
    reading();
    saved();
    expect(scroller.scrollTop).toBe(390);
  });

  test("the host can adopt a preview by URL without losing the zoomable saved image", () => {
    const layer = createPreviewLayer((target, where) =>
      target.insertAdjacentElement(where, doc.createElement("div"))!, el => el.remove());
    const bubble = doc.createElement("article");
    doc.body.appendChild(bubble);
    bubble.innerHTML = "<p>Midday on the quay.</p>";
    const p = { slotId: "slot", slotIndex: 0, before: "Midday on the quay.", after: "", width: 768, height: 1024, imageId: "quay" };
    const job = { jobId: "stream:test", chatId: "c", messageKey: "illustration:m@0", attemptKind: "automatic" as const, previews: [p] };
    try {
      layer.sync([{ bubble, blocks: [], job }], 70);
      const img = bubble.querySelector("img")!;
      Object.defineProperties(img, { naturalWidth: { value: p.width }, complete: { value: true } });
      bubble.insertAdjacentHTML("beforeend", renderIllustrationBlock({
        ...p, ...job, messageId: "m", swipeId: 0, revisionId: "r", entryId: "e", assetName: "quay",
        imageIndex: 0, entryIndex: 1, entryCount: 1, widthPercent: 70, canRegenerate: true,
      }));
      // reconcileMessageHtml pools img elements by src across the entire reply.
      const block = bakedBlocks(bubble)[0]!;
      block.image!.replaceWith(img);
      layer.sync([{ bubble, blocks: bakedBlocks(bubble), job }], 70);
      expect(bubble.querySelector("[data-ii-preview]")).toBeNull();
      expect(block.frame.querySelector("img")).toBe(img);
      const hit = findBakedImage({ target: img } as unknown as Event);
      expect(hit?.attrs.entryId).toBe("e");
      layer.destroy();
      expect(block.frame.querySelector("img")).toBe(img);
    } finally {
      layer.destroy();
      bubble.remove();
    }
  });

  test("a preview below an older message cannot drag the reader down on a late virtual resize", async () => {
    const previews = createPreviewLayer((target, where) =>
      target.insertAdjacentElement(where, doc.createElement("div"))!, el => el.remove());
    const list = doc.createElement("div");
    list.dataset.chatScroll = "true";
    list.innerHTML = '<article data-virtual-index="1" data-message-id="earlier"><p>Keep reading here.</p></article>' +
      '<article data-virtual-index="2" data-message-id="tail" data-part="streaming"><div data-message-streaming="true"><p>The docks.</p></div></article>';
    doc.body.appendChild(list);
    Object.defineProperties(list, { clientHeight: { value: 240 }, scrollHeight: { value: 2400 } });
    list.scrollTop = 350;
    const first = list.querySelector("p")!;
    first.getBoundingClientRect = () => ({ top: 360 - list.scrollTop, bottom: 440 - list.scrollTop } as DOMRect);
    previews.sync([{ bubble: list.lastElementChild!, blocks: [], job: { jobId: "stream:tail", chatId: "chat-1", messageKey: "illustration:tail@0",
      attemptKind: "automatic", status: "running", phase: "streaming-preview", progress: { label: "Ready" },
      requestedCount: 1, completedSlots: 1, failedSlots: 0, canRetry: false, canRestart: false,
      previews: [{ slotId: "slot", slotIndex: 0, before: "The docks.", after: "", width: 600, height: 800, imageId: "dock" }] } }], 70);
    // The list measures a newly inserted row on the following frame.
    list.scrollTop += 640;
    list.dispatchEvent(new doc.defaultView!.Event("scroll"));
    try {
      await new Promise(resolve => win.requestAnimationFrame(resolve));
      expect(list.scrollTop).toBe(350);
      expect(first.getBoundingClientRect().top).toBe(10);
      expect(list.querySelectorAll("[data-ii-preview] img")).toHaveLength(1);
      list.dispatchEvent(new doc.defaultView!.Event("wheel"));
      list.scrollTop = 525;
      await new Promise(resolve => win.requestAnimationFrame(resolve));
      expect(list.scrollTop).toBe(525);
    } finally {
      previews.destroy();
    }
  });

  test("a wheel gesture prevents a redraw from reclaiming the reader's scroll position", async () => {
    const r = rig();
    await r.app.init();
    const list = doc.createElement("div");
    list.dataset.chatScroll = "true";
    list.innerHTML = '<article data-message-id="reading" data-part="streaming"><p>A small boat.</p></article>';
    doc.body.appendChild(list);
    Object.defineProperty(list, "clientHeight", { value: 240 });
    Object.defineProperty(list, "scrollHeight", { value: 1200 });
    list.scrollTop = 350;
    const measure = (top: number) => {
      list.querySelector("p")!.getBoundingClientRect = () => ({ top, bottom: top + 60 } as DOMRect);
    };
    measure(10);
    r.mock.emit("generation.progress", { jobId: "stream:read", chatId: "chat-1", messageKey: "illustration:reading@0",
      attemptKind: "automatic", status: "running", phase: "streaming-preview", progress: { label: "Ready" },
      requestedCount: 1, completedSlots: 1, failedSlots: 0, canRetry: false, canRestart: false,
      previews: [{ slotId: "slot", slotIndex: 0, before: "A small boat.", after: "", width: 600, height: 800, imageId: "boat" }] });
    await until(() => list.querySelector("[data-ii-preview]"));
    list.dispatchEvent(new doc.defaultView!.Event("wheel"));
    list.querySelector("article")!.innerHTML = "<p>A small boat.</p>";
    measure(30);
    r.chat.reconcileNow();
    list.scrollTop = 290;
    measure(90);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(list.scrollTop).toBe(290);
    expect(list.querySelectorAll("[data-ii-preview]")).toHaveLength(1);
  });

  test("footer generate starts a job, shows busy, and the new revision arrives", async () => {
    const r = rig();
    const button = await until(() => q('[data-message-id="msg-4"] .ii-am-chat-footer__generate'));
    button.click();
    await until(() => calls(r, "generation.start").length === 1);
    expect(calls(r, "generation.start")[0]!.params).toMatchObject({ chatId: "chat-1", messageId: "msg-4", swipeIndex: 0, attemptKind: "initial" });
    await until(() => q('[data-message-id="msg-4"] .ii-am-chat-edge'));
    expect(mockChat(r.mock.db).messages.find((m) => m.messageId === "msg-4")!.revisions.length).toBe(1);
    await until(() => q('[data-message-id="msg-4"] .ii-am-chat-footer__generate')?.getAttribute("data-ii-attempt") === "reroll");
  });

  test("revision pager and history pager call the history RPCs", async () => {
    const r = rig();
    const previous = await until(() => q('[data-message-id="msg-2"] [data-ii-action="revision-previous"]'));
    previous.click();
    await until(() => calls(r, "history.selectRevision").length === 1);
    expect(calls(r, "history.selectRevision")[0]!.params).toMatchObject({ messageKey: "illustration:msg-2@0", revisionId: "rev-2a" });
    // Back to the newest revision for the history pager.
    await until(() => q('[data-message-id="msg-2"] .ii-am-chat-footer__revision-count')?.textContent === "1/2");
    q('[data-message-id="msg-2"] [data-ii-action="revision-next"]')!.click();
    const next = await until(() => q('[data-message-id="msg-2"] [data-ii-action="history-next"]'));
    next.click();
    await until(() => calls(r, "history.selectEntry").length === 1);
    expect(calls(r, "history.selectEntry")[0]!.params).toMatchObject({ slotId: "illustration:msg-2@0:slot:0", entryId: "entry-5" });
    await until(() => q('[data-message-id="msg-2"] .ii-am-chat-edge__count')?.textContent === "3/3");
  });

  test("animate: the first click rigs and plays the image, the next one stops it, a failed rig says why", async () => {
    const attached: Array<{ canvas: HTMLCanvasElement; destroyed: boolean }> = [];
    const renderer = {
      available: true,
      reducedMotion: false,
      playing: 0,
      attach(target: { canvas: HTMLCanvasElement }) {
        const entry = { canvas: target.canvas, destroyed: false };
        attached.push(entry);
        return { destroy: () => void (entry.destroyed = true) };
      },
      destroy() {},
    };
    const r = rig({ createPuppetRenderer: () => renderer } as Partial<ChatSideOptions>);
    const blocks = await until(() => doc.querySelectorAll('[data-message-id="msg-2"] [data-inlay-illustrator="true"]').length === 2 && [...doc.querySelectorAll('[data-message-id="msg-2"] [data-inlay-illustrator="true"]')]);
    const imageIds = blocks.map((b) => b.getAttribute("data-inlay-illustrator-image-id")!);
    const animate = (i: number) => blocks[i]!.querySelector<HTMLElement>(".ii-am-chat-edge__animate");
    await until(() => animate(0)?.getAttribute("data-ii-puppet") === "off");
    expect(animate(0)!.getAttribute("aria-label")).toBe("Animate image");
    expect(calls(r, "puppet.get").flatMap((c) => (c.params as { imageIds: string[] }).imageIds)).toEqual(expect.arrayContaining(imageIds));

    animate(0)!.click();
    await until(() => animate(0)?.getAttribute("data-ii-puppet") === "playing");
    expect(calls(r, "puppet.rig").map((c) => c.params)).toEqual([{ imageId: imageIds[0] }]);
    expect(animate(0)!.getAttribute("aria-pressed")).toBe("true");
    expect(animate(0)!.getAttribute("aria-label")).toBe("Stop animation");
    // A canvas layer over that image only, handed to the shared renderer.
    const canvas = await until(() => blocks[0]!.querySelector<HTMLCanvasElement>(".inlay-illustrator-frame canvas.ii-am-puppet-canvas"));
    expect(blocks[1]!.querySelector("canvas.ii-am-puppet-canvas")).toBeNull();
    expect(attached.map((a) => a.canvas)).toEqual([canvas]);

    animate(0)!.click();
    await until(() => animate(0)?.getAttribute("data-ii-puppet") === "off");
    expect(calls(r, "puppet.setEnabled").at(-1)!.params).toEqual({ imageId: imageIds[0], enabled: false });
    await until(() => !blocks[0]!.querySelector("canvas.ii-am-puppet-canvas"));
    expect(attached[0]!.destroyed).toBe(true);
    // Turning it back on reuses the stored rig.
    animate(0)!.click();
    await until(() => animate(0)?.getAttribute("data-ii-puppet") === "playing");
    expect(calls(r, "puppet.rig")).toHaveLength(1);

    r.mock.db.extra.puppetFail = { [imageIds[1]!]: "comic" };
    animate(1)!.click();
    await until(() => animate(1)?.getAttribute("data-ii-puppet") === "failed");
    expect(animate(1)!.getAttribute("title")).toBe("Comic pages with several panels can't be animated. Click to try again.");
    await until(() => doc.body.textContent?.includes("This image can't be animated"));
    expect(blocks[1]!.querySelector("canvas.ii-am-puppet-canvas")).toBeNull();
  });

  test("regenerate calls generation.regenerateSlot and shows the spinner", async () => {
    const r = rig();
    mockChat(r.mock.db).holdJobs = true;
    const button = await until(() => q('[data-message-id="msg-2"] [data-ii-action="regenerate"]'));
    button.click();
    await until(() => calls(r, "generation.regenerateSlot").length === 1);
    expect(calls(r, "generation.regenerateSlot")[0]!.params).toMatchObject({ chatId: "chat-1", slotId: "illustration:msg-2@0:slot:0", entryId: "entry-4" });
    await until(() => q('.ii-am-chat-edge[data-ii-busy="true"] .ii-am-chat-edge__loading'));
    await until(() => q(".ii-am-chat-toast"));
    mockChat(r.mock.db).holdJobs = false;
  });

  test("clicking a baked image opens the zoom viewer", async () => {
    const r = rig();
    const image = await until(() => q('[data-message-id="msg-2"] [data-inlay-illustrator="true"] img'));
    image.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
    expect(r.opened).toEqual([{ chatId: "chat-1", slotId: "illustration:msg-2@0:slot:0", entryId: "entry-4", messageKey: "illustration:msg-2@0" } as never]);
    expect(r.zoom.isOpen()).toBe(true);
    await until(() => q("[data-ii-zoom-stage] img"));
    await until(() => q('[data-ii-zoom-history-entry="entry-4"][aria-pressed="true"]'));
    await until(() => doc.querySelectorAll("[data-ii-zoom-chat-image]").length >= 3);
    // ArrowRight steps to the next chat image.
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await until(() => calls(r, "zoom.getDetails").some((c) => (c.params as { slotId: string }).slotId === "illustration:msg-2@0:slot:1"));
    // Escape closes the viewer.
    (q(".ii-am-zoom") as HTMLElement).dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
    expect(r.zoom.isOpen()).toBe(false);
  });

  test("count panel toggles and saves chat image settings", async () => {
    const r = rig();
    await r.app.init();
    const toggle = await until(() => q(".ii-am-chat-count__toggle"));
    toggle.click();
    await until(() => q('.ii-am-chat-count[data-ii-expanded="true"]'));
    q('[aria-label="Increase generation count"]')!.click();
    await until(() => calls(r, "chatImageGeneration.set").length === 1);
    expect((calls(r, "chatImageGeneration.set")[0]!.params as { settings: { countPolicy: { max: number } } }).settings.countPolicy.max).toBe(2);
    await until(() => q(".ii-am-chat-count__toggle")?.textContent?.includes("2"));
  });

  test("count panel: settings and quantity groups; a failed save shows 'Save failed · Retry' beside the auto toggle (AM 0.9.91)", async () => {
    const r = rig();
    await r.app.init();
    (await until(() => q(".ii-am-chat-count__toggle"))).click();
    await until(() => q('.ii-am-chat-count[data-ii-expanded="true"]'));
    const panel = q(".ii-am-chat-count__panel-anchor > .ii-am-chat-count__panel")!;
    expect([...panel.children].map((c) => c.className)).toEqual(["ii-am-chat-count__settings", "ii-am-chat-count__quantity"]);
    expect(panel.querySelector(".ii-am-chat-count__settings .ii-am-chat-count__resolution")).not.toBeNull();
    expect(panel.querySelector(".ii-am-chat-count__quantity .ii-am-chat-count__mode + .ii-am-chat-count__values")).not.toBeNull();
    const realSet = r.mock.handlers["chatImageGeneration.set"]!;
    r.mock.handlers["chatImageGeneration.set"] = (_params, ctx) => ctx.fail("internal", "Disk full");
    q('[aria-label="Increase generation count"]')!.click();
    const retry = await until(() => q(".ii-am-chat-count__retry"));
    expect(retry.textContent).toBe("Save failed · Retry");
    expect(retry.getAttribute("aria-label")).toBe("Settings save failed: retry save");
    expect(retry.getAttribute("title")).toBe("Retry settings save");
    expect(retry.previousElementSibling?.className).toBe("ii-am-chat-count__quantity");
    expect(q(".ii-am-chat-count__settings .ii-am-chat-count__auto")?.textContent).toBe("Simultaneous");
    r.mock.handlers["chatImageGeneration.set"] = realSet;
    retry.click();
    await until(() => calls(r, "chatImageGeneration.set").length === 2 && !q(".ii-am-chat-count__retry"));
    expect((calls(r, "chatImageGeneration.set")[1]!.params as { settings: { countPolicy: { max: number } } }).settings.countPolicy.max).toBe(2);
    // 3-way generation mode menu switches to Auto, exposing Split in the count menu (AM 0.9.94).
    q(".ii-am-chat-count__auto")!.click();
    await until(() => q('.ii-am-chat-count__generation-menu [role="menuitemradio"]'));
    const items = [...doc.querySelectorAll('.ii-am-chat-count__generation-menu [role="menuitemradio"]')];
    expect(items.map((el) => el.textContent)).toEqual(["Simultaneous", "Auto", "Manual"]);
    (items[1] as HTMLElement).click();
    await until(() => q(".ii-am-chat-count__auto")?.textContent === "Auto");
  });

  test("floating count panel: the panel sits in a fixed anchor that opens away from the handle (AM 0.9.91)", async () => {
    const r = rig();
    r.mock.db.config.ui.floatingGenerationCountEnabled = true;
    r.mock.db.config.ui.floatingGenerationCountPosition = { x: 0.9, y: 0.2 };
    await r.app.init();
    const section = await until(() => q('.ii-am-chat-count[data-ii-floating="true"]'));
    expect(section.style.getPropertyValue("--ii-am-floating-panel-top")).toBe("calc(var(--ii-am-floating-top) + 52px)");
    expect(section.style.getPropertyValue("--ii-am-floating-panel-bottom")).toBe("auto");
    expect(q(".ii-am-chat-count__panel-anchor > .ii-am-chat-count__panel")).not.toBeNull();
  });

  test("toolbar resolution and AI coordinates: seeded from the CharX values, saved globally (AM 0.9.90)", async () => {
    const r = rig();
    const defaults = r.mock.db.config.characterPrompt.charxGenerationDefaults;
    defaults.fixedResolution = { enabled: true, sizeId: 2 };
    defaults.forceAiChoiceCoordinates = false;
    await r.app.init();
    (await until(() => q(".ii-am-chat-count__toggle"))).click();
    const resolution = await until(() => q('[data-am-action="toggle-resolution"][aria-label="Generation resolution: 1216 × 832"]'));
    const coordinates = await until(() => q('[data-am-action="toggle-coordinates"][aria-pressed="true"]'));
    coordinates.click();
    await until(() => q('[data-am-action="toggle-coordinates"][aria-pressed="false"]'));
    await until(() => calls(r, "config.update").length === 1);
    expect((calls(r, "config.update")[0]!.params as { patch: unknown }).patch).toEqual({ runtime: { analysisExecution: { resolution: { id: 2, width: 1216, height: 832 }, aiCoordinates: false } } });
    resolution.click();
    (await until(() => q('[data-am-action="select-resolution"][data-am-resolution="auto"]'))).click();
    await until(() => calls(r, "config.update").length === 2);
    expect((calls(r, "config.update")[1]!.params as { patch: unknown }).patch).toEqual({ runtime: { analysisExecution: { resolution: null, aiCoordinates: false } } });
    await until(() => q('[data-am-action="toggle-resolution"][aria-label="Generation resolution: Auto"]'));
    expect(r.mock.db.config.runtime.analysisExecution).toEqual({ resolution: null, aiCoordinates: false });
  });

  test("toolbar scene menu lists the Maid Atelier directing guidelines and selects through the Atelier", async () => {
    const r = rig();
    await r.app.init();
    (await until(() => q(".ii-am-chat-count__toggle"))).click();
    const sceneButton = await until(() => q(".ii-am-chat-count__scene-button"));
    expect(sceneButton.textContent).toBe("Illustration");
    sceneButton.click();
    const menu = await until(() => q(".ii-am-chat-count__scene-menu"));
    const items = [...menu.querySelectorAll('[role="menuitemradio"]')];
    expect(items.map((i) => i.textContent)).toEqual(["Auto · JEV (V6)", "Illustration", "POV", "Ensemble", "Comic"]);
    (items[2] as HTMLElement).click();
    await until(() => calls(r, "atelier.instructions.select").length === 1);
    expect(calls(r, "atelier.instructions.select")[0]!.params).toEqual({ kind: "scene", id: "system-pov" });
    await until(() => q(".ii-am-chat-count__scene-button")?.textContent === "POV");
    expect(calls(r, "config.update").length).toBe(0);
    sceneButton.click();
    (await until(() => q(".ii-am-chat-count__scene-menu button"))).click();
    await until(() => sceneButton.textContent === "Auto · JEV");
    expect(calls(r, "atelier.instructions.select").length).toBe(1);
    sceneButton.click();
    (await until(() => q(".ii-am-chat-count__scene-menu button:nth-child(3)"))).click();
    await until(() => sceneButton.textContent === "POV");
    expect(r.app.state.config?.jevConnection.autoDirection).toBeFalsy();
  });

  test("toolbar: the AI coordinates toggle is NovelAI-only; the resolution menu stays", async () => {
    const r = rig();
    r.mock.db.config.image.connectionId = "img-comfy";
    r.mock.db.config.image.provider = "comfyui";
    await r.app.init();
    (await until(() => q(".ii-am-chat-count__toggle"))).click();
    await until(() => q('[data-am-action="toggle-resolution"]'));
    expect(q('[data-am-action="toggle-coordinates"]')).toBeNull();
  });

  test("the runtime host follows the corner preference live (saved under the old floating-button key)", async () => {
    const saved = new Map([["inlay-illustrator:fab-corner", "top-left"]]);
    const corner = runtimeCornerPreference({ getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => void saved.set(key, value) });
    rig({ corner });
    const host = q(".ii-am-chat-runtime-host")!;
    expect(host.getAttribute("data-ii-corner")).toBe("top-left");
    corner.set("bottom-left");
    expect(host.getAttribute("data-ii-corner")).toBe("bottom-left");
    expect(saved.get("inlay-illustrator:fab-corner")).toBe("bottom-left");
  });

  test("count panel generate button runs the latest-message action and waits for the chat's jobs", async () => {
    let started = 0;
    const r = rig({ generateLatest: async () => void (started += 1) });
    await r.app.init();
    (await until(() => q(".ii-am-chat-count__toggle"))).click();
    const button = await until(() => q('.ii-am-chat-count__generate[aria-label="Generate images for the latest message"]') as HTMLButtonElement | null);
    button.click();
    expect(started).toBe(1);
    r.mock.emit("generation.progress", { jobId: "job-g", chatId: "chat-1", messageKey: "illustration:msg-4@0", attemptKind: "initial", status: "running", phase: "generating", progress: { label: "Image 1/2" }, requestedCount: 2, completedSlots: 0, failedSlots: 0, canRetry: false, canRestart: false });
    await until(() => (q(".ii-am-chat-count__generate") as HTMLButtonElement | null)?.disabled);
  });

  test("after a resync every shown message state is read again", async () => {
    const r = rig();
    await r.app.init();
    await until(() => q('[data-message-id="msg-2"] .ii-am-chat-footer'));
    const before = calls(r, "chatDom.getMessageStates").length;
    await r.app.resync();
    const call = await until(() => calls(r, "chatDom.getMessageStates").slice(before)[0]);
    expect((call.params as { messageIds: string[] }).messageIds).toEqual(expect.arrayContaining(["msg-2", "msg-4", "msg-5"]));
  });

  test("a slot regeneration that ended while disconnected stops spinning after a resync", async () => {
    const r = rig();
    await r.app.init();
    const chat = mockChat(r.mock.db);
    chat.holdJobs = true;
    const edge = '.ii-am-chat-edge[data-ii-slot-id="illustration:msg-2@0:slot:0"]';
    (await until(() => q(`${edge} [data-ii-action="regenerate"]`))).click();
    const job = await until(() => Object.values(chat.jobs).find((j) => r.app.state.generationJobs[j.snapshot.jobId]?.status === "running"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(q(edge)?.getAttribute("data-ii-busy")).toBe("true");
    // The job ends without its generation.finished reaching the page (lost while the socket was down).
    job.snapshot.status = "success";
    await r.app.resync();
    await until(() => q(`${edge}[data-ii-busy="false"] [data-ii-action="regenerate"]`));
    chat.holdJobs = false;
  });

  test("a failed message-state read is asked again (the footer does not stay hidden)", async () => {
    const r = rig({ fetchRetryMs: 20 } as Partial<ChatSideOptions>);
    const original = r.mock.handlers["chatDom.getMessageStates"]!;
    let failures = 1;
    r.mock.handlers["chatDom.getMessageStates"] = (params, ctx) => (failures-- > 0 ? ctx.fail("timeout", "No answer from the backend.") : original(params, ctx));
    await until(() => q('[data-message-id="msg-4"] .ii-am-chat-footer'));
    expect(calls(r, "chatDom.getMessageStates").length).toBeGreaterThanOrEqual(2);
  });

  test("an older message-state answer never replaces a newer one", async () => {
    const r = rig();
    await until(() => q('[data-message-id="msg-2"] .ii-am-chat-footer'));
    const original = r.mock.handlers["chatDom.getMessageStates"]!;
    let n = 0;
    let release!: () => void;
    r.mock.handlers["chatDom.getMessageStates"] = async (params, ctx) => {
      const result = await original(params, ctx);
      if (n++ > 0) return result;
      await new Promise<void>((resolve) => (release = resolve));
      return { messages: result.messages.map((m) => ({ ...m, revisions: [] })) };
    };
    const stale = r.chat.refresh();
    await r.chat.refresh();
    release();
    await stale;
    expect(r.chat.stateOf("msg-2")?.revisions.length).toBe(2);
  });

  test("a slot regeneration that finished before its answer does not keep spinning", async () => {
    const r = rig();
    await r.app.init();
    const edge = '.ii-am-chat-edge[data-ii-slot-id="illustration:msg-2@0:slot:0"]';
    let answered = false;
    r.mock.handlers["generation.regenerateSlot"] = async ({ slotId }, ctx) => {
      const snapshot = { jobId: "regen-fast", chatId: "chat-1", messageKey: "illustration:msg-2@0", slotId, attemptKind: "regenerate", status: "running", phase: "generating", progress: { label: "Image 1/1" }, requestedCount: 1, completedSlots: 0, failedSlots: 0, canRetry: false, canRestart: false } as const;
      ctx.emit("generation.progress", snapshot);
      ctx.emit("generation.finished", { jobId: "regen-fast", chatId: "chat-1", messageKey: "illustration:msg-2@0", result: "failed", error: { code: "unsupported", message: "The image provider changed." } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      answered = true;
      return { jobId: "regen-fast" };
    };
    (await until(() => q(`${edge} [data-ii-action="regenerate"]`))).click();
    await until(() => answered);
    // Poll rather than sleep a fixed time (slow under the full suite), then check the slot stays idle.
    await until(() => q(edge)?.getAttribute("data-ii-busy") === "false");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(q(edge)?.getAttribute("data-ii-busy")).toBe("false");
  });

  test("a toast Retry that fails keeps the failed toast (error details, Retry)", async () => {
    const r = rig();
    await until(() => q(".ii-am-chat-footer"));
    r.mock.emit("generation.progress", { jobId: "job-f", chatId: "chat-1", messageKey: "illustration:msg-4@0", attemptKind: "initial", status: "running", phase: "generating", progress: { label: "Image 1/2" }, requestedCount: 2, completedSlots: 0, failedSlots: 0, canRetry: true, canRestart: false });
    r.mock.emit("generation.finished", { jobId: "job-f", chatId: "chat-1", messageKey: "illustration:msg-4@0", result: "failed", error: { code: "provider-error", message: "HTTP 500", retryable: true } });
    const toast = '[data-ii-toast-key="generation:job-f"]';
    const retry = await until(() => q(`${toast} [data-ii-toast-action="retry"]`));
    r.mock.handlers["generation.retry"] = (_params, ctx) => ctx.fail("busy", "Another generation is running.");
    retry.click();
    await until(() => calls(r, "generation.retry").length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(q(toast)).not.toBeNull();
  });

  test("a failed toast can be closed from its row without retrying", async () => {
    const r = rig();
    await until(() => q(".ii-am-chat-footer"));
    r.mock.emit("generation.finished", { jobId: "job-x", chatId: "chat-1", messageKey: "illustration:msg-4@0", result: "failed", error: { code: "provider-error", message: "HTTP 500", retryable: true } });
    const toast = '[data-ii-toast-key="generation:job-x"]';
    const close = await until(() => q(`${toast} .ii-am-chat-toast__action[data-ii-toast-action="dismiss"]`));
    expect(q(`${toast} [data-ii-toast-action="retry"]`)).not.toBeNull();
    close.click();
    await until(() => !q(toast));
    expect(calls(r, "generation.dismiss").map((c) => c.params)).toEqual([{ jobId: "job-x" }]);
    expect(calls(r, "generation.retry").length).toBe(0);
  });

  test("Generate right after a host swipe starts the swipe on screen, not the one of the old footer state", async () => {
    const r = rig();
    const button = await until(() => q('[data-message-id="msg-4"] .ii-am-chat-footer__generate'));
    mockChat(r.mock.db).messages.find((m) => m.messageId === "msg-4")!.swipeIndex = 1;
    r.host.emitHostEvent("MESSAGE_SWIPED", { chatId: "chat-1", action: "navigated", swipeId: 1, previousSwipeId: 0, message: { id: "msg-4", swipe_id: 1 } });
    button.click();
    await until(() => calls(r, "generation.start").length === 1);
    expect(calls(r, "generation.start")[0]!.params).toMatchObject({ messageId: "msg-4", swipeIndex: 1 });
  });

  test("a resolution picked just before the count panel closes is saved, not dropped", async () => {
    const r = rig();
    const defaults = r.mock.db.config.characterPrompt.charxGenerationDefaults;
    defaults.fixedResolution = { enabled: true, sizeId: 2 };
    await r.app.init();
    (await until(() => q(".ii-am-chat-count__toggle"))).click();
    (await until(() => q('[data-am-action="toggle-resolution"][aria-label="Generation resolution: 1216 × 832"]'))).click();
    (await until(() => q('[data-am-action="select-resolution"][data-am-resolution="auto"]'))).click();
    // The overlay opens within the 300 ms debounce: the panel unmounts.
    r.chat.runtime.setFlags({ overlayOpen: true });
    await until(() => !q(".ii-am-chat-count__toggle"));
    await until(() => calls(r, "config.update").length === 1);
    expect((calls(r, "config.update")[0]!.params as { patch: { runtime: { analysisExecution: unknown } } }).patch.runtime.analysisExecution).toMatchObject({ resolution: null });
  });

  test("backend error events open the runtime error dialog", async () => {
    const r = rig();
    await until(() => q(".ii-am-chat-footer"));
    r.mock.emit("error", { error: { code: "provider-error", message: "HTTP 402", detailCode: "NOVELAI_API_KEY_REQUIRED" } });
    const dialog = await until(() => q(".ii-am-chat-error"));
    expect(dialog.querySelector(".ii-am-chat-error__title")?.textContent).toBe("NovelAI API key required");
    (dialog.querySelector(".ii-am-chat-error__close") as HTMLElement).click();
    await until(() => !q(".ii-am-chat-error"));
  });

  test("retry errors: error details, previous errors and copy error log (AM 0.9.89.5)", async () => {
    const r = rig();
    await until(() => q(".ii-am-chat-footer"));
    const retryErrors = [
      { attempt: 1, stage: "이미지 생성", occurredAt: 1, message: "HTTP 429" },
      { attempt: 2, stage: "이미지 생성", occurredAt: 2, message: "HTTP 500" }
    ];
    r.mock.emit("generation.progress", { jobId: "job-r", chatId: "chat-1", messageKey: "illustration:msg-4@0", attemptKind: "initial", status: "running", phase: "generating", progress: { label: "Image 1/2", retry: { attempt: 2, total: 5 } }, requestedCount: 2, completedSlots: 0, failedSlots: 0, canRetry: false, canRestart: false, retryErrors });
    const toast = '[data-ii-toast-key="generation:job-r"]';
    (await until(() => q(`${toast} .ii-am-chat-toast__error-toggle`))).click();
    const details = await until(() => q(`${toast} .ii-am-chat-toast__error-details`));
    expect(details.querySelector("p")?.textContent).toBe("Image 1\nImage generation · Request attempt 2 failed\nHTTP 500");
    const history = details.querySelector('[data-ii-toast-action="history"]') as HTMLElement;
    expect(history.textContent).toBe("Show previous errors (1)");
    history.click();
    await until(() => q(`${toast} .ii-am-chat-toast__previous-errors p`));
    expect(q(`${toast} .ii-am-chat-toast__previous-errors p`)!.textContent).toBe("Image 1\nImage generation · Request attempt 1 failed\nHTTP 429");

    const nav = win.navigator as unknown as { clipboard?: unknown };
    const saved = Object.getOwnPropertyDescriptor(nav, "clipboard");
    const copied: string[] = [];
    let fail = false;
    Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (text: string) => { if (fail) throw new Error("denied"); copied.push(text); } } });
    const execCommand = doc.execCommand;
    doc.execCommand = () => false;
    try {
      q(`${toast} [data-ii-toast-action="copy-error"]`)!.click();
      await until(() => q(`${toast} .ii-am-chat-toast__copy-status`)?.textContent === "Copied");
      expect(copied).toEqual(["Image 1\nImage generation · Request attempt 2 failed\nHTTP 500\n\nImage 1\nImage generation · Request attempt 1 failed\nHTTP 429"]);
      fail = true;
      q(`${toast} [data-ii-toast-action="copy-error"]`)!.click();
      await until(() => q(`${toast} .ii-am-chat-toast__copy-status`)?.textContent === "Copy failed · Select the error text manually.");
    } finally {
      doc.execCommand = execCommand;
      if (saved) Object.defineProperty(nav, "clipboard", saved);
      else delete nav.clipboard;
    }
    // A running toast closes its details instead of dismissing itself.
    q(`${toast} [data-ii-toast-action="details"]`)!.click();
    await until(() => !q(`${toast} .ii-am-chat-toast__error-details`));
    expect(q(toast)).not.toBeNull();
  });
});

describe("zoom viewer (DOM, dev mock)", () => {
  async function openZoom(r: Rig) {
    const chat = mockChat(r.mock.db);
    r.zoom.open({ chatId: chat.chatId, slotId: "illustration:msg-2@0:slot:0" });
    await until(() => q('[data-ii-zoom-history-entry="entry-4"][aria-pressed="true"]'));
  }

  test("history selection, seed fix and regenerate", async () => {
    const r = rig();
    await r.app.init();
    await openZoom(r);
    q('[data-ii-zoom-history-entry="entry-3"]')!.click();
    await until(() => q('[data-ii-zoom-history-entry="entry-3"][aria-pressed="true"]'));
    expect(calls(r, "history.selectEntry").at(-1)!.params).toMatchObject({ entryId: "entry-3" });
    const fix = doc.querySelector('[data-ii-zoom-generation-footer="sidebar"] input[type="checkbox"]') as HTMLInputElement;
    fix.checked = true;
    fix.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    await until(() => calls(r, "zoom.saveDraft").length === 1);
    expect((calls(r, "zoom.saveDraft")[0]!.params as { overrides: { seedFixed: boolean } }).overrides.seedFixed).toBe(true);
    await until(() => !q("[data-ii-zoom-regenerate]")?.hasAttribute("disabled"));
    q("[data-ii-zoom-regenerate]")!.click();
    await until(() => calls(r, "generation.regenerateSlot").length === 1);
    expect(calls(r, "generation.regenerateSlot")[0]!.params).toMatchObject({ slotId: "illustration:msg-2@0:slot:0", entryId: "entry-3", overrides: { seedFixed: true } });
  });

  test("prompt edit saves a draft; slot deletion asks first", async () => {
    const r = rig();
    await r.app.init();
    await openZoom(r);
    q("[data-ii-zoom-info-toggle]")!.click();
    (await until(() => q("[data-ii-zoom-edit-prompts]"))).click();
    const area = await until(() => doc.querySelector('[aria-label="Main prompt"]') as HTMLTextAreaElement | null);
    area.value = "1girl, rooftop";
    area.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    (await until(() => q("[data-ii-zoom-save-prompts]"))).click();
    await until(() => calls(r, "zoom.saveDraft").length === 1);
    const sections = (calls(r, "zoom.saveDraft")[0]!.params as { overrides: { sections: Array<{ id: string; value: string }> } }).overrides.sections;
    expect(sections.find((s) => s.id === "main")?.value).toBe("1girl, rooftop");
    await until(() => !q("[data-ii-zoom-save-prompts]"));
    (await until(() => { const b = q("[data-ii-zoom-delete-slot]"); return b && !b.hasAttribute("disabled") && b; })).click();
    (await until(() => q("[data-ii-zoom-slot-confirm]"))).click();
    await until(() => calls(r, "history.deleteSlot").length === 1);
    await until(() => calls(r, "zoom.getDetails").some((c) => (c.params as { slotId: string }).slotId === "illustration:msg-2@0:slot:1"));
  });

  test("zoom outfit and artist selects save the regeneration draft", async () => {
    const r = rig();
    await r.app.init();
    await openZoom(r);
    q("[data-ii-zoom-info-toggle]")!.click();
    const outfit = await until(() => q("[data-ii-zoom-outfit-select] button"));
    const actorKey = outfit.parentElement!.getAttribute("data-ii-zoom-outfit-select")!;
    expect(outfit.textContent).toContain("Default outfit");
    outfit.click();
    const option = await until(() => [...doc.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("Casual")) as HTMLElement | undefined);
    option.click();
    await until(() => calls(r, "zoom.saveDraft").length === 1);
    const overrides = (calls(r, "zoom.saveDraft")[0]!.params as { overrides: { outfitByActor: Record<string, string> } }).overrides;
    expect(overrides.outfitByActor[actorKey]).toBe("outfit_casual");
    expect(Object.keys(overrides.outfitByActor).length).toBeGreaterThan(1);
    const artist = await until(() => { const b = q("[data-ii-zoom-artist-select] button"); return b && !b.hasAttribute("disabled") && b; });
    artist.click();
    (await until(() => [...doc.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("Clean lineart")) as HTMLElement | undefined)).click();
    await until(() => calls(r, "zoom.saveDraft").length === 2);
    expect((calls(r, "zoom.saveDraft")[1]!.params as { overrides: { artistId: string } }).overrides).toEqual({ artistId: "preset-2" });
    await until(() => q("[data-ii-zoom-artist-select] button")?.textContent?.includes("Clean lineart"));
  });

  test("a slot removed elsewhere moves the viewer to another image (no polling of a dead slot)", async () => {
    const r = rig();
    await r.app.init();
    await openZoom(r);
    const chat = mockChat(r.mock.db);
    chat.messages = chat.messages.filter((m) => m.messageId !== "msg-2");
    r.mock.emit("chatData.changed", { chatId: chat.chatId, messageKeys: [] });
    await until(() => calls(r, "zoom.getDetails").some((c) => !(c.params as { slotId: string }).slotId.includes("msg-2")));
    const before = calls(r, "zoom.getDetails").filter((c) => (c.params as { slotId: string }).slotId.includes("msg-2")).length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls(r, "zoom.getDetails").filter((c) => (c.params as { slotId: string }).slotId.includes("msg-2")).length).toBe(before);
    expect(r.zoom.isOpen()).toBe(true);
  });

  test("selection history: shown instead of the analyzer outside developer mode, with scenes, interactions and the range filter", async () => {
    const r = rig();
    await r.app.init();
    await openZoom(r);
    expect(q("[data-ii-zoom-analyzer-toggle]")).toBeNull();
    (await until(() => q("[data-ii-zoom-selection-toggle]"))).click();
    const panel = await until(() => q("[data-selection-history]"));
    expect(panel.querySelector('[data-selection-scene="panel.group/library"]')?.textContent).toContain("Defined");
    expect(panel.querySelector('[data-selection-scene="free"]')?.textContent).toContain("Free");
    expect(panel.querySelector('[data-selection-interaction="handhold"] [data-selection-incomplete]')).not.toBeNull();
    const shown = () => [...panel.querySelectorAll("[data-selection-group]")].map((g) => g.getAttribute("data-selection-group"));
    expect(shown()).not.toContain("environment.weather");
    (panel.querySelector('[data-selection-range="all"]') as HTMLElement).click();
    await until(() => shown().includes("environment.weather"));
    q("[data-ii-zoom-back-to-info]")!.click();
    await until(() => q("[data-ii-zoom-info]"));
  });

  test("selection history: omitted and missing records; developer mode keeps the analyzer with a switch", async () => {
    const r = rig();
    r.mock.db.config.ui.developerModeEnabled = true;
    const original = r.mock.handlers["zoom.getDetails"]!;
    let status: "omitted" | "missing" = "omitted";
    r.mock.handlers["zoom.getDetails"] = async (params, ctx) => ({ ...(await original(params, ctx)), selectionSummary: { status, scenes: [], interactions: [], sections: [], inventoryRecorded: false } });
    await r.app.init();
    await openZoom(r);
    expect(q("[data-ii-zoom-selection-toggle]")).toBeNull();
    (await until(() => q("[data-ii-zoom-analyzer-toggle]"))).click();
    (await until(() => q("[data-ii-zoom-selection-switch]"))).click();
    await until(() => q('[data-selection-state="omitted"]'));
    status = "missing";
    q('[data-ii-zoom-history-entry="entry-3"]')!.click();
    await until(() => q('[data-selection-state="missing"]'));
  });

  test("AI edit: $ mention list and insertion", async () => {
    const r = rig();
    await r.app.init();
    await openZoom(r);
    q("[data-ii-zoom-info-toggle]")!.click();
    (await until(() => q("[data-ii-zoom-ai-toggle]"))).click();
    const area = await until(() => doc.querySelector("[data-ii-zoom-ai-instruction]") as HTMLTextAreaElement | null);
    area.focus();
    area.value = "make $ㅅ";
    area.setSelectionRange(area.value.length, area.value.length);
    area.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    const list = await until(() => q("[data-ii-zoom-mentions]"));
    expect([...list.querySelectorAll('[role="option"]')].map((o) => o.querySelector("span")?.textContent)).toContain("한서연");
    area.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
    await until(() => area.value === "make 한서연");
  });
});
