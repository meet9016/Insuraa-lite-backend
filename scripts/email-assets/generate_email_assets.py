"""
Insuraa email asset generator (run ahead of time, never while an email is being sent).

    python scripts/email-assets/generate_email_assets.py        (or: npm run email:assets)

Writes to public/email-assets/ (served by the API at /email-assets/*). The logo itself
(logo.png) comes from the brand kit: brand/generate_brand_assets.py.

  icon-<name>.png        line icons, 96x96 (shown at 32x32 on a tinted tile): navy 2 px strokes,
                         rounded caps, a green accent stroke, transparent background
  visual-workspace.png   product-style graphic: a calm workspace window with a member chip
  visual-policies.png    product-style graphic: a fanned stack of policy documents with a seal
  visual-welcome.gif     the one animation: the Insuraa arrows on a tile inside slowly breathing
                         outlines with an orbit dot, on the mint welcome background (#E8F8F1)
  visual-welcome.png     its first frame (static fallback)
  demo-<name>.gif/.png   animated product walkthroughs in a framed card (demos.py): team, policy,
                         renewals, customer; shown at 310x310 in feature sections

Art direction: restrained, geometric, insurance/enterprise. No characters, no confetti, no
cartoon objects, never text in an image. Few visuals, used only where they add something:
security, OTP and admin emails use icons and typography only. Visuals are 480x480 (shown at 240).

Needs Python 3.9+ and Pillow.
"""
from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
import demos  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "public" / "email-assets"
LOGO = ROOT.parent / "brand" / "source" / "insuraa-logo.png"

NAVY = (43, 67, 155)
NAVY_DARK = (27, 42, 104)
NAVY_SOFT = (214, 222, 245)
NAVY_TINT = (238, 242, 252)
GREEN = (25, 202, 148)
GREEN_DARK = (11, 122, 87)
GREEN_SOFT = (209, 245, 232)
MINT = (232, 248, 241)  # success tint in design/tokens.ts: keep identical
LINE = (226, 232, 240)
SLATE = (148, 163, 184)
WHITE = (255, 255, 255)


def rgba(c, a=255):
    return (*c, a)


# ---------------------------------------------------------------- icons

S = 384  # drawn at 4x of 96
W = 26   # stroke at 4x -> about 2 px when shown at 32


class Pen:
    def __init__(self):
        self.im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        self.d = ImageDraw.Draw(self.im)
        self.c = rgba(NAVY)

    def line(self, *pts, w=W, color=None):
        col = color or self.c
        self.d.line(pts, fill=col, width=w, joint="curve")
        for x, y in (pts[0], pts[-1]):
            self.d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=col)

    def poly(self, pts, w=W):
        self.d.line(pts + [pts[0], pts[1]], fill=self.c, width=w, joint="curve")

    def rect(self, x0, y0, x1, y1, r, w=W):
        self.d.rounded_rectangle([x0, y0, x1, y1], radius=r, outline=self.c, width=w)

    def circle(self, cx, cy, r, w=W):
        self.d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=self.c, width=w)

    def arc(self, cx, cy, r, a0, a1, w=W, color=None):
        self.d.arc([cx - r, cy - r, cx + r, cy + r], a0, a1, fill=color or self.c, width=w)

    def dot(self, cx, cy, r=16, color=None):
        self.d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=color or self.c)

    def accent(self, *pts, w=W):
        self.line(*pts, w=w, color=rgba(GREEN_DARK))

    def done(self):
        return self.im.resize((96, 96), Image.LANCZOS)


def bez(p0, p1, p2, n=24):
    return [((1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t * t * p2[0], (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t * t * p2[1]) for t in (i / n for i in range(n + 1))]


def icon_shield():
    p = Pen()
    pts = bez((192, 50), (250, 82), (306, 86)) + bez((306, 86), (310, 252), (192, 334))[1:] + bez((192, 334), (74, 252), (78, 86))[1:] + bez((78, 86), (134, 82), (192, 50))[1:]
    p.poly(pts[:-1])
    p.accent((144, 194), (180, 230), (244, 162))
    return p.done()


def icon_key():
    p = Pen()
    p.circle(128, 192, 62)
    p.line((190, 192), (320, 192))
    p.line((272, 192), (272, 244))
    p.line((316, 192), (316, 232))
    p.dot(128, 192, 16, rgba(GREEN_DARK))
    return p.done()


def icon_mail():
    p = Pen()
    p.rect(58, 96, 326, 288, 34)
    p.line((80, 122), (192, 206), (304, 122))
    return p.done()


def icon_users():
    p = Pen()
    p.circle(150, 138, 52)
    p.arc(150, 318, 110, 200, 340)
    p.circle(266, 156, 40)
    p.arc(274, 300, 76, 220, 320, color=rgba(GREEN_DARK))
    return p.done()


def icon_doc():
    p = Pen()
    p.poly([(112, 56), (232, 56), (290, 114), (290, 328), (112, 328)])
    p.line((232, 60), (232, 114), (286, 114))
    p.line((150, 186), (252, 186))
    p.line((150, 236), (252, 236))
    p.accent((150, 286), (210, 286))
    return p.done()


def icon_clock():
    p = Pen()
    p.circle(192, 192, 132)
    p.line((192, 112), (192, 192), (248, 228))
    p.dot(192, 192, 16, rgba(GREEN_DARK))
    return p.done()


def icon_calendar():
    p = Pen()
    p.rect(64, 86, 320, 318, 36)
    p.line((64, 156), (320, 156))
    p.line((132, 56), (132, 112))
    p.line((252, 56), (252, 112))
    for x, y, g in [(140, 218, 0), (192, 218, 0), (244, 218, 1), (140, 266, 0), (192, 266, 0)]:
        p.dot(x, y, 16, rgba(GREEN_DARK) if g else None)
    return p.done()


def icon_alert():
    p = Pen()
    p.poly([(192, 64), (332, 316), (52, 316)])
    p.accent((192, 156), (192, 230))
    p.dot(192, 274, 16, rgba(GREEN_DARK))
    return p.done()


def icon_server():
    p = Pen()
    p.rect(70, 74, 314, 176, 28)
    p.rect(70, 208, 314, 310, 28)
    p.dot(258, 125, 16, rgba(GREEN_DARK))
    p.dot(258, 259, 16)
    p.line((116, 125), (190, 125))
    p.line((116, 259), (190, 259))
    return p.done()


def icon_archive():
    p = Pen()
    p.rect(56, 82, 328, 150, 22)
    p.line((82, 150), (82, 304), (302, 304), (302, 150))
    p.accent((158, 208), (226, 208))
    return p.done()


def icon_pause():
    p = Pen()
    p.circle(192, 192, 132)
    p.line((162, 142), (162, 242))
    p.line((222, 142), (222, 242))
    return p.done()


def icon_link():
    p = Pen()
    p.arc(128, 192, 70, 90, 270)
    p.line((128, 122), (176, 122))
    p.line((128, 262), (176, 262))
    p.arc(256, 192, 70, 270, 450)
    p.line((208, 122), (256, 122))
    p.line((208, 262), (256, 262))
    p.accent((150, 192), (234, 192))
    return p.done()


def icon_phone():
    p = Pen()
    p.rect(110, 48, 274, 336, 40)
    p.line((172, 98), (212, 98))
    p.dot(192, 286, 16, rgba(GREEN_DARK))
    return p.done()


def icon_check():
    p = Pen()
    p.circle(192, 192, 132)
    p.accent((136, 196), (178, 238), (254, 154))
    return p.done()


def icon_lock():
    p = Pen()
    p.arc(192, 168, 70, 180, 360)
    p.line((122, 168), (122, 180))
    p.line((262, 168), (262, 180))
    p.rect(78, 180, 306, 330, 34)
    p.dot(192, 238, 18, rgba(GREEN_DARK))
    p.line((192, 244), (192, 280), color=rgba(GREEN_DARK))
    return p.done()


ICONS = {
    "shield": icon_shield, "key": icon_key, "mail": icon_mail, "users": icon_users, "doc": icon_doc,
    "clock": icon_clock, "calendar": icon_calendar, "alert": icon_alert, "server": icon_server,
    "archive": icon_archive, "pause": icon_pause, "link": icon_link, "phone": icon_phone,
    "check": icon_check, "lock": icon_lock,
}

# ---------------------------------------------------------------- visuals

V = 480
K = 3  # supersampling


def arrows_mark() -> Image.Image:
    """The green double arrow, cut from the real logo (never redrawn)."""
    logo = Image.open(LOGO).convert("RGBA")
    out = Image.new("RGBA", logo.size, (0, 0, 0, 0))
    src, dst = logo.load(), out.load()
    for y in range(logo.height):
        for x in range(logo.width):
            r, g, b, a = src[x, y]
            if a and g > b + 25 and g > r + 60:
                dst[x, y] = (r, g, b, a)
    return out.crop(out.getbbox())


def shadow(size, box, radius, blur, alpha):
    sh = Image.new("RGBA", size, (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle(box, radius=radius, fill=(27, 42, 104, alpha))
    return sh.filter(ImageFilter.GaussianBlur(blur))


def visual_workspace() -> Image.Image:
    k = K
    n = V * k
    im = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    win = (36 * k, 66 * k, 444 * k, 382 * k)
    im.alpha_composite(shadow((n, n), (win[0] + 10 * k, win[1] + 22 * k, win[2] - 10 * k, win[3] + 16 * k), 28 * k, 22 * k, 40))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle(win, radius=26 * k, fill=WHITE, outline=rgba(LINE), width=2 * k)
    for i in range(3):
        d.ellipse([(64 + i * 20) * k, 90 * k, (76 + i * 20) * k, 102 * k], fill=rgba(LINE))
    d.line([(38 * k, 120 * k), (442 * k, 120 * k)], fill=rgba(LINE), width=2 * k)
    d.rounded_rectangle([58 * k, 140 * k, 148 * k, 360 * k], radius=16 * k, fill=rgba(NAVY_TINT))
    d.rounded_rectangle([74 * k, 160 * k, 132 * k, 172 * k], radius=6 * k, fill=rgba(NAVY))
    for i in range(4):
        d.rounded_rectangle([74 * k, (194 + i * 28) * k, (122 - i * 6) * k, (204 + i * 28) * k], radius=5 * k, fill=rgba(NAVY_SOFT))
    d.rounded_rectangle([170 * k, 144 * k, 298 * k, 158 * k], radius=7 * k, fill=rgba(NAVY_DARK))
    d.rounded_rectangle([170 * k, 168 * k, 248 * k, 178 * k], radius=5 * k, fill=rgba(LINE))
    for i in range(3):
        y = (204 + i * 50) * k
        if i:
            d.line([(170 * k, y - 10 * k), (422 * k, y - 10 * k)], fill=rgba(LINE), width=2 * k)
        d.ellipse([170 * k, y, 202 * k, y + 32 * k], fill=rgba(GREEN_SOFT if i == 1 else NAVY_SOFT))
        d.rounded_rectangle([214 * k, y + 4 * k, (328 - i * 22) * k, y + 14 * k], radius=5 * k, fill=rgba(NAVY if i == 1 else SLATE))
        d.rounded_rectangle([214 * k, y + 21 * k, (288 - i * 12) * k, y + 29 * k], radius=4 * k, fill=rgba(LINE))
        d.rounded_rectangle([362 * k, y + 6 * k, 422 * k, y + 26 * k], radius=10 * k, fill=rgba(GREEN_SOFT if i != 2 else NAVY_TINT))
    chip = (232 * k, 330 * k, 456 * k, 410 * k)
    im.alpha_composite(shadow((n, n), (chip[0] + 8 * k, chip[1] + 14 * k, chip[2] - 8 * k, chip[3] + 12 * k), 22 * k, 16 * k, 56))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle(chip, radius=22 * k, fill=WHITE, outline=rgba(LINE), width=2 * k)
    d.ellipse([252 * k, 348 * k, 296 * k, 392 * k], fill=rgba(NAVY))
    d.ellipse([266 * k, 357 * k, 282 * k, 373 * k], fill=WHITE)
    d.pieslice([260 * k, 372 * k, 288 * k, 400 * k], 180, 360, fill=WHITE)
    d.rounded_rectangle([310 * k, 354 * k, 398 * k, 366 * k], radius=6 * k, fill=rgba(NAVY_DARK))
    d.rounded_rectangle([310 * k, 376 * k, 370 * k, 386 * k], radius=5 * k, fill=rgba(LINE))
    d.ellipse([414 * k, 356 * k, 442 * k, 384 * k], fill=rgba(GREEN))
    d.line([(421 * k, 371 * k), (427 * k, 377 * k), (436 * k, 364 * k)], fill=WHITE, width=4 * k, joint="curve")
    return im.resize((V, V), Image.LANCZOS)


def visual_policies() -> Image.Image:
    k = K
    n = V * k
    im = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    mark = arrows_mark()

    def sheet(angle, dx, dy, top=False):
        layer = Image.new("RGBA", (n, n), (0, 0, 0, 0))
        box = (130 * k, 56 * k, 350 * k, 356 * k)
        layer.alpha_composite(shadow((n, n), (box[0] + 8 * k, box[1] + 18 * k, box[2] - 8 * k, box[3] + 14 * k), 24 * k, 18 * k, 38))
        d = ImageDraw.Draw(layer)
        d.rounded_rectangle(box, radius=24 * k, fill=WHITE, outline=rgba(LINE), width=2 * k)
        if top:
            m = mark.resize((34 * k, round(mark.height * 34 * k / mark.width)), Image.LANCZOS)
            layer.alpha_composite(m, (156 * k, 82 * k))
            d.rounded_rectangle([156 * k, 136 * k, 300 * k, 150 * k], radius=7 * k, fill=rgba(NAVY_DARK))
            d.rounded_rectangle([156 * k, 162 * k, 252 * k, 172 * k], radius=5 * k, fill=rgba(SLATE))
            for i in range(4):
                y = (202 + i * 26) * k
                d.rounded_rectangle([156 * k, y, 220 * k, y + 9 * k], radius=4 * k, fill=rgba(LINE))
                d.rounded_rectangle([244 * k, y, (326 - (i % 2) * 26) * k, y + 9 * k], radius=4 * k, fill=rgba(NAVY_SOFT))
            d.line([(156 * k, 314 * k), (326 * k, 314 * k)], fill=rgba(LINE), width=2 * k)
        layer = layer.rotate(angle, resample=Image.BICUBIC, center=(240 * k, 206 * k))
        im.alpha_composite(layer, (dx * k, dy * k))

    sheet(-10, -40, 26)
    sheet(8, 36, 16)
    sheet(0, 0, 0, top=True)
    d = ImageDraw.Draw(im)
    cx, cy, r = 340 * k, 350 * k, 38 * k
    d.ellipse([cx - r - 6 * k, cy - r - 6 * k, cx + r + 6 * k, cy + r + 6 * k], fill=WHITE)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=rgba(GREEN))
    d.line([(cx - 15 * k, cy + 1 * k), (cx - 4 * k, cy + 12 * k), (cx + 17 * k, cy - 11 * k)], fill=WHITE, width=8 * k, joint="curve")
    return im.resize((V, V), Image.LANCZOS)


def mix(a, b, f):
    return tuple(round(a[i] + (b[i] - a[i]) * f) for i in range(3))


def welcome_frame(t: float, mark) -> Image.Image:
    k = K
    n = V * k
    c = n // 2
    im = Image.new("RGBA", (n, n), rgba(MINT))
    d = ImageDraw.Draw(im)
    for i, (base, f) in enumerate([(150, 0.70), (200, 0.84)]):
        s = (base + 6 * math.sin(2 * math.pi * (t + i * 0.18)) - 6 * math.sin(2 * math.pi * i * 0.18)) * k
        d.rounded_rectangle([c - s, c - s, c + s, c + s], radius=int(s * 0.3), outline=rgba(mix(GREEN, MINT, f)), width=2 * k)
    s = 200 * k
    per = 8 * s
    pos = (t * per + per * 0.06) % per
    side, off = int(pos // (2 * s)), pos % (2 * s)
    x, y = [(c - s + off, c - s), (c + s, c - s + off), (c + s - off, c + s), (c - s, c + s - off)][side]
    d.ellipse([x - 7 * k, y - 7 * k, x + 7 * k, y + 7 * k], fill=rgba(NAVY))
    tile = 100 * k
    im.alpha_composite(shadow((n, n), (c - tile + 10 * k, c - tile + 22 * k, c + tile - 10 * k, c + tile + 16 * k), 38 * k, 20 * k, 42))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([c - tile, c - tile, c + tile, c + tile], radius=38 * k, fill=WHITE)
    w = 74 * k
    m = mark.resize((w, round(mark.height * w / mark.width)), Image.LANCZOS)
    im.alpha_composite(m, (c - w // 2 - 4 * k, c - m.height // 2 + 4 * k))
    return im.convert("RGB").resize((V, V), Image.LANCZOS)


def save_gif(name, frames, ms):
    strip = Image.new("RGB", (V, V * 3))
    for j, f in enumerate((frames[0], frames[len(frames) // 3], frames[2 * len(frames) // 3])):
        strip.paste(f, (0, V * j))
    pal = strip.quantize(colors=96, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    q = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    q[0].save(OUT / f"{name}.gif", save_all=True, append_images=q[1:], duration=ms, loop=0, optimize=True, disposal=1)
    frames[0].save(OUT / f"{name}.png", optimize=True)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for old in list(OUT.glob("hero-*.gif")) + list(OUT.glob("hero-*.png")):
        old.unlink()
    for name, fn in ICONS.items():
        fn().save(OUT / f"icon-{name}.png", optimize=True)
    visual_workspace().save(OUT / "visual-workspace.png", optimize=True)
    visual_policies().save(OUT / "visual-policies.png", optimize=True)
    mark = arrows_mark()
    save_gif("visual-welcome", [welcome_frame(i / 36, mark) for i in range(36)], 80)
    for name in demos.DEMOS:
        demos.save_demo(OUT, name)
    for f in sorted(OUT.iterdir()):
        print(f"{f.name:<26} {f.stat().st_size / 1024:6.1f} KB")


if __name__ == "__main__":
    main()
