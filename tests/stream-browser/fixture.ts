// Installed-bundle test driver. Only Spindle's RPC and host events are simulated.
// Rendering, markdown, virtualization, gestures and extension DOM injection use Lumiverse.
import { capturePosition } from "../../src/frontend/chat/previews";
import { createFakeSpindleContext } from "../../src/frontend/dev/fake-context";
import { createFullMockBackend } from "../../src/frontend/dev/mock";
import { renderIllustrationBlock } from "../../src/shared/contract/chat-dom";

const chatId = "scroll-fixture";
const messageId = "message-119";
const messageKey = "illustration:" + messageId + "@0";
let includeSaved = true;
let unbound = false;
const mock = createFullMockBackend({ latencyMs: 0, timeScale: 0 });
const fake = createFakeSpindleContext(document, mock, { chatId });
const host = window as any;
const store = host.scrollFixtureStore;
const target = () => store.getState().messages.find((m: any) => m.id === messageId);
const body = () => document.querySelector('[data-virtual-index][data-message-id="message-119"]');
const list = () => document.querySelector("[data-chat-scroll]") as HTMLElement;
const paragraph = (i: number) => "Beat " + i + ". " + "The train rattles past the platform while they wait under the old clock. ".repeat(2) + "End of passage " + i + ".";
const image = (index: number, at = index) => ({
  slotId: "slot-" + index, slotIndex: at, before: paragraph(at), after: paragraph(at + 1),
  width: index % 2 ? 1056 : 768, height: index % 2 ? 640 : 1024, imageId: "ready-" + index,
});
const block = (p: ReturnType<typeof image>) => renderIllustrationBlock({
  ...p, chatId, messageId, messageKey, swipeId: 0, revisionId: "rev", assetName: "scene",
  ...(slowImages ? { url: "/api/v1/image-gen/results/" + p.imageId + "?saved=1" } : {}),
  entryId: "entry-" + p.imageId, entryIndex: 1, entryCount: 1, imageIndex: p.slotIndex, widthPercent: 70, canRegenerate: true,
});
let ready: ReturnType<typeof image>[] = [];
let saved = false;
let busy = true;
let final = false;
let swipe = 0;
let hidden = true;
let count = 44;
let slowImages = false;
const native = '<div class="asset-container asset-scene" style="background-image:url(/api/v1/images/card.webp);height:390px"><img class="asset-character" src="/api/v1/images/standing.webp"></div>';
// A delayed Risu display rule can wrap the entire scene in line breaks,
// nest the character, and put several layers of effects over a background.
const scene = '</br>\n<div class="asset-container asset-scene" style="background-image:url(/api/v1/images/card.webp);height:390px" tabindex="0">' +
  '<div class="char-wrap"><img class="asset-character" src="/api/v1/images/standing.webp" alt=""></div>' +
  '<div class="asset-fx weather-Fog"><b class="tone"></b><div class="fog"><i></i></div></div></div>\n</br>';
const tile = '<div class="image-container" style="background:url(/api/v1/images/card.webp);height:390px"></div>';
const tagged = '<img src="/api/v1/images/inline.webp"/>';
const island = '<div><style>.asset-container { height:390px; }</style>' + native + '</div>';
function prose(kind = "", baked = false) {
  const parts = [];
  for (let i = 0; i < count; i++) {
    const text = paragraph(i);
    parts.push(kind === "rewrite" && i < 5 ? "### Scene " + i + " - " + text.replace(/End of passage .+$/, "The scene shifts.") : text);
    if (baked) for (const p of ready.filter(p => p.slotIndex === i)) parts.push(block(p));
    if (i === 1 || i === count - 4) {
      if (kind === "card") parts.push(native);
      if (kind === "tile") parts.push(tile);
      if (kind === "raw") parts.push(tagged);
      if (kind === "island") parts.push(island);
    }
    if (kind === "late" && i % 8 === 1) parts.push(scene);
    if (kind === "dense" && i % 5 === 1) parts.push(island);
    if (kind === "rich" && i === 2) parts.push('<div style="padding:6px"><strong>Chapter 4</strong></div>');
  }
  if (kind === "late") parts.push("★■", "<!--[SEED|12345]-->");
  return parts.join("\n\n");
}
function ui() {
  const slots = saved ? ready.map(p => ({
    placement: includeSaved ? { before: p.before, after: p.after } : undefined,
    slotId: p.slotId, slotIndex: p.slotIndex, entries: [{ ...p, entryId: "entry-" + p.imageId, kind: "generated",
      assetName: "scene", url: "/api/v1/image-gen/results/" + p.imageId, createdAt: 1 }],
    selectedEntryId: "entry-" + p.imageId, canRegenerate: true, regenerating: false,
  })) : [];
  return { chatId, messageId, messageKey: "illustration:" + messageId + "@" + swipe, swipeIndex: swipe,
    eligible: true, attempt: "start", planStatus: saved ? "complete" : "idle", busy, revisions: [], slots,
    activeRevisionId: saved ? "rev" : "", allSlotsDeleted: false, suppressNativeAssets: hidden };
}
mock.handlers["chatDom.getMessageStates"] = ({ messageIds, chatId: requested }) => ({
  messages: requested === chatId && messageIds?.includes(messageId) ? [ui() as any] : []
});
function job(id: string, previews = ready) {
  mock.emit("generation.progress", { jobId: id, chatId, messageKey: unbound ? "stream:test" : messageKey, attemptKind: "automatic", status: "running",
    phase: previews.length ? "streaming-preview" : "waiting-chat", progress: { label: "Drawing" }, requestedCount: 4,
    completedSlots: previews.length, failedSlots: 0, canRetry: false, canRestart: false,
    suppressNativeAssets: hidden, previews } as any);
}
const finish = (jobId: string, result = "completed") => mock.emit("generation.finished", { jobId, chatId, messageKey, result } as any);
const notify = (name: string) => fake.emitHostEvent(name, { chatId, messageId, generationId: "test", message: target() });
function update(content: string, ending = false) {
  const m = { ...target(), content, swipes: [content], swipe_id: swipe };
  if (ending) store.getState().endStreaming(m);
  else store.getState().updateMessage(messageId, m);
  notify(ending ? "GENERATION_ENDED" : "MESSAGE_EDITED");
}
function start(size = 44, hide = true) {
  hidden = hide;
  count = size;
  store.getState().beginStreaming(messageId, "swipe");
  store.setState({ streamingContent: prose() });
  notify("GENERATION_STARTED");
  job("stream:test");
}
function add(index: number, at: number, partial = false) {
  const p = image(index, at);
  ready = ready.filter(o => o.slotId !== p.slotId).concat(p);
  job(final ? "bake" : "stream:test", partial ? [p] : ready);
}
function stream(kind: string, size = count) {
  count = size;
  store.setState({ streamingContent: prose(kind) });
}
function end(kind = "", startJob = true) {
  final = true;
  update(prose(kind), true);
  finish("stream:test");
  if (startJob) job("bake", []);
}
function complete(kind = "", publish = true) {
  saved = true;
  busy = false;
  if (publish) update(prose(kind, true));
  finish("bake");
}
function changeSwipe() {
  swipe = 1;
  saved = false;
  store.getState().updateMessage(messageId, { ...target(), swipe_id: 1, content: "A different swipe.", swipes: [target().content, "A different swipe."] });
  notify("MESSAGE_SWIPED");
}
const anchor = (n: number) => [...(body()?.querySelectorAll("p") ?? [])].find(p => p.textContent?.startsWith("Beat " + n + "."));
function place(n: number) {
  const a = anchor(n);
  if (!a) throw new Error("Missing reader anchor " + n);
  list().scrollTop += a.getBoundingClientRect().top - list().getBoundingClientRect().top - 80;
}
function snap(n = 21) {
  const sc = list(), row = body(), rect = sc.getBoundingClientRect();
  const images = Array.from(row?.querySelectorAll<HTMLImageElement>('img[src*="/api/v1/image-gen/"]') || []);
  const roots: (Element | ShadowRoot)[] = row ? [row] : [];
  for (const el of row?.querySelectorAll("*") ?? []) if (el.shadowRoot) roots.push(el.shadowRoot);
  const native = roots.flatMap(root => Array.from(root.querySelectorAll('.image-container,.asset-container,img[src*="/api/v1/images/"]')))
    .filter(e => e.getBoundingClientRect().height > 0);
  const seen = images.filter(img => img.naturalWidth && img.getBoundingClientRect().height > 0 &&
    getComputedStyle(img).visibility === "visible" && getComputedStyle(img).opacity !== "0" &&
    (!row?.querySelector("[data-display-pending]") || img.closest("[data-ii-display-hold]")));
  const reading = [...sc.querySelectorAll("p,[data-ii-preview],[data-inlay-illustrator],[data-ii-held-slot]")].find(el => {
    const box = el.getBoundingClientRect();
    return box.bottom > rect.top && box.height && box.top < rect.bottom && !!(el.textContent?.trim() || !el.matches("p"));
  });
  return {
    first: reading && (reading.getAttribute("data-ii-preview") || reading.getAttribute("data-inlay-illustrator-slot-id") ||
      reading.getAttribute("data-ii-held-slot") || reading.textContent?.match(/^Beat \d+/)?.[0] || "older"),
    firstY: reading && Math.round(reading.getBoundingClientRect().top - rect.top),
    y: anchor(n) ? Math.round(anchor(n)!.getBoundingClientRect().top - rect.top) : null,
    top: sc.scrollTop, gap: sc.scrollHeight - sc.clientHeight - sc.scrollTop,
    row: row?.clientHeight, mounted: !!row, streaming: !!row?.querySelector("[data-message-streaming]"),
    pending: !!row?.querySelector("[data-display-pending]"), held: !!row?.querySelector("[data-ii-display-hold]"), native: native.length, roots: roots.length,
    images: seen.map(i => i.src.split("/").pop()?.split("?")[0]).sort().join(","), total: images.length,
    previews: row?.querySelectorAll("[data-ii-preview]").length ?? 0,
    baked: row?.querySelectorAll("[data-inlay-illustrator]").length ?? 0,
  };
}
let trace: any[] = [], key = 0;
function record(n = 21) {
  const id = ++key;
  trace = [];
  const frame = () => { if (key === id) { trace.push({ t: Math.round(performance.now()), ...snap(n) }); requestAnimationFrame(frame); } };
  frame();
}
function stop() { key++; return trace; }
// Optional measurement of the source helper, separate from the bundle tests.
function measureReader() {
  let reads = 0;
  const original = Element.prototype.getBoundingClientRect;
  const times: number[] = [];
  try {
    Element.prototype.getBoundingClientRect = function () { reads++; return original.call(this); };
    for (let i = 0; i < 60; i++) {
      const start = performance.now();
      capturePosition(list(), true, true);
      times.push(performance.now() - start);
    }
  } finally { Element.prototype.getBoundingClientRect = original; }
  times.sort((a,b) => a-b);
  return { median: times[30], p95: times[56], reads: reads / times.length };
}
// Optional trace from a disposable WorkerHost. Its immutable message IDs must
// be mapped to the test row; slot IDs, order and payloads otherwise stay intact.
function replay(trace: any) {
  const data = JSON.parse(JSON.stringify(trace).replaceAll(trace.messageId, messageId).replaceAll(trace.chatId, chatId));
  const stages = data.text.split("[[/AM-SLOT]]").slice(0, -1).map((s: string) => s.split("[[AM-SLOT]]")[0].replace(/<img="fixture_face_\d+">/g, native));
  const events = [...data.events];
  let sent = 0;
  const deliver = () => {
    const { event, payload } = events.shift();
    if (payload.previews?.length) ready = payload.previews;
    mock.emit(event, payload);
    return payload;
  };
  function next() {
    store.setState({ streamingContent: stages.slice(0, sent + 1).join("\n\n") });
    ++sent;
    while (events.length && deliver()?.completedSlots !== sent) {}
  }
  function finishText() {
    final = true;
    update(stages.join("\n\n"), true);
    while (events.length && events[0].payload.status !== "success") deliver();
  }
  function commit() {
    saved = true;
    busy = false;
    update(data.final);
    while (events.length) deliver();
  }
  return { next, finishText, commit, late: () => update(data.late),
    redraw: () => update(stages.join("\n\n") + "\n\n" + island),
    expected: () => ready.map(p => p.imageId).sort().join(",") };
}
async function setupTest() {
  const { createDOMHelper } = await import(location.origin + "/src/lib/spindle/dom-helper.ts");
  fake.ctx.dom = createDOMHelper("inlay_illustrator", "inlay_illustrator");
  const { setup } = await import(location.origin + "/inlay.mjs");
  const cleanup = setup(fake.ctx);
  (document.querySelector("[data-fake-drawer]") as HTMLElement).hidden = true;
  host.rig = { mock, fake, replay, start, measureReader,
    delayedId: () => { unbound = true; ready = []; },
    switchChat: (away: boolean) => {
      const id = away ? "other-chat" : chatId;
      (fake.ctx as any).getActiveChat = () => ({ chatId: id });
      fake.emitHostEvent("CHAT_SWITCHED", { chatId: id });
    },
    nextSwipe: () => {
      changeSwipe();
      store.getState().beginStreaming(messageId, "swipe");
      store.setState({ streamingContent: prose("card") });
      fake.emitHostEvent("GENERATION_STARTED", {chatId, generationId: "other", messageId});
    },
    closeReply: () => { final = true; update(prose("late"), true); },
    bindId: () => {
      unbound = false;
      ready = ready.map(p => ({ ...p, slotId: messageKey + ":slot:" + p.slotIndex }));
      job("stream:test"); finish("stream:test"); job("bake", []);
    },
    acknowledge: (published: boolean) => { includeSaved = published; notify("MESSAGE_EDITED"); }, slow: () => { slowImages = true; }, add, stream, end, complete, finish, job, update, prose, changeSwipe, body,
    place, list, snap, record, stop, cleanup, ready: () => ready, anchor, notify };
}
void setupTest().catch(e => { host.testFailure = String(e); console.error(e); });
