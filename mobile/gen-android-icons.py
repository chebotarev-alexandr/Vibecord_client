#!/usr/bin/env python3
"""Генерирует иконки и сплэши для Android (Capacitor) в mobile/android-assets.

Запуск: python3 gen-android-icons.py   (нужен Pillow)
Результат раскладывается по res-каталогам — CI просто копирует их поверх проекта.
"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "android-assets")
BG = (16, 15, 14, 255)
ACC = (227, 161, 74, 255)


def glyph(size, scale=0.62, rounded=True):
    """Иконка: тёмный скруглённый квадрат + янтарная гарнитура."""
    S = 1024
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if rounded:
        d.rounded_rectangle([0, 0, S, S], radius=int(S * 0.22), fill=BG)
    # дужка
    w = int(S * 0.055)
    d.arc([int(S * 0.22), int(S * 0.20), int(S * 0.78), int(S * 0.78)], 180, 360, fill=ACC, width=w)
    # стойки и амбушюры
    d.rounded_rectangle([int(S * 0.19), int(S * 0.47), int(S * 0.29), int(S * 0.72)], radius=int(S * 0.05), fill=ACC)
    d.rounded_rectangle([int(S * 0.71), int(S * 0.47), int(S * 0.81), int(S * 0.72)], radius=int(S * 0.05), fill=ACC)
    d.rounded_rectangle([int(S * 0.245), int(S * 0.50), int(S * 0.325), int(S * 0.70)], radius=int(S * 0.04), fill=BG)
    d.rounded_rectangle([int(S * 0.675), int(S * 0.50), int(S * 0.755), int(S * 0.70)], radius=int(S * 0.04), fill=BG)
    # микрофонная дуга
    d.arc([int(S * 0.285), int(S * 0.475), int(S * 0.715), int(S * 0.905)], 0, 155, fill=ACC, width=int(S * 0.036))
    cx, cy, r = int(S * 0.305), int(S * 0.781), int(S * 0.035)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=ACC)
    # масштабируем внутрь поля (adaptive foreground требует запас по краям)
    inner = int(S * scale)
    small = img.resize((inner, inner), Image.LANCZOS)
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    canvas.paste(small, ((S - inner) // 2, (S - inner) // 2), small)
    return canvas.resize((size, size), Image.LANCZOS)


def circle_mask(size):
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).ellipse([0, 0, size - 1, size - 1], fill=255)
    return m


def save(img, *parts):
    path = os.path.join(OUT, *parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path)


DENS = {
    "mdpi": (48, 108),
    "hdpi": (72, 162),
    "xhdpi": (96, 216),
    "xxhdpi": (144, 324),
    "xxxhdpi": (192, 432),
}

for dens, (launcher, fg) in DENS.items():
    d = f"mipmap-{dens}"
    # легаси-иконка
    icon = glyph(launcher, rounded=True)
    save(icon, d, "ic_launcher.png")
    # круглая
    rnd = glyph(launcher, rounded=False)
    rnd.putalpha(circle_mask(launcher))
    save(rnd, d, "ic_launcher_round.png")
    # foreground для adaptive icon (108dp → px)
    save(glyph(fg, scale=0.70, rounded=False), d, "ic_launcher_foreground.png")

save(Image.new("RGBA", (1024, 1024), BG), "values", "_noop.png") if False else None

# фон adaptive-иконки
os.makedirs(os.path.join(OUT, "values"), exist_ok=True)
with open(os.path.join(OUT, "values", "ic_launcher_background.xml"), "w", encoding="utf-8") as f:
    f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
            '    <color name="ic_launcher_background">#100F0E</color>\n</resources>\n')

SPLASHES = {
    "drawable": (480, 320),
    "drawable-port-mdpi": (320, 480),
    "drawable-port-hdpi": (480, 800),
    "drawable-port-xhdpi": (720, 1280),
    "drawable-port-xxhdpi": (960, 1600),
    "drawable-port-xxxhdpi": (1280, 1920),
    "drawable-land-mdpi": (480, 320),
    "drawable-land-hdpi": (800, 480),
    "drawable-land-xhdpi": (1280, 720),
    "drawable-land-xxhdpi": (1600, 960),
    "drawable-land-xxxhdpi": (1920, 1280),
}

for folder, (w, h) in SPLASHES.items():
    img = Image.new("RGBA", (w, h), BG)
    size = int(min(w, h) * 0.34)
    logo = glyph(size, scale=0.85, rounded=True)
    img.paste(logo, ((w - size) // 2, (h - size) // 2), logo)
    save(img.convert("RGB"), folder, "splash.png")

print("android assets written to", OUT)
