"""Exercise an Inlay bundle in the sibling Lumiverse checkout's real virtualized MessageList."""

import argparse
import json
import shutil
import subprocess
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import Error as BrowserError
from playwright.sync_api import sync_playwright
from validation import STANDARD, assess

repo = Path(__file__).resolve().parents[2]
cache = repo / ".cache/stream-stability"
cache.mkdir(parents=True, exist_ok=True)
parser = argparse.ArgumentParser()
parser.add_argument("scenarios", nargs="*")
parser.add_argument("--frontend", type=Path, default=repo.parent / "frontend")
parser.add_argument("--bundle", type=Path, default=repo / "dist/frontend.js")
parser.add_argument("--url", default="")
parser.add_argument("--label", default="candidate")
parser.add_argument(
    "--chrome",
    default=shutil.which("google-chrome") or "C:/Program Files/Google/Chrome/Application/chrome.exe",
)
parser.add_argument("--verbose", action="store_true")
parser.add_argument("--trace", action="store_true")
parser.add_argument(
    "--observe", action="store_true", help="Report baseline failures without returning nonzero"
)
parser.add_argument("--repeat", type=int, default=1)
parser.add_argument("--cards", default="minimal")
parser.add_argument("--width", type=int, default=1080)
parser.add_argument("--height", type=int, default=780)
parser.add_argument("--cpu", type=float, default=1, help="Chromium CPU slowdown multiplier")
parser.add_argument("--dpr", type=float, default=1, help="Device scale factor")
args = parser.parse_args()
if args.url and (
    urlparse(args.url).hostname not in ("localhost", "127.0.0.1", "::1")
    or urlparse(args.url).scheme != "http"
):
    parser.error("The fixture URL must be a local HTTP server")
if args.cpu < 1 or args.dpr <= 0 or args.width < 300 or args.height < 400:
    parser.error("Use a CPU multiplier >= 1 and a viewport of at least 300 by 400")
if not args.label.replace("-", "").replace("_", "").isalnum():
    parser.error("Use a file-safe --label")
if args.repeat < 1:
    parser.error("--repeat must be at least 1")


@contextmanager
def server():
    if args.url:
        yield args.url
        return
    script = """import {startMessageListServer} from './tests/message-list-server.mjs';
    const s = await startMessageListServer(); console.log('READY '+s.resolvedUrls.local[0]);
    process.stdin.resume(); process.stdin.on('end', async()=>{await s.close(); process.exit(0);});"""
    proc = subprocess.Popen(
        ["node", "--input-type=module", "-e", script],
        cwd=args.frontend,
        stdout=subprocess.PIPE,
        stderr=(cache / "vite.log").open("w"),
        stdin=subprocess.PIPE,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    try:
        for line in proc.stdout:
            if line.startswith("READY "):
                yield line[6:].strip()
                return
        raise RuntimeError("Vite fixture did not start, see " + str(cache / "vite.log"))
    finally:
        proc.stdin.close()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait()


def picture(route):
    ident = route.request.url.split("/")[-1]
    wide = ident.startswith("ready-") and int(ident.split("-")[1].split("?")[0]) % 2
    wh = 'width="1056" height="640"' if wide else 'width="768" height="1024"'
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" '
        + wh
        + '><rect width="100%" height="100%" fill="#266158"/></svg>'
    )
    route.fulfill(content_type="image/svg+xml", body=svg, headers={"Cache-Control": "max-age=3600"})


def compact(rows):
    out = []
    for r in rows:
        key = [r.get(k) for k in ("y", "top", "gap", "images", "previews", "baked", "native", "pending")]
        if not out or key != out[-1][1:]:
            out.append([r["t"] - rows[0]["t"]] + key)
    return out


def run(browser, url, scenario, run_id):
    ctx = browser.new_context(
        viewport={"width": args.width, "height": args.height},
        has_touch=scenario == "touch",
        device_scale_factor=args.dpr,
    )
    page = ctx.new_page()
    page.set_default_timeout(15000)
    if args.cpu > 1:
        ctx.new_cdp_session(page).send("Emulation.setCPUThrottlingRate", {"rate": args.cpu})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)[:280]))
    if args.verbose:
        page.on("console", lambda m: print(m.type, m.text[:180]) if m.type in ("error", "warning") else None)
    page.route("**/inlay.mjs", lambda route: route.fulfill(path=args.bundle, content_type="text/javascript"))
    page.route("**/api/v1/image*/**", picture)
    ev = page.evaluate
    wait = page.wait_for_timeout
    traces = {}
    dest = cache / (args.label + "-" + scenario + "-" + str(run_id))

    def note(name, n=21):
        v = ev(f"rig.snap({n})")
        traces[name] = v
        if args.verbose:
            print(name, v)
        return v

    def stop(name):
        t = ev("rig.stop()")
        traces[name] = t
        if args.verbose:
            print(name, compact(t)[:18])
        return t

    try:
        page.goto(url + "?mode=plain&cards=" + args.cards + "&delay=80")
        page.wait_for_selector('[data-virtual-index][data-message-id="message-119"]')
        page.add_script_tag(path=str(cache / "fixture.js"))
        page.wait_for_function("!!window.rig || !!window.testFailure")
        if ev("window.testFailure"):
            raise RuntimeError(ev("window.testFailure"))
        wait(320)
        if scenario == "delayedId":
            ev("rig.delayedId()")
        ev("rig.start(44," + ("false" if scenario == "show" else "true") + ")")
        page.wait_for_function("!!rig.anchor(21)")
        wait(460)
        if args.trace:
            ev("""() => {
              const node=rig.list(), prop=Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop')
              window.__writes=[]
              const mark=(kind,x)=>window.__writes.push({t: Math.round(performance.now()),kind,top:prop.get.call(node),max:node.scrollHeight-node.clientHeight,value:x,
                stack:/^(top|scrollTo|scrollBy)$/.test(kind) ? (new Error()).stack.split('\\n').slice(2,7).map(s=>s.replace(/http.*?\\//,'/').slice(-148)) : []})
              Object.defineProperty(node,'scrollTop',{get:()=>prop.get.call(node),set(v){mark('top',v);prop.set.call(node,v)},configurable:true})
              for (const name of ['scrollBy','scrollTo']) {
                const old=node[name].bind(node);node[name]=(...args)=>{mark(name,args[0]?.top??args[1]);return old(...args)}
              }
              for(const name of ['scroll','wheel','scrollend'])node.addEventListener(name,e=>mark(name,e.deltaY),{passive:true})
            }""")
        note("start")
        if scenario == "inspect":
            print(ev("rig.body().outerHTML.slice(0,820)"))
            ev("rig.add(1,3)")
            wait(500)
            print(ev('rig.body().querySelector("[data-ii-preview]")?.outerHTML.slice(0,480)'))
            note("preview")
            ev("rig.stream('card')")
            wait(420)
            note("card")
            print(ev('rig.body().querySelector(".asset-container")?.outerHTML.slice(0,420)'))
            page.screenshot(path=str(dest) + ".png")
        elif scenario == "handoff":
            ev("rig.place(21)")
            wait(450)
            ev("rig.record();rig.add(1,2);rig.add(2,29)")
            wait(500)
            stop("arrivals")
            note("before")
            ev("rig.record();rig.stream('card')")
            wait(390)
            ev("rig.stream('island')")
            wait(390)
            ev("rig.stream('rewrite')")
            wait(330)
            stop("rewrites")
            ev("rig.record();rig.end('card');rig.job('bake',rig.ready());rig.complete('card',false)")
            wait(3250)
            note("late")
            ev("rig.update(rig.prose('card', true))")
            wait(900)
            stop("final")
            note("baked")
            page.screenshot(path=str(dest) + ".png")
        elif scenario in ("illustration", "comic"):
            trace = json.loads((cache / (scenario + "-worker.json")).read_text(encoding="utf-8"))
            ev("trace=>{window.replay=rig.replay(trace);rig.finish('stream:test','cancelled')}", trace)
            wait(157)
            for i in range(1, 7):
                ev("replay.next()")
                wait(280)
                note("image" + str(i))
            traces["expected"] = ev("replay.expected()")
            ev("rig.list().scrollTop-=1580")
            wait(355)
            ev("rig.record();replay.finishText()")
            wait(496)
            note("handed")
            ev("replay.commit()")
            wait(680)
            note("baked")
            ev("replay.redraw()")
            wait(508)
            note("rewritten")
            ev("replay.late()")
            wait(684)
            note("late")
            stop("worker")
            page.screenshot(path=str(dest) + ".png")
        elif scenario in ("edge", "edgeTight"):
            page.mouse.move(args.width * 0.58, args.height * 0.54)
            page.mouse.wheel(0, -16 if scenario == "edgeTight" else -116)
            page.wait_for_function("rig.snap().gap>10")
            note("edge", 40)
            ev("rig.record(40);rig.add(1,2)")
            wait(278)
            note("first", 40)
            page.mouse.wheel(0, -60)
            wait(40)
            ev("rig.add(2,12)")
            wait(48)
            ev('rig.stream("card")')
            wait(365)
            note("second", 40)
            ev('rig.end("card");rig.job("bake",rig.ready())')
            wait(486)
            note("end", 40)
            stop("edgeFrames")
        elif scenario == "burst":
            ev("rig.place(21)")
            wait(432)
            page.mouse.move(args.width * 0.62, args.height * 0.49)
            ev("rig.record()")
            for i in range(10):
                page.mouse.wheel(0, -36 if i < 5 else 31)
                ev(f"rig.stream('{['rich', 'card', 'island', 'tile', ''][i % 5]}',{46 + 2 * i})")
                if i in (0, 1, 2, 4, 6, 9):
                    ev(f"rig.add({i + 1},{[2, 29, 7, 30, 4, 38, 9, 15, 12, 44][i]})")
                wait(40)
            wait(775)
            note("end")
            stop("burst")
        elif scenario == "feed":
            ev("rig.place(21)")
            wait(455)
            ev("rig.record()")
            ev("""async()=>{for(let i=0;i<45;i++) {
              if(i%8===1)rig.add(i+1, [2,25,9,28,5,40][Math.floor(i/8)], true);
              rig.stream(["card","rich","island","","tile","raw","rewrite"][i%7],44+i);
              await new Promise(r=>setTimeout(r,47));
            }}""")
            wait(472)
            note("six")
            ev('rig.end("card");rig.job("bake",rig.ready());rig.complete("card")')
            wait(781)
            stop("feed")
            note("end")
        elif scenario == "cancel":
            ev('rig.add(1,2);rig.stream("card")')
            wait(428)
            note("hidden")
            ev('rig.finish("stream:test","cancelled")')
            wait(365)
            note("cancel")
            ev('rig.add(2,4);rig.stream("island")')
            wait(477)
            note("late")
        elif scenario == "sameSwipe":
            ev('rig.add(1,2);rig.add(2,7);rig.stream("card")')
            wait(427)
            ev("rig.place(21)")
            wait(315)
            ev("""() => {rig.record();rig.end('card',false);
                rig.fake.emitHostEvent('MESSAGE_SWIPED',{chatId:'scroll-fixture', action:'updated', swipeId:0, message:{id:'message-119', swipe_id:0}})}""")
            wait(388)
            note("waiting")
            ev('rig.job("bake",[]);rig.add(3,22,true)')
            wait(465)
            note("partial")
            ev('rig.complete("card")')
            wait(462)
            stop("sameSwipe")
            note("end")
        elif scenario == "failure":
            ev('rig.add(1,2);rig.stream("card")')
            wait(471)
            ev("rig.end('card',false);rig.finish('bake','failed')")
            wait(671)
            note("failed")
        elif scenario == "retry":
            attempts = []

            def transient(route):
                attempts.append(1)
                if len(attempts) < 3:
                    route.fulfill(status=404, body="not ready")
                else:
                    picture(route)

            page.route("**/api/v1/image-gen/results/ready-1", transient)
            ev("rig.place(21)")
            wait(420)
            ev("rig.record();rig.add(1,2)")
            wait(800)
            ev("rig.stream('card')")
            wait(1106)
            stop("retry")
            note("end")
            traces["attempts"] = len(attempts)
        elif scenario == "slow":
            ev("rig.place(21)")
            wait(420)
            ev("rig.add(1,2);rig.add(2,21)")
            wait(523)
            ev("rig.end();rig.job('bake',rig.ready())")
            wait(513)
            requests = []
            page.route("**/api/v1/image-gen/results/*saved=1", lambda r: requests.append(r))
            ev("rig.record();rig.slow();rig.complete('card')")
            wait(620)
            note("waiting")
            for r in requests[:]:
                picture(r)
            wait(530)
            stop("slow")
            note("end")
            traces["delays"] = len(requests)
        elif scenario == "longGesture":
            page.mouse.move(args.width * 0.51, args.height * 0.56)
            # Keep all insertions above the reader even on wide single-line layouts.
            ev('rig.stream("",90)')
            page.wait_for_function("rig.anchor(86) && rig.snap(86).gap <= 2")
            wait(280)
            note("gesture", 86)
            ev("rig.record(86)")
            for i in range(9):
                page.mouse.wheel(0, -131)
                wait(39)
                if i in (1, 3, 4, 8):
                    ev(f"rig.add({i},{[1, 2, 3, 6, 11, 32, 31, 13, 3][i]});rig.stream('card')")
                wait(58)
            wait(524)
            stop("longGesture")
            note("end", 86)
        elif scenario == "scriptFirst":
            ev("rig.stream('rewrite')")
            wait(344)
            ev("rig.place(21)")
            wait(420)
            ev("rig.record();rig.add(1,1);rig.add(2,3)")
            wait(354)
            note("first")
            ev("rig.stream('card')")
            wait(460)
            stop("scriptFirst")
            note("end")
        elif scenario == "keys":
            ev("rig.place(21);rig.list().tabIndex=0;rig.list().focus({preventScroll:true})")
            wait(473)
            ev("rig.record()")
            page.keyboard.press("PageUp")
            wait(57)
            ev("rig.add(1,32);rig.stream('card')")
            wait(586)
            note("up")
            page.keyboard.press("PageDown")
            wait(55)
            ev("rig.add(2,33);rig.stream('rich')")
            wait(623)
            note("down")
            stop("keys")
            page.keyboard.press("End")
            wait(697)
            note("end")
        elif scenario == "touch":
            ev("rig.place(21)")
            wait(440)
            ev("rig.record()")
            cdp = ctx.new_cdp_session(page)

            def touch(kind, y):
                points = (
                    []
                    if kind == "touchEnd"
                    else [{"x": args.width * 0.6, "y": y, "id": 7, "radiusX": 2, "radiusY": 2}]
                )
                cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})

            y = args.height * 0.4
            touch("touchStart", y)
            for i in range(9):
                y += 27
                touch("touchMove", y)
                if i == 2:
                    ev("rig.add(1,2);rig.stream('card')")
                if i == 5:
                    ev("rig.add(2,32);rig.stream('island')")
                wait(36)
            wait(135)
            touch("touchEnd", y)
            wait(617)
            stop("touch")
            note("end")
        elif scenario == "resize":
            ev("rig.add(1,1);rig.add(2,35)")
            wait(490)
            ev("rig.place(21)")
            wait(430)
            ev("rig.record()")
            page.set_viewport_size({"width": int(args.width * 0.75), "height": args.height - 75})
            wait(536)
            note("size1")
            ev('rig.add(3,8);rig.stream("card")')
            wait(471)
            note("size1after")
            page.set_viewport_size({"width": args.width, "height": args.height})
            wait(643)
            note("size2")
            ev("rig.end('card');rig.job('bake',rig.ready());rig.complete('card')")
            wait(672)
            stop("resize")
            note("end")
        elif scenario == "pendingMove":
            ev("rig.add(1,2);rig.add(2,20)")
            wait(445)
            ev("rig.place(21)")
            wait(515)
            ev("rig.end();rig.job('bake',rig.ready())")
            wait(501)
            ev("rig.record();setScrollFixtureDisplayHeld(true);rig.complete('card')")
            wait(439)
            page.mouse.move(args.width * 0.52, args.height * 0.47)
            page.mouse.wheel(0, -226)
            wait(330)
            note("held")
            ev("setScrollFixtureDisplayHeld(false)")
            wait(480)
            stop("pendingMove")
            note("end")
        elif scenario in ("afterBake", "manualRemove", "lateCard", "postGesture", "decoded"):
            ev('rig.stream("",73);rig.add(1,3);rig.add(2,11);rig.add(3,46);rig.add(4,59)')
            wait(620)
            ev("rig.place(31)")
            wait(489)
            ev("rig.end();rig.job('bake',rig.ready());rig.complete()")
            page.wait_for_function(
                'rig.snap().baked === 4 && rig.snap().images.split(",").length===4 && !rig.snap().pending'
            )
            wait(400)
            if scenario == "decoded":
                ev(
                    """() => { for(const img of rig.body().querySelectorAll('[data-inlay-illustrator] img:not([data-ii-preview] img)'))img.loading="eager" }"""
                )
                wait(485)
            traces["blocks"] = (
                ev("""Array.from(rig.body().querySelectorAll('[data-inlay-illustrator]')).map(b=>Array.from(b.querySelectorAll("img")).map(i=>({
              src:i.getAttribute('src')?.slice(0,46),preview:!!i.closest('[data-ii-preview]'),loaded:i.naturalWidth
            })))""")
            )
            if args.verbose:
                traces["frameHTML"] = ev(
                    """rig.body().querySelector('[data-inlay-illustrator]').outerHTML.slice(0,6300)"""
                )
            note("saved", 31)
            ev("rig.record(31)")
            if scenario == "manualRemove":
                ev("rig.acknowledge(false);rig.update(rig.prose())")
                wait(630)
            elif scenario == "afterBake":
                ev("rig.body().querySelectorAll('[data-inlay-illustrator]').forEach(e=>e.remove())")
                wait(445)
                note("repaint", 31)
                ev('rig.update(rig.prose("late",true))')
                wait(636)
            else:
                if scenario == "postGesture":
                    ev("setScrollFixtureDisplayHeld(true)")
                ev("rig.update(rig.prose('late'))")
                wait(379)
                if scenario == "postGesture":
                    page.mouse.move(args.width * 0.52, args.height * 0.47)
                    page.mouse.wheel(0, -208)
                    wait(344)
                    ev("setScrollFixtureDisplayHeld(false)")
                    wait(408)
                note("late", 31)
                for kind in ["dense", "card", "late"]:
                    ev(f"rig.update(rig.prose('{kind}',true))")
                    wait(469)
            stop("after")
            note("end", 31)
            if scenario == "decoded":
                ev(
                    """rig.body().querySelector('[data-inlay-illustrator]').scrollIntoView({block:'center'})"""
                )
                wait(379)
                traces["hit"] = ev("""()=>{
                    const pic=rig.body()?.querySelector('[data-inlay-illustrator] img:not([data-ii-preview] img)');
                    if(!pic)return 'missing';
                    const b=pic.getBoundingClientRect();
                    const target=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
                    if(target!==pic)return 'blocked '+target?.tagName;
                    return !pic.dispatchEvent(new MouseEvent('click',{bubbles:true,composed:true,cancelable:true,button:0})) ? 'handled' : 'ignored';
                }""")
        elif scenario in ("veryLong", "measure"):
            ev("rig.stream('card',225)")
            page.wait_for_function("!!rig.anchor(219)")
            wait(391)
            ev("rig.place(194)")
            wait(502)
            note("reader", 194)
            if scenario == "measure":
                traces["cost"] = ev("rig.measureReader()")
                print(traces["cost"])
            ev("rig.record(194)")
            for i, p in enumerate([17, 113, 195, 6, 164, 218]):
                ev(f'rig.add({i + 1},{p},true);rig.stream("card",{226 + i})')
                wait(160)
            wait(500)
            ev('rig.end("card");rig.job("bake",rig.ready())')
            wait(467)
            ev('rig.complete("card")')
            wait(737)
            stop("veryLong")
            note("end", 194)
        elif scenario in ("newSwipe", "otherChat"):
            ev("rig.add(1,4);rig.add(2,15);rig.stream('card')")
            wait(458)
            note("old")
            if scenario == "newSwipe":
                ev("rig.nextSwipe()")
            else:
                ev("rig.switchChat(true)")
            ev("requestAnimationFrame(()=>rig.record())")
            wait(367)
            note("changed")
            # An already-running job can still emit a result for the prior target.
            ev("rig.add(3,19)")
            wait(353)
            note("straggler")
            stop("switched")
            if scenario == "otherChat":
                ev("rig.switchChat(false)")
                wait(421)
                note("resumed")
        elif scenario == "delayedId":
            ev("rig.stream('late');rig.add(1,2);rig.add(2,28)")
            wait(438)
            ev("rig.place(21)")
            wait(380)
            note("before")
            ev("rig.record();rig.closeReply()")
            wait(687)
            note("closed")
            ev("rig.bindId()")
            wait(620)
            note("bound")
            ev("rig.complete('late')")
            wait(612)
            stop("handoff")
            note("end")
        elif scenario == "teardown":
            ev('rig.add(1,2);rig.add(2,20);rig.stream("island")')
            wait(553)
            note("live")
            ev("rig.cleanup()")
            wait(271)
            note("end")
            traces["left"] = ev(
                """document.querySelectorAll('[data-ii-chat-wrapper],[data-ii-display-hold],[data-ii-scroll-extent],[data-ii-preview]').length"""
            )
        elif scenario == "wheel":
            ev("rig.place(21)")
            wait(360)
            page.mouse.move(args.width * 0.52, args.height * 0.47)
            ev("rig.record()")
            for i, delta in enumerate([-60, -85, -70, 66, 55, 74]):
                page.mouse.wheel(0, delta)
                wait(70)
                note("wheel" + str(i))
                ev(f"rig.add({i + 1},{[3, 32, 7, 34, 8, 39][i]})")
                wait(85)
                note("add" + str(i))
                ev(f"rig.stream('{['card', 'island', 'rich', 'rewrite', 'card', ''][i]}')")
                wait(108)
                note("redraw" + str(i))
            wait(430)
            stop("wheel")
            note("end")
        elif scenario == "older":
            ev(
                "rig.list().scrollTop += rig.body().getBoundingClientRect().top - rig.list().getBoundingClientRect().top - 400"
            )
            wait(420)
            note("above")
            ev('rig.record();rig.add(1,2);rig.add(2,10);rig.stream("card")')
            wait(350)
            ev('rig.add(3,21);rig.stream("island")')
            wait(368)
            ev('rig.end("card");rig.job("bake",rig.ready())')
            wait(451)
            ev('rig.complete("card")')
            wait(775)
            stop("aboveFrames")
            note("end")
        elif scenario == "unmount":
            ev("rig.add(1,1);rig.add(2,19)")
            wait(390)
            ev("rig.list().scrollTop = 3000")
            # The host must finish measuring the newly mounted older rows
            # before we introduce a change to the evicted streaming row.
            page.wait_for_function(
                "!rig.body() && !document.querySelector('[data-message-row-measuring],[data-display-pending]')"
            )
            wait(380)
            note("away")
            ev('rig.record();rig.add(3,22);rig.stream("card")')
            wait(256)
            ev('rig.end("card");rig.job("bake",rig.ready())')
            wait(238)
            stop("unmounted")
            ev("rig.list().scrollTop = rig.list().scrollHeight")
            page.wait_for_function(
                "rig.body() && !rig.snap().pending && rig.snap().images.split(',').length === 3", timeout=4500
            )
            note("returned")
            ev('rig.complete("card")')
            wait(600)
            note("end")
        elif scenario == "pinned":
            ev("rig.record()")
            for i, kind in enumerate(("", "card", "tile", "raw", "island", "")):
                ev(f"rig.add({i + 1},{[1, 36, 12, 33, 3, 40][i]});rig.stream('{kind}',{46 + i})")
                wait(306)
                note("pin" + str(i))
            ev('rig.end("card");rig.job("bake",rig.ready())')
            wait(578)
            note("handed")
            ev('rig.complete("card")')
            wait(626)
            stop("pinned")
            note("end")
        elif scenario == "saved":
            ev("rig.end();rig.job('bake',[])")
            wait(1420)
            ev("rig.place(21)")
            wait(450)
            ev("rig.record()")
            for i in range(4):
                ev(f"rig.add({i + 1},{[3, 33, 9, 34][i]},true)")
                wait(390)
                note("saved" + str(i))
            ev("rig.complete('card')")
            wait(695)
            stop("saved")
            note("end")
        elif scenario == "damage":
            ev("rig.place(21)")
            wait(505)
            ev("rig.add(1,1);rig.add(2,35)")
            wait(396)
            ev("rig.record()")
            for expr in [
                ".replaceChildren()",
                '.querySelector("img")?.remove()',
                '.querySelector("img")?.setAttribute("src","/api/v1/images/card.webp")',
                ".remove()",
                ".firstElementChild?.replaceChildren()",
            ]:
                ev('rig.body().querySelector("[data-ii-preview]")?' + expr)
                wait(191)
            stop("damage")
            note("afterDamage")
            ev("rig.end('card');rig.job('bake',rig.ready());rig.complete('card')")
            wait(531)
            note("baked")
            ev("rig.record();rig.body().querySelector('[data-inlay-illustrator] img')?.remove()")
            wait(246)
            note("savedLost")
            ev("rig.body().querySelectorAll('[data-inlay-illustrator]').forEach(n=>n.remove())")
            wait(312)
            note("savedReplaced")
            stop("savedDamage")
            ev("rig.changeSwipe()")
            wait(420)
            note("swipe")
        elif scenario == "show":
            ev('rig.stream("card");rig.add(1,2)')
            wait(450)
            note("show")
            ev('rig.end("card");rig.job("bake",rig.ready());rig.complete("card")')
            wait(475)
            note("end")
        elif scenario == "swipe":
            ev("rig.add(1,1);rig.add(2,19);rig.stream('card')")
            wait(398)
            ev('rig.end("card");rig.job("bake",rig.ready())')
            wait(535)
            note("prev")
            ev("rig.changeSwipe()")
            wait(450)
            note("other")
            ev("rig.add(3,4)")
            wait(352)
            note("late")
        elif scenario == "gate":
            ev("rig.add(1,2);rig.add(2,20)")
            wait(575)
            ev("rig.place(21)")
            wait(464)
            ev("rig.end();rig.job('bake',rig.ready())")
            wait(478)
            note("before")
            ev("rig.record();setScrollFixtureDisplayHeld(true);rig.complete('card')")
            wait(1090)
            note("held")
            page.screenshot(path=str(dest) + "-held.png")
            ev("setScrollFixtureDisplayHeld(false)")
            wait(585)
            stop("gate")
            note("end")
            page.screenshot(path=str(dest) + "-end.png")
        else:
            raise ValueError("Unknown case " + scenario)
        return traces
    finally:
        if args.trace and not page.is_closed():
            dest.with_suffix(".writes").write_text(json.dumps(ev("window.__writes") or []))
        if errors:
            print("Page errors:", errors[:3])
        traces["errors"] = errors
        dest.with_suffix(".json").write_text(json.dumps(traces), encoding="utf-8")
        ctx.close()


def main():
    subprocess.run(
        [
            "bun",
            "build",
            "tests/stream-browser/fixture.ts",
            "--target",
            "browser",
            "--format",
            "iife",
            "--outfile=" + str(cache / "fixture.js"),
        ],
        check=True,
        cwd=repo,
        stdout=subprocess.DEVNULL,
    )
    with server() as url, sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            executable_path=args.chrome if Path(args.chrome).exists() else None,
            args=["--disable-background-networking"],
        )
        failures = []
        total = frames = 0
        try:
            for n in range(args.repeat):
                for s in args.scenarios or STANDARD:
                    total += 1
                    print(args.label, s, n, end=" ", flush=True)
                    try:
                        samples, issues = assess(s, run(browser, url, s, n))
                        frames += samples
                    except (
                        BrowserError,
                        ValueError,
                        AssertionError,
                        RuntimeError,
                        OSError,
                        KeyError,
                        TypeError,
                    ) as err:
                        issues = [str(err)[:400]]
                    if issues:
                        failures.append((s, n, issues))
                        print("FAIL", *issues)
                    else:
                        print("pass", samples, "frames")
        finally:
            browser.close()
        print(f"{total - len(failures)}/{total} scenarios passed, {frames} animation-frame samples")
        for s, n, issues in failures:
            print("FAILED", s, n, *issues)
        if failures and not args.observe:
            raise SystemExit(1)


if __name__ == "__main__":
    main()
