"""
Insuraa product-demo GIFs for emails (imported by generate_email_assets.py).

Each demo is a short, looping walkthrough of a real Insuraa screen, drawn as a calm product
illustration inside a soft brand-gradient frame with a green folded corner:

  demo-team.gif       Team page: an invited member appears, then turns Active
  demo-policy.gif     Upload policy: a PDF drops in, is read, and the details fill in
  demo-renewals.gif   Follow-ups: one of today's renewal follow-ups is marked completed
  demo-customer.gif   Customer app on a phone: policies scroll, a policy is opened

Rules: 620x620 (shown at 310x310), first frame is a complete screen (Outlook shows only it,
saved also as .png), sample data only, no essential information in the image, under ~500 KB.
UI text uses Inter (fonts/, SIL Open Font License).
"""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FONTS = Path(__file__).resolve().parent / "fonts"
SIZE = 620
K = 2  # drawn at 2x, downsampled

NAVY = (43, 67, 155)
NAVY_DARK = (27, 42, 104)
NAVY_SOFT = (214, 222, 245)
NAVY_TINT = (238, 242, 252)
GREEN = (25, 202, 148)
GREEN_TEXT = (11, 122, 87)
GREEN_SOFT = (214, 245, 232)
AMBER_TEXT = (154, 91, 0)
AMBER_SOFT = (253, 238, 210)
INK = (15, 23, 42)
BODY = (51, 65, 85)
MUTED = (100, 116, 139)
LINE = (226, 232, 240)
FAINT = (241, 244, 248)
WHITE = (255, 255, 255)


@lru_cache(maxsize=None)
def font(weight: str, size: int):
    return ImageFont.truetype(str(FONTS / f"Inter-{weight}.ttf"), size * K)


def ease(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3 - 2 * t)


def mix(a, b, f):
    f = max(0.0, min(1.0, f))
    return tuple(round(a[i] + (b[i] - a[i]) * f) for i in range(3))


def phase(i: int, start: int, end: int) -> float:
    """0 before start, 1 after end, eased in between."""
    if i <= start:
        return 0.0
    if i >= end:
        return 1.0
    return ease((i - start) / (end - start))


class Pad:
    """Drawing in output coordinates (620 space) on a 2x canvas."""

    def __init__(self, im: Image.Image):
        self.im = im
        self.d = ImageDraw.Draw(im)

    def rect(self, x0, y0, x1, y1, r=0, fill=None, outline=None, width=1):
        self.d.rounded_rectangle([x0 * K, y0 * K, x1 * K, y1 * K], radius=r * K, fill=fill, outline=outline, width=width * K)

    def circle(self, cx, cy, r, fill=None, outline=None, width=1):
        self.d.ellipse([(cx - r) * K, (cy - r) * K, (cx + r) * K, (cy + r) * K], fill=fill, outline=outline, width=width * K)

    def text(self, x, y, s, weight="Regular", size=14, fill=INK, anchor="la"):
        self.d.text((x * K, y * K), s, font=font(weight, size), fill=fill, anchor=anchor)

    def width(self, s, weight="Regular", size=14):
        return self.d.textlength(s, font=font(weight, size)) / K

    def line(self, pts, fill, width=2):
        self.d.line([(x * K, y * K) for x, y in pts], fill=fill, width=width * K, joint="curve")

    def chip(self, x, y, label, fg, bg, check=False, size=12):
        h = round(size * 2)
        w = self.width(label, "SemiBold", size) + (h + 12 if check else size + 10)
        self.rect(x, y, x + w, y + h, h / 2, fill=bg)
        tx = x + (size + 10) / 2
        if check:
            r = size * 0.5
            cx, cy = x + h / 2 + 2, y + h / 2
            self.circle(cx, cy, r, fill=fg)
            self.line([(cx - r * 0.45, cy), (cx - r * 0.1, cy + r * 0.38), (cx + r * 0.5, cy - r * 0.35)], WHITE, 2)
            tx = x + h + 4
        self.text(tx, y + h / 2, label, "SemiBold", size, fg, "lm")
        return w

    def avatar(self, cx, cy, initials, bg, fg):
        self.circle(cx, cy, 19, fill=bg)
        self.text(cx, cy + 1, initials, "SemiBold", 15, fg, "mm")

    def cursor(self, x, y, pressed=False):
        if pressed:
            self.circle(x, y, 16, fill=None, outline=mix(NAVY, WHITE, 0.55), width=3)
        pts = [(x, y), (x, y + 22), (x + 6, y + 17), (x + 10, y + 26), (x + 14, y + 24), (x + 10, y + 15), (x + 17, y + 15)]
        self.d.polygon([(px * K, py * K) for px, py in pts], fill=INK, outline=WHITE)
        self.line(pts + [pts[0]], WHITE, 1)


def background() -> Image.Image:
    """Rounded frame: soft navy->mint gradient, a green folded corner. Outside = white."""
    n = SIZE * K
    grad = Image.new("RGB", (2, 2))
    grad.putdata([(226, 234, 252), (222, 244, 236), (236, 240, 252), (214, 240, 230)])
    grad = grad.resize((n, n), Image.BILINEAR)
    mask = Image.new("L", (n, n), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, n - 1, n - 1], radius=40 * K, fill=255)
    out = Image.new("RGB", (n, n), WHITE)
    out.paste(grad, (0, 0), mask)
    return out


def finish(im: Image.Image, fold=True) -> Image.Image:
    """Adds the folded corner on top and clips to the rounded frame."""
    n = SIZE * K
    if fold:
        d = ImageDraw.Draw(im)
        d.polygon([(530 * K, 0), (n, 0), (n, 90 * K)], fill=GREEN)
        d.polygon([(530 * K, 0), (n, 90 * K), (530 * K, 90 * K)], fill=mix(GREEN, WHITE, 0.55))
    mask = Image.new("L", (n, n), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, n - 1, n - 1], radius=40 * K, fill=255)
    out = Image.new("RGB", (n, n), WHITE)
    out.paste(im, (0, 0), mask)
    return out.resize((SIZE, SIZE), Image.LANCZOS)


def screen(p: Pad):
    """The app window: inset top/left, bleeding off the frame right/bottom."""
    p.rect(40, 40, 700, 700, 26, fill=WHITE, outline=LINE, width=1)


# ---------------------------------------------------------------- Team

MEMBERS = [("PS", "Priya Shah", "Owner"), ("AP", "Amit Patel", "Admin"), ("NJ", "Neha Joshi", "Agent")]


def team_row(p: Pad, y, initials, name, role, status, alpha=1.0):
    def c(col):
        return mix(WHITE, col, alpha)

    p.avatar(92, y + 30, initials, c(NAVY_SOFT if status != "Invited" else AMBER_SOFT), c(NAVY_DARK if status != "Invited" else AMBER_TEXT))
    p.text(124, y + 30, name, "SemiBold", 18, c(INK), "lm")
    p.chip(330, y + 16, role, c(BODY), c(FAINT), size=14)
    if status == "Invited":
        p.chip(436, y + 16, "Invited", c(AMBER_TEXT), c(AMBER_SOFT), size=14)
    else:
        p.chip(436, y + 16, "Active", c(GREEN_TEXT), c(GREEN_SOFT), check=True, size=14)
    p.line([(72, y + 60), (600, y + 60)], c(LINE), 1)


def demo_team(i: int) -> Image.Image:
    im = background()
    p = Pad(im)
    screen(p)
    p.text(72, 96, "Team", "Bold", 32, INK, "ls")
    p.text(72, 126, "Shree Insurance Services", "Regular", 17, MUTED, "ls")
    pressed = 16 <= i <= 18
    p.rect(330, 72, 506, 112, 20, fill=NAVY_DARK if pressed else NAVY)
    p.text(418, 92, "+  Invite member", "SemiBold", 16, WHITE, "mm")
    for x, label in [(72, "MEMBER"), (330, "ROLE"), (436, "STATUS")]:
        p.text(x, 162, label, "SemiBold", 13, MUTED, "ls")
    p.line([(72, 172), (600, 172)], LINE, 1)
    ins = phase(i, 19, 26)
    for n, (ini, name, role) in enumerate(MEMBERS):
        team_row(p, 176 + 88 * (n + ins), ini, name, role, "Active")
    if ins > 0:
        status = "Active" if i >= 35 else "Invited"
        team_row(p, 176, "RM", "Rohan Mehta", "Agent", status, alpha=ins)
        if 31 <= i <= 35:
            p.circle(470, 206, 24 * phase(i, 31, 35), fill=None, outline=mix(GREEN, WHITE, 0.4), width=2)
    # cursor path: idle -> button -> rest
    if i < 10:
        cx, cy = 300, 420
    elif i <= 16:
        f = phase(i, 10, 16)
        cx, cy = 300 + (420 - 300) * f, 420 + (98 - 420) * f
    elif i <= 26:
        cx, cy = 420, 98
    else:
        f = phase(i, 27, 33)
        cx, cy = 420 + (560 - 420) * f, 98 + (360 - 98) * f
    p.cursor(cx, cy, pressed)
    return finish(im)


# ---------------------------------------------------------------- Policy upload

FIELDS = [("Insurer", "Star Health"), ("Policy number", "SH-2026-48213"), ("Premium", "₹ 18,450"), ("Renewal date", "12 Mar 2027")]


def demo_policy(i: int) -> Image.Image:
    im = background()
    p = Pad(im)
    screen(p)
    p.text(72, 96, "Upload policy", "Bold", 30, INK, "ls")
    p.text(72, 126, "Insuraa reads the details for you", "Regular", 17, MUTED, "ls")
    # drop zone
    drop = phase(i, 6, 14)
    zone = (72, 152, 286, 404)
    p.rect(*zone, 18, fill=NAVY_TINT if drop < 1 else WHITE, outline=NAVY_SOFT, width=2)
    if drop < 1:
        p.text(179, 300, "Drop a PDF here", "Medium", 16, mix(MUTED, NAVY_TINT, drop), "mm")
    # the PDF card falls into the zone (appears only once the drop starts)
    if drop > 0:
        y = 110 + (196 - 110) * drop
        a = drop
        p.rect(126, y, 232, y + 132, 12, fill=WHITE, outline=mix(WHITE, LINE, a), width=1)
        p.rect(138, y + 14, 184, y + 34, 6, fill=mix(WHITE, (254, 226, 222), a))
        p.text(161, y + 24, "PDF", "Bold", 13, mix(WHITE, (180, 35, 24), a), "mm")
        for k in range(4):
            p.rect(138, y + 48 + k * 16, 220 - (k % 2) * 26, y + 56 + k * 16, 4, fill=mix(WHITE, LINE, a))
    if drop >= 1:
        p.text(179, 366, "policy.pdf", "Medium", 16, BODY, "mm")
    # reading + fields
    x0 = 310
    read = phase(i, 15, 24)
    done = i >= 25
    if i < 15:
        p.text(x0, 172, "Waiting for a policy", "SemiBold", 16, MUTED, "ls")
    elif not done:
        p.text(x0, 172, "Reading policy…", "SemiBold", 16, NAVY, "ls")
    else:
        p.chip(x0, 150, "Draft ready", GREEN_TEXT, GREEN_SOFT, check=True, size=14)
    p.rect(x0, 184, 596, 190, 3, fill=LINE)
    if read > 0:
        p.rect(x0, 184, x0 + (596 - x0) * read, 190, 3, fill=GREEN if done else NAVY)
    for k, (label, value) in enumerate(FIELDS):
        fy = 214 + k * 66
        shown = phase(i, 25 + k * 3, 28 + k * 3)
        p.text(x0, fy, label, "Medium", 14, MUTED, "ls")
        p.rect(x0, fy + 10, 596, fy + 48, 12, fill=mix(FAINT, WHITE, shown), outline=LINE, width=1)
        if shown <= 0:
            p.rect(x0 + 14, fy + 24, x0 + 120 - k * 10, fy + 34, 5, fill=LINE)
        else:
            p.text(x0 + 14, fy + 29, value, "SemiBold", 17, mix(WHITE, INK, shown), "lm")
            p.circle(574, fy + 29, 9, fill=mix(WHITE, GREEN, shown))
            p.line([(569, fy + 29), (572.5, fy + 32.5), (579, fy + 25.5)], WHITE, 2)
    return finish(im)


# ---------------------------------------------------------------- Renewals

RENEWALS = [("RM", "Rohan Mehta", "Health · Star Health", "10:30"), ("KS", "Kavya Shah", "Motor · ICICI Lombard", "11:15"), ("VD", "Vikram Desai", "Life · LIC", "14:00"), ("AN", "Anita Nair", "Health · Niva Bupa", "16:30")]


def demo_renewals(i: int) -> Image.Image:
    im = background()
    p = Pad(im)
    screen(p)
    p.text(72, 96, "Follow-ups", "Bold", 30, INK, "ls")
    w = p.chip(72, 108, "Today", NAVY, NAVY_TINT, size=14)
    p.chip(82 + w, 108, "4 pending" if i < 19 else "3 pending", AMBER_TEXT, AMBER_SOFT, size=14)
    focus = phase(i, 6, 10)
    sent = i >= 19
    for n, (ini, name, line, date) in enumerate(RENEWALS):
        y = 150 + n * 82
        if n == 0 and focus > 0:
            p.rect(56, y, 610, y + 72, 16, fill=mix(WHITE, NAVY_TINT, focus))
        p.avatar(92, y + 36, ini, NAVY_SOFT, NAVY_DARK)
        p.text(124, y + 27, name, "SemiBold", 18, INK, "lm")
        p.text(124, y + 50, line, "Regular", 14, MUTED, "lm")
        p.chip(356, y + 22, date, AMBER_TEXT if n < 2 else BODY, AMBER_SOFT if n < 2 else FAINT, size=14)
        if n == 0:
            if sent:
                p.chip(452, y + 22, "Completed", GREEN_TEXT, GREEN_SOFT, check=True, size=14)
            else:
                pressed = 16 <= i <= 18
                p.rect(446, y + 20, 598, y + 52, 16, fill=NAVY_DARK if pressed else NAVY)
                p.text(522, y + 36, "Mark completed", "SemiBold", 15, WHITE, "mm")
        if n < 3:
            p.line([(72, y + 78), (600, y + 78)], LINE, 1)
    # toast
    toast = phase(i, 20, 26) - phase(i, 40, 44)
    if toast > 0:
        ty = 640 - 96 * toast
        p.rect(96, ty, 524, ty + 56, 28, fill=NAVY_DARK)
        p.circle(128, ty + 28, 12, fill=GREEN)
        p.line([(122, ty + 28), (126.5, ty + 32.5), (134, ty + 23.5)], WHITE, 2)
        p.text(150, ty + 28, "Follow-up marked completed", "SemiBold", 16, WHITE, "lm")
    if i < 8:
        cx, cy = 340, 520
    elif i <= 15:
        f = phase(i, 8, 15)
        cx, cy = 340 + (504 - 340) * f, 520 + (186 - 520) * f
    else:
        f = phase(i, 24, 32)
        cx, cy = 504 + (600 - 504) * f, 186 + (330 - 186) * f
    p.cursor(cx, cy, 16 <= i <= 18)
    return finish(im)


# ---------------------------------------------------------------- Customer app

POLICIES = [("Health", "Star Health", "Active", True), ("Motor", "ICICI Lombard", "Renews 12 Mar", False), ("Life", "LIC", "Active", True), ("Home", "HDFC Ergo", "Active", True)]


def demo_customer(i: int) -> Image.Image:
    im = background()
    p = Pad(im)
    # phone
    px0, py0, px1 = 180, 46, 440
    p.rect(px0, py0, px1, 700, 40, fill=NAVY_DARK)
    sx0, sy0, sx1 = px0 + 10, py0 + 10, px1 - 10
    p.rect(sx0, sy0, sx1, 700, 31, fill=WHITE)
    p.rect(284, py0 + 18, 336, py0 + 26, 4, fill=NAVY_DARK)
    scroll = 150 * phase(i, 10, 22)
    top = sy0 + 34 - scroll
    # content (clipped to the screen by drawing on a layer)
    layer = Image.new("RGB", im.size, WHITE)
    q = Pad(layer)
    q.chip(sx0 + 18, top, "Shree Insurance", NAVY, NAVY_TINT, size=13)
    q.text(sx0 + 18, top + 62, "Hi Rohan", "Bold", 24, INK, "ls")
    q.text(sx0 + 18, top + 84, "Your policies", "Regular", 14, MUTED, "ls")
    tap = phase(i, 26, 30)
    for n, (kind, insurer, status, ok) in enumerate(POLICIES):
        y = top + 98 + n * 86
        hl = tap if n == 1 else 0
        q.rect(sx0 + 14, y, sx1 - 14, y + 74, 16, fill=mix(WHITE, NAVY_TINT, hl), outline=mix(LINE, NAVY_SOFT, hl), width=1)
        q.rect(sx0 + 26, y + 18, sx0 + 62, y + 54, 11, fill=GREEN_SOFT if ok else NAVY_TINT)
        q.text(sx0 + 44, y + 36, kind[0], "Bold", 16, GREEN_TEXT if ok else NAVY, "mm")
        q.text(sx0 + 74, y + 26, kind, "SemiBold", 17, INK, "lm")
        q.text(sx0 + 74, y + 50, insurer, "Regular", 13, MUTED, "lm")
        q.circle(sx1 - 32, y + 26, 6, fill=GREEN if ok else (232, 154, 28))
    q.text(sx0 + 18, top + 98 + 4 * 86 + 22, "Documents", "SemiBold", 16, INK, "ls")
    for n in range(2):
        y = top + 98 + 4 * 86 + 32 + n * 52
        q.rect(sx0 + 14, y, sx1 - 14, y + 44, 12, fill=FAINT)
        q.rect(sx0 + 26, y + 12, sx0 + 46, y + 32, 5, fill=(254, 226, 222))
        q.rect(sx0 + 58, y + 18, sx0 + 150 - n * 20, y + 26, 4, fill=LINE)
    smask = Image.new("L", im.size, 0)
    ImageDraw.Draw(smask).rounded_rectangle([sx0 * K, (sy0 + 30) * K, sx1 * K, 700 * K], radius=24 * K, fill=255)
    im.paste(layer, (0, 0), smask)
    p = Pad(im)
    if 26 <= i <= 32:
        cy = top + 98 + 86 + 37
        p.circle(310, cy, 10 + 24 * phase(i, 26, 32), fill=None, outline=mix(NAVY, WHITE, 0.5), width=2)
    return finish(im)


DEMOS = {
    "team": (demo_team, 44),
    "policy": (demo_policy, 46),
    "renewals": (demo_renewals, 46),
    "customer": (demo_customer, 40),
}


def save_demo(out_dir: Path, name: str):
    fn, n = DEMOS[name]
    frames = [fn(i) for i in range(n)]
    strip = Image.new("RGB", (SIZE, SIZE * 4))
    for j, f in enumerate((frames[0], frames[n // 3], frames[2 * n // 3], frames[-1])):
        strip.paste(f, (0, SIZE * j))
    pal = strip.quantize(colors=160, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    q = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    durations = [1400] + [85] * (n - 2) + [1800]
    q[0].save(out_dir / f"demo-{name}.gif", save_all=True, append_images=q[1:], duration=durations, loop=0, optimize=True, disposal=1)
    frames[0].save(out_dir / f"demo-{name}.png", optimize=True)
