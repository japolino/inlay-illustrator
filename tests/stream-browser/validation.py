"""Assertions against per-frame samples, including the time between the two jobs."""

from itertools import pairwise

STANDARD = [
    "resize",
    "pendingMove",
    "gate",
    "handoff",
    "edgeTight",
    "longGesture",
    "burst",
    "wheel",
    "feed",
    "older",
    "pinned",
    "unmount",
    "damage",
    "show",
    "saved",
    "swipe",
    "edge",
    "cancel",
    "sameSwipe",
    "failure",
    "slow",
    "retry",
    "scriptFirst",
    "keys",
    "touch",
    "teardown",
    "lateCard",
    "postGesture",
    "afterBake",
    "decoded",
    "manualRemove",
    "delayedId",
    "veryLong",
    "newSwipe",
    "otherChat",
]
COUNTS = {
    "handoff": {"before": 2, "late": 2, "baked": 2},
    "gate": {"before": 2, "held": 2, "end": 2},
    "pendingMove": {"held": 2, "end": 2},
    "slow": {"waiting": 2, "end": 2},
    "retry": {"end": 1},
    "resize": {"size1": 2, "size1after": 3, "size2": 3, "end": 3},
    "burst": {"end": 6},
    "wheel": {"end": 6},
    "feed": {"six": 6, "end": 6},
    "older": {"end": 3},
    "pinned": {"handed": 6, "end": 6},
    "unmount": {"away": 0, "returned": 3, "end": 3},
    "damage": {"afterDamage": 2, "baked": 2, "savedLost": 2, "savedReplaced": 2, "swipe": 0},
    "show": {"show": 1, "end": 1},
    "saved": {"end": 4},
    "swipe": {"prev": 2, "other": 0, "late": 0},
    "edge": {"first": 1, "second": 2, "end": 2},
    "edgeTight": {"first": 1, "second": 2, "end": 2},
    "cancel": {"hidden": 1, "cancel": 0, "late": 0},
    "sameSwipe": {"waiting": 2, "partial": 3, "end": 3},
    "failure": {"failed": 0},
    "scriptFirst": {"first": 2, "end": 2},
    "keys": {"up": 1, "down": 2, "end": 2},
    "touch": {"end": 2},
    "longGesture": {"end": 4},
    "teardown": {"live": 2, "end": 0},
    "lateCard": {"saved": 4, "late": 4, "end": 4},
    "afterBake": {"saved": 4, "repaint": 4, "end": 4},
    "postGesture": {"saved": 4, "late": 4, "end": 4},
    "decoded": {"saved": 4, "late": 4, "end": 4},
    "newSwipe": {"old": 2, "changed": 0, "straggler": 0},
    "otherChat": {"old": 2, "changed": 0, "straggler": 0, "resumed": 3},
    "veryLong": {"end": 6},
    "delayedId": {"before": 2, "closed": 2, "bound": 2, "end": 2},
    "manualRemove": {"saved": 4, "end": 0},
}
STATIONARY = {
    "gate",
    "handoff",
    "feed",
    "damage",
    "saved",
    "retry",
    "slow",
    "sameSwipe",
    "scriptFirst",
    "lateCard",
    "afterBake",
    "decoded",
    "delayedId",
    "veryLong",
    "measure",
}


def image_ids(row):
    return [s for s in row["images"].split(",") if s]


def assess(case, trace):
    """Report the first failure of each kind. Never let a stable last frame hide an earlier flash."""
    problems = {}

    def check(valid, reason, detail=""):
        if not valid:
            problems.setdefault(reason, str(detail))

    check(not trace["errors"], "page errors", trace["errors"][:2])
    for key, count in COUNTS.get(case, {}).items():
        ids = image_ids(trace[key])
        check(len(set(ids)) == len(ids) == count, "wrong pictures at " + key, len(ids))
    groups = [v for v in trace.values() if isinstance(v, list) and v and isinstance(v[0], dict)]
    samples = [r for group in groups for r in group]
    if case not in {"cancel", "failure", "teardown", "show", "swipe", "inspect"}:
        check(len(samples) >= 2, "missing animation-frame samples")
    for group in groups:
        previous = set()
        for r in group:
            elapsed = r["t"] - group[0]["t"]
            ids = image_ids(r)
            if case != "manualRemove":
                check(not (previous - set(ids)), "visible image disappeared", f"{elapsed} ms")
            check(len(ids) == len(set(ids)), "duplicate visible image", f"{elapsed} ms")
            previous = set(ids)
            if case in {"newSwipe", "otherChat"}:
                check(not ids, "stale result on another target", f"{elapsed} ms")
            elif case != "show":
                check(not r["native"], "native card leaked", f"{elapsed} ms")
            if case in STATIONARY:
                check(r["y"] is not None and abs(r["y"] - 80) <= 2, "lost reading position", r["y"])
    for key, r in trace.items():
        if not isinstance(r, dict) or "native" not in r or key == "start":
            continue
        if (
            case == "show"
            or (case in {"newSwipe", "otherChat"} and key in {"changed", "straggler"})
            or (case, key)
            in {("cancel", "cancel"), ("cancel", "late"), ("failure", "failed"), ("teardown", "end")}
        ):
            check(r["native"] > 0, "native images still suppressed at " + key)
        else:
            check(not r["native"], "native card visible at " + key)
    y = [r["y"] for r in samples if r["y"] is not None]
    steps = [abs(b - a) for a, b in pairwise(y)]
    if case in {"illustration", "comic"}:
        for i in range(1, 7):
            row = trace["image" + str(i)]
            check(row["streaming"] and len(set(image_ids(row))) == i, "missing pre-completion frame", i)
        for r in samples:
            check(r["images"] == trace["expected"], "worker IDs lost during handoff")
        for key in ("handed", "baked", "rewritten", "late"):
            check(trace[key]["images"] == trace["expected"], "worker image mismatch", key)
        check(trace["late"]["baked"] == 6, "missing persisted blocks")
    if case in {"illustration", "comic", "older", "unmount"}:
        positions = [r["top"] for r in samples]
        if positions:
            check(
                max(positions) - min(positions) <= 2, "offscreen scroll jump", max(positions) - min(positions)
            )
    if case == "unmount":
        check(not any(r["mounted"] for r in samples), "evicted row remounted")
    if case == "pinned":
        check(max((abs(r["gap"]) for r in samples), default=0) <= 2, "lost the bottom")
        for i in range(6):
            check(len(set(image_ids(trace["pin" + str(i)]))) == i + 1, "missing immediate preview", i)
    if case in {"edge", "edgeTight", "pendingMove", "touch", "longGesture", "burst", "wheel"}:
        delta, limit = {
            "edge": (60, 60),
            "edgeTight": (60, 60),
            "pendingMove": (226, 226),
            "touch": (228, 54),
            "longGesture": (1179, 131),
            "burst": (25, 72),
            "wheel": (20, 85),
        }[case]
        check(len(y) == len(samples) and bool(y), "reader anchor unavailable")
        if y:
            check(abs(y[-1] - y[0] - delta) <= 4, "gesture distance changed", y[-1] - y[0])
            check(max(steps, default=0) <= limit + 3, "unexpected single-frame jump", max(steps, default=0))
        if case in {"edge", "edgeTight"}:
            check(min(r["gap"] for r in samples) > 2, "reattached to bottom")
    if case == "postGesture":
        # Late card markup can change the spacing between the viewport and Beat 31.
        # Compare the paragraph actually on the top edge after the wheel.
        after = next((i for i, r in enumerate(samples) if r["held"] and r["y"] > 200), None)
        check(after is not None, "did not move while held")
        if after is not None:
            anchor = samples[after]
            check(abs(anchor["y"] - 288) <= 3, "wheel distance changed")
            check(
                all(
                    r.get("first") == anchor.get("first") and abs(r["firstY"] - anchor["firstY"]) <= 2
                    for r in samples[after:]
                ),
                "lost visible paragraph after wheel",
            )
    if case == "decoded":
        check(trace.get("hit") == "handled", "saved image click", trace.get("hit"))
        check(
            all(len(b) == 1 and not b[0]["preview"] and b[0]["loaded"] for b in trace["blocks"]),
            "host image reclaimed by overlay",
        )
    if case == "manualRemove":
        check(not trace["end"]["previews"], "removed picture resurrected")
    if case == "keys":
        check(trace["up"]["y"] > 200 and abs(trace["down"]["y"] - 80) <= 3, "keyboard position changed")
        check(abs(trace["end"]["gap"]) <= 2, "End failed")
    if case == "resize":
        check(abs(trace["size1"]["y"] - trace["size1after"]["y"]) <= 2, "jump during resized insert")
        check(abs(trace["end"]["y"] - 80) <= 3, "failed to restore width")
        check(max(steps, default=0) <= 96, "resize displaced reader", max(steps, default=0))
    if case in {"pendingMove", "gate"}:
        check(trace["held"]["pending"] and trace["held"]["held"], "display gate not exercised")
        check(not trace["end"]["held"], "display gate leaked")
    if case == "slow":
        check(trace["delays"] >= 1, "delayed decode not exercised")
    if case == "retry":
        check(trace["attempts"] == 3, "image retry count", trace["attempts"])
    if case == "teardown":
        check(trace["left"] == 0, "leaked DOM", trace["left"])
    if case == "handoff":
        check(trace["baked"]["baked"] == 2, "failed to publish")
    return len(samples), [k + (" (" + v + ")" if v else "") for k, v in problems.items()]
