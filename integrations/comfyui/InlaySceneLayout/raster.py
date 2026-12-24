"""Rasterise the small numeric SVG subset in src/shared/scene-layout.ts. Never parse XML or fetch files."""
import json
import math

from PIL import Image, ImageDraw

COLORS = ("#ff4040", "#4080ff", "#40ff80", "#ffdf40", "#ff44ee", "#55ffff")


def check(condition):
    if not condition:
        raise ValueError("Invalid Inlay scene geometry")


def number(value, low, high):
    check(type(value) in (int, float) and math.isfinite(value) and low <= value <= high)
    return value


def draw_region(pen, shapes, color, width, height):
    for s in shapes:
        check(isinstance(s, list) and 5 <= len(s) <= 82)
        kind = s[0]
        check(kind in ("p", "s", "e"))
        if kind == "e":
            check(len(s) == 5)
            _, x, y, rx, ry = s
            number(x, -width / 2, width * 1.5)
            number(y, -height / 2, height * 1.5)
            number(rx, 0.5, width)
            number(ry, 0.5, height)
            pen.ellipse((x-rx, y-ry, x+rx, y+ry), fill=color)
            continue
        coords = s[2:] if kind == "s" else s[1:]
        check((4 if kind == "s" else 6) <= len(coords) <= 80 and len(coords) % 2 == 0)
        for i, value in enumerate(coords):
            size = height if i % 2 else width
            number(value, -size / 2, size * 1.5)
        points = list(zip(coords[::2], coords[1::2]))
        if kind == "p":
            pen.polygon(points, fill=color)
        else:
            thickness = max(1, round(number(s[1], 0.5, max(width, height) / 2)))
            pen.line(points, fill=color, width=thickness, joint="curve")
            radius = thickness / 2
            for x, y in points:
                pen.ellipse((x-radius, y-radius, x+radius, y+radius), fill=color)


def rasterize(payload):
    check(type(payload) is str and 0 < len(payload) <= 24576)
    scene = json.loads(payload)
    check(type(scene) is dict and scene.get("version") == 1)
    w, h = scene.get("width"), scene.get("height")
    check(type(w) is int and type(h) is int and 64 <= min(w, h) <= max(w, h) <= 1024)
    strength = number(scene.get("strength"), 0.4, 1.5)
    regions = scene.get("regions")
    check(type(regions) is list and 1 <= len(regions) <= len(COLORS))
    image = Image.new("RGB", (w, h), "black")
    pen = ImageDraw.Draw(image)
    count = 0
    for shapes, color in zip(regions, COLORS):
        check(type(shapes) is list and 1 <= len(shapes) <= 25)
        count += len(shapes)
        check(count <= 90)
        draw_region(pen, shapes, color, w, h)
    check(image.getbbox() is not None)
    return image, strength

