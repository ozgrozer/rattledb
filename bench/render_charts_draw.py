# Rasterizer for bench/render_charts.mjs (called by it; not meant to be run directly): draws the 1600x900
# light-theme cards with Pillow.
# Reads a JSON spec on stdin: {"out": dir, "placeholder": bool, "sqlite_version": str, "cards": {...}}
import json, sys, os
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

SPEC = json.load(sys.stdin)
OUT = SPEC["out"]
PH = SPEC["placeholder"]
SQV = SPEC.get("sqlite_version", "3.55.0")
S = 2  # supersampling factor
W, H = 1600, 900
M = 68  # outer margin

SANS = "/usr/share/fonts/truetype/sand-box/google/Plus Jakarta Sans/PlusJakartaSans-VariableFont_wght.ttf"
MONO = "/usr/share/fonts/truetype/sand-box/google/Geist Mono/GeistMono-VariableFont_wght.ttf"
_fonts = {}

def font(size, weight=500, mono=False):
    key = (size, weight, mono)
    if key not in _fonts:
        f = ImageFont.truetype(MONO if mono else SANS, int(round(size * S)))
        f.set_variation_by_axes([weight])
        _fonts[key] = f
    return _fonts[key]

def hexrgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))

C = {
    "bg": "#F8F7F4",
    "ink": "#0F172A", "slate": "#475569", "muted": "#64748B", "faint": "#94A3B8",
    "border": "#E5E7EB", "line": "#EEF0F3",
    # RattleDB: warm amber / gold.  SQLite: clean neutral zinc gray.
    "rt_a": "#FBB024", "rt_b": "#E07C05", "rt_val": "#B45309",
    "rt_deep": "#D97706", "rt_text": "#92400E", "rt_tint": "#FEF3C7", "rt_edge": "#FDE68A",
    "sq_a": "#D4D4D8", "sq_b": "#A1A1AA", "sq_val": "#6B7280",
    "track": "#F3F3F1",
}

class Canvas:
    def __init__(self):
        self.img = self.background()

    def background(self):
        yy, xx = np.mgrid[0:H * S, 0:W * S].astype(np.float32)
        x = xx / S; y = yy / S
        base = np.zeros(x.shape + (3,), np.float32) + np.array(hexrgb(C["bg"]), np.float32)
        def wash(cx, cy, rx, ry, color, strength):
            d = np.sqrt(((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2)
            m = np.clip(1 - d, 0, 1) ** 1.8 * strength
            return m[..., None] * (np.array(hexrgb(color), np.float32) - base)
        base = base + wash(-60, -80, 900, 560, "#FDE68A", 0.50)     # soft amber, top-left
        base = base + wash(1660, -60, 860, 540, "#FED7AA", 0.40)    # soft peach, top-right
        base = base + wash(1500, 980, 820, 480, "#FDE9B8", 0.40)    # soft warm cream, bottom-right
        base = base + wash(80, 960, 760, 440, "#E7E5E4", 0.55)      # soft warm stone, bottom-left
        return Image.fromarray(np.clip(base, 0, 255).astype(np.uint8), "RGB").convert("RGBA")

    # ---- primitives (coordinates in 1600x900 space)
    def rrect(self, box, r, fill=None, outline=None, width=1):
        ov = Image.new("RGBA", self.img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(ov)
        d.rounded_rectangle([v * S for v in box], radius=r * S, fill=fill, outline=outline, width=max(1, int(round(width * S))))
        self.img.alpha_composite(ov)

    def gradient_rrect(self, box, r, c1, c2, vertical=False, diagonal=False):
        x0, y0, x1, y1 = [int(round(v * S)) for v in box]
        w, h = max(1, x1 - x0), max(1, y1 - y0)
        a = np.array(hexrgb(c1), np.float32); b = np.array(hexrgb(c2), np.float32)
        if diagonal:
            tx = np.linspace(0, 1, w, dtype=np.float32)[None, :]
            ty = np.linspace(0, 1, h, dtype=np.float32)[:, None]
            t = ((tx + ty) / 2)[..., None]
            g = a + (b - a) * t
        elif vertical:
            t = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
            g = np.repeat(a + (b - a) * t, w, axis=1)
        else:
            t = np.linspace(0, 1, w, dtype=np.float32)[None, :, None]
            g = np.repeat(a + (b - a) * t, h, axis=0)
        gi = Image.fromarray(g.astype(np.uint8), "RGB").convert("RGBA")
        mask = Image.new("L", (w, h), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], radius=r * S, fill=255)
        self.img.paste(gi, (x0, y0), mask)

    def shadow(self, box, r, blur=24, alpha=22, dy=10, color="#0F172A"):
        x0, y0, x1, y1 = [int(round(v * S)) for v in box]
        pad = int(blur * 3 * S)
        layer = Image.new("RGBA", (x1 - x0 + 2 * pad, y1 - y0 + 2 * pad), (0, 0, 0, 0))
        ImageDraw.Draw(layer).rounded_rectangle([pad, pad, pad + x1 - x0, pad + y1 - y0], radius=r * S, fill=hexrgb(color) + (alpha,))
        layer = layer.filter(ImageFilter.GaussianBlur(blur * S / 2))
        self.img.alpha_composite(layer, (x0 - pad, y0 - pad + int(dy * S)))

    def card(self, box, r=24, fill="#FFFFFF"):
        self.shadow(box, r, blur=30, alpha=16, dy=12)
        self.shadow(box, r, blur=4, alpha=10, dy=1)
        self.rrect(box, r, fill=hexrgb(fill) + (255,), outline=hexrgb(C["border"]) + (255,), width=1)

    def line(self, x0, y0, x1, y1, color, width=1):
        ov = Image.new("RGBA", self.img.size, (0, 0, 0, 0))
        ImageDraw.Draw(ov).line([x0 * S, y0 * S, x1 * S, y1 * S], fill=hexrgb(color) + (255,), width=max(1, int(round(width * S))))
        self.img.alpha_composite(ov)

    def circle(self, cx, cy, r, color):
        ov = Image.new("RGBA", self.img.size, (0, 0, 0, 0))
        ImageDraw.Draw(ov).ellipse([(cx - r) * S, (cy - r) * S, (cx + r) * S, (cy + r) * S], fill=hexrgb(color))
        self.img.alpha_composite(ov)

    def text(self, xy, s, size, weight=500, color="#0F172A", anchor="la", mono=False, spacing=0):
        d = ImageDraw.Draw(self.img)
        f = font(size, weight, mono)
        if spacing:
            x, y = xy[0] * S, xy[1] * S
            total = self.width(s, size, weight, mono, spacing)
            if anchor[0] == "r": x -= total * S
            elif anchor[0] == "m": x -= total * S / 2
            for ch in s:
                d.text((x, y), ch, font=f, fill=hexrgb(color), anchor="l" + anchor[1])
                x += f.getlength(ch) + spacing * S
            return total
        d.text((xy[0] * S, xy[1] * S), s, font=f, fill=hexrgb(color), anchor=anchor)
        return self.width(s, size, weight, mono)

    def width(self, s, size, weight=500, mono=False, spacing=0):
        f = font(size, weight, mono)
        return (f.getlength(s) + spacing * S * max(0, len(s) - 1)) / S

    def save(self, name):
        out = self.img.convert("RGB").resize((W, H), Image.LANCZOS)
        p = os.path.join(OUT, name)
        out.save(p, "PNG", optimize=True)
        return p

# ------------------------------------------------------------ shared pieces

def fmt_ops(x):
    if x is None: return "n/a"
    if x >= 1e6: return f"{x / 1e6:.2f}M/s"
    if x >= 1e5: return f"{round(x / 1e3)}K/s"
    if x >= 1e3: return f"{x / 1e3:.1f}K/s"
    if x >= 100: return f"{round(x)}/s"
    return f"{x:.1f}/s"

def pill_text(ratio):
    if ratio is None: return "n/a"
    t = f"{ratio:.2f}×"
    if ratio >= 1.005: return t + " faster"
    if ratio <= 0.995: return t + " slower"
    return "≈ equal"

def pill_style(ratio):
    # fill, text, border
    if ratio is None or 0.995 < ratio < 1.005:
        return ("#F1F5F9", "#475569", "#E2E8F0")
    if ratio >= 1.005:
        return (C["rt_tint"], C["rt_text"], C["rt_edge"])
    return ("#FFF1F2", "#BE123C", "#FECDD3")

def pill_width(cv, ratio, size):
    w = cv.width(pill_text(ratio), size, 700) + size * 1.5
    if PH and ratio is not None:
        es = size * 0.62
        w += cv.width("EXAMPLE", es, 700, spacing=es * 0.08) + es * 1.0 + size * 0.4
    return w

def draw_pill(cv, right, cy, ratio, size):
    txt = pill_text(ratio)
    fill, fg, border = pill_style(ratio)
    w = pill_width(cv, ratio, size)
    h = size * 1.9
    x0 = right - w
    cv.rrect([x0, cy - h / 2, right, cy + h / 2], h / 2, fill=hexrgb(fill) + (255,), outline=hexrgb(border) + (255,), width=1.25)
    cv.text((x0 + size * 0.75, cy + size * 0.04), txt, size, 700, fg, anchor="lm")
    if PH and ratio is not None:
        es = size * 0.62
        ew = cv.width("EXAMPLE", es, 700, spacing=es * 0.08) + es * 1.0
        ex1 = right - size * 0.45
        ex0 = ex1 - ew
        eh = es * 1.6
        cv.rrect([ex0, cy - eh / 2, ex1, cy + eh / 2], es * 0.4, fill=hexrgb("#FEF3C7") + (255,), outline=hexrgb("#FCD34D") + (255,), width=1)
        cv.text(((ex0 + ex1) / 2, cy + es * 0.03), "EXAMPLE", es, 700, "#B45309", anchor="mm", spacing=es * 0.08)
    return w

def badge(cv, right, top):
    if not PH:
        return 0
    label = "PLACEHOLDER DATA · PREVIEW"
    size = 21
    tw = cv.width(label, size, 800, spacing=size * 0.09)
    h = 50
    w = tw + 22 + 12 + 18 + 24
    x0 = right - w
    cv.shadow([x0, top, right, top + h], h / 2, blur=14, alpha=18, dy=4, color="#B45309")
    cv.rrect([x0, top, right, top + h], h / 2, fill=hexrgb("#FEF3C7") + (255,), outline=hexrgb("#FCD34D") + (255,), width=1.5)
    cv.circle(x0 + 22 + 6, top + h / 2, 6, "#D97706")
    cv.text((x0 + 22 + 12 + 18, top + h / 2 + 1), label, size, 800, "#B45309", anchor="lm", spacing=size * 0.09)
    return w

def kicker(cv, x, y):
    cv.gradient_rrect([x, y, x + 32, y + 32], 10, C["rt_deep"], C["rt_text"], diagonal=True)
    cv.text((x + 16, y + 17), "R", 18, 800, "#FFFFFF", anchor="mm")
    cv.text((x + 44, y + 17), "RATTLEDB", 18, 800, C["ink"], anchor="lm", spacing=18 * 0.14)
    wx = x + 44 + cv.width("RATTLEDB", 18, 800, spacing=18 * 0.14)
    cv.text((wx + 10, y + 17), "BENCHMARKS", 18, 600, C["muted"], anchor="lm", spacing=18 * 0.14)

def legend(cv, right, cy):
    items = [("SQLite " + SQV, C["sq_a"], C["sq_b"], False), ("RattleDB" + (" (example)" if PH else ""), C["rt_a"], C["rt_b"], True)]
    x = right
    for label, a, b, is_rt in items:
        tw = cv.width(label, 20, 700 if is_rt else 600)
        cv.text((x, cy), label, 20, 700 if is_rt else 600, C["ink"] if is_rt else C["sq_val"], anchor="rm")
        x -= tw + 10
        cv.gradient_rrect([x - 28, cy - 7, x, cy + 7], 7, a, b)
        x -= 28 + 28

SUM = SPEC.get("summary") or {}

def hero_text(geo):
    return "n/a" if geo is None else f"{geo:.1f}× faster"

def hero(cv, right, cy, geo, caption):
    """Title-area headline callout, right-aligned: [ caption ][ 13.1× faster ]. Returns its left edge."""
    txt = hero_text(geo)
    ps = 27
    pw = cv.width(txt, ps, 800) + 52
    ph = 58
    x0 = right - pw
    box = [x0, cy - ph / 2, right, cy + ph / 2]
    cv.shadow(box, ph / 2, blur=16, alpha=16, dy=5, color=C["rt_deep"])
    cv.rrect(box, ph / 2, fill=hexrgb(C["rt_tint"]) + (255,), outline=hexrgb("#FCD34D") + (255,), width=1.5)
    cv.text(((x0 + right) / 2, cy + 1), txt, ps, 800, C["rt_text"], anchor="mm")
    left = x0
    if caption:
        cw = cv.width(caption, 18, 600)
        cv.text((x0 - 18, cy + 1), caption, 18, 600, C["slate"], anchor="rm")
        left = x0 - 18 - cw
    if PH and geo is not None:
        es = 13
        ew = cv.width("EXAMPLE", es, 700, spacing=es * 0.08) + es * 1.1
        eh = es * 1.7
        ey = cy
        ex1 = left - 12
        cv.rrect([ex1 - ew, ey - eh / 2, ex1, ey + eh / 2], eh / 2, fill=hexrgb("#FFFFFF") + (255,), outline=hexrgb("#FCD34D") + (255,), width=1.25)
        cv.text((ex1 - ew / 2, ey + 0.5), "EXAMPLE", es, 700, "#B45309", anchor="mm", spacing=es * 0.08)
    return left

def overall_caption():
    o = SUM.get("overall") or {}
    if not o.get("pairs"):
        return "overall geomean"
    return f"overall geomean · {o['wins']}/{o['pairs']} wins"

def header(cv, title_parts, subtitle_parts, hero_spec=None, legend_on_top=True):
    kicker(cv, M, 44)
    x = M
    for txt, col, wt in title_parts:
        x += cv.text((x, 132), txt, 56, wt, col, anchor="ls")
    x = M
    for txt, col, wt in subtitle_parts:
        x += cv.text((x, 172), txt, 23, wt, col, anchor="ls")
    bw = badge(cv, W - M, 40)
    if legend_on_top:
        # legend moves up to the kicker row so the title row can hold the headline callout
        legend(cv, W - M - (bw + 28 if bw else 0), 60)
    if hero_spec:
        hero(cv, W - M, 124, *hero_spec)

def footer(cv):
    y = 856
    left = f"SQLite {SQV} · gcc -O3 -march=native · Prepared statements · Median of 3 runs · ops/sec, higher is faster"
    cv.text((M, y), left, 17, 500, C["muted"], anchor="lm")
    if PH:
        cv.text((W - M, y), "PLACEHOLDER DATA: RattleDB figures are examples, not measurements", 17, 700, "#B45309", anchor="rm")
    else:
        cv.text((W - M, y), "Speedup = RattleDB ÷ SQLite ops/sec", 17, 500, C["muted"], anchor="rm")

def hbar(cv, x, y, w_total, frac, h, c1, c2):
    cv.rrect([x, y, x + w_total, y + h], h / 2, fill=hexrgb(C["track"]) + (255,))
    if frac <= 0:
        return
    bw = max(h, w_total * frac)
    cv.gradient_rrect([x, y, x + bw, y + h], h / 2, c1, c2)

# ------------------------------------------------------------ card 1

def card1(spec):
    cv = Canvas()
    ov = (SUM.get("overall") or {}).get("geo")
    header(cv,
        [("RattleDB", C["rt_deep"], 800), ("  vs  ", C["faint"], 500), ("SQLite " + SQV, C["sq_val"], 800)],
        [("Core SQL Throughput (WAL NORMAL)", C["slate"], 500), ("   ·   ", C["faint"], 500),
         ("100K-row users table", C["ink"], 600), ("   ·   x86-64 Linux   ·   Higher is faster", C["slate"], 500)],
        hero_spec=(ov, overall_caption()))
    rows = spec["rows"]
    top, bottom = 206, 832
    cv.card([M, top, W - M, bottom], 26)
    n = len(rows)
    rh = (bottom - top) / n
    pill_size = 21
    pill_right = W - M - 32
    pw = max(pill_width(cv, r["ratio"], pill_size) for r in rows)
    val_right = pill_right - pw - 36
    val_w = 112
    track_x = 470
    track_w = val_right - val_w - 18 - track_x
    lab_x = M + 36
    for i, r in enumerate(rows):
        y0 = top + i * rh
        cy = y0 + rh / 2
        if i:
            cv.line(M + 28, y0, W - M - 28, y0, C["line"], 1)
        cv.text((lab_x, cy - 13), r["label"], 25, 700, C["ink"], anchor="lm")
        cv.text((lab_x, cy + 15), r["note"], 16, 500, C["muted"], anchor="lm", mono=True)
        mx = max(r["sqlite"] or 0, r["rattledb"] or 0) or 1
        bh = 18
        for j, (key, c1, c2, vc, wt) in enumerate([
            ("rattledb", C["rt_a"], C["rt_b"], C["rt_val"], 700),
            ("sqlite", C["sq_a"], C["sq_b"], C["sq_val"], 600)]):
            by = cy - bh - 3 + j * (bh + 6)
            v = r[key]
            hbar(cv, track_x, by, track_w, (v / mx) if v else 0, bh, c1, c2)
            cv.text((val_right, by + bh / 2 + 1), fmt_ops(v), 21, wt, vc, anchor="rm", mono=True)
        draw_pill(cv, pill_right, cy, r["ratio"], pill_size)
    footer(cv)
    return cv.save("x-card-1-overview.png")

# ------------------------------------------------------------ card 2

def card2(spec):
    cv = Canvas()
    ov = (SUM.get("overall") or {}).get("geo")
    header(cv,
        [("Durability Modes", C["ink"], 800)],
        [("RattleDB", C["rt_deep"], 700), (" vs SQLite " + SQV, C["sq_val"], 600), ("   ·   ", C["faint"], 500), (":memory:", C["ink"], 600), (" vs ", C["slate"], 500),
         ("WAL NORMAL", C["ink"], 600), (" vs ", C["slate"], 500), ("WAL FULL", C["ink"], 600),
         ("   ·   100K-row users table   ·   Higher is faster", C["slate"], 500)],
        hero_spec=(ov, overall_caption()))
    cols = spec["modes"]
    top, bottom = 206, 832
    gap = 24
    cw = (W - 2 * M - gap * 2) / 3
    ps = 16.5
    accents = [(C["rt_a"], C["rt_deep"])] * 3
    for ci, col in enumerate(cols):
        x0 = M + ci * (cw + gap)
        x1 = x0 + cw
        cv.card([x0, top, x1, bottom], 26)
        # accent dot + mode title + subtitle stacked cleanly
        cv.gradient_rrect([x0 + 30, top + 28, x0 + 42, top + 40], 6, *accents[ci])
        cv.text((x0 + 54, top + 35), col["title"], 28, 800, C["ink"], anchor="lm", mono=True)
        cv.text((x0 + 54, top + 62), col["desc"], 15, 500, C["muted"], anchor="lm")
        cv.line(x0 + 28, top + 82, x1 - 28, top + 82, C["line"], 1)
        items = col["items"]
        geo_h = 64
        iy = top + 82
        avail = bottom - geo_h - iy
        ih = avail / len(items)
        for k, it in enumerate(items):
            wy0 = iy + k * ih
            if k:
                cv.line(x0 + 28, wy0, x1 - 28, wy0, C["line"], 1)
            cv.text((x0 + 30, wy0 + 28), it["label"], 22, 700, C["ink"], anchor="lm")
            cv.text((x0 + 30, wy0 + 53), it["note"], 14, 500, C["muted"], anchor="lm", mono=True)
            draw_pill(cv, x1 - 26, wy0 + 38, it["ratio"], ps)
            mx = max(it["sqlite"] or 0, it["rattledb"] or 0) or 1
            bh = 13
            val_right = x1 - 28
            bx = x0 + 30
            tw = val_right - 96 - 14 - bx
            for j, (key, c1, c2, vc, wt) in enumerate([
                ("rattledb", C["rt_a"], C["rt_b"], C["rt_val"], 700),
                ("sqlite", C["sq_a"], C["sq_b"], C["sq_val"], 600)]):
                by = wy0 + 72 + j * (bh + 6)
                v = it[key]
                hbar(cv, bx, by, tw, (v / mx) if v else 0, bh, c1, c2)
                cv.text((val_right, by + bh / 2 + 1), fmt_ops(v), 18, wt, vc, anchor="rm", mono=True)
        gy = bottom - geo_h
        cv.rrect([x0 + 1, gy, x1 - 1, bottom - 1], 0, fill=None)
        # tinted geomean strip
        strip = [x0 + 14, gy + 4, x1 - 14, bottom - 14]
        cv.rrect(strip, 16, fill=hexrgb("#FFFBEB") + (255,), outline=hexrgb(C["rt_edge"]) + (255,), width=1)
        cv.text((x0 + 30, gy + 24), "Geomean speedup", 17, 700, C["slate"], anchor="lm")
        cv.text((x0 + 30, gy + 44), "across these 4 workloads", 13.5, 500, C["muted"], anchor="lm")
        draw_pill(cv, x1 - 26, gy + 34, col["geo"], ps)
    footer(cv)
    return cv.save("x-card-2-modes.png")

# ------------------------------------------------------------ card 3

def wrap(cv, text, size, weight, max_w):
    words = text.split(" ")
    lines, cur = [], ""
    for w in words:
        t = (cur + " " + w).strip()
        if cv.width(t.replace("`", ""), size, weight) <= max_w or not cur:
            cur = t
        else:
            lines.append(cur); cur = w
    if cur: lines.append(cur)
    return lines

def rich_line(cv, x, y, line, size, weight, color):
    parts = line.split("`")
    for i, p in enumerate(parts):
        if not p: continue
        if i % 2 == 1:
            cs = size * 0.88
            w = cv.width(p, cs, 500, mono=True)
            cv.rrect([x - 1, y - cs * 0.82, x + w + 11, y + cs * 0.4], 6, fill=hexrgb("#FFFBEB") + (255,), outline=hexrgb(C["rt_edge"]) + (255,), width=1)
            cv.text((x + 5, y), p, cs, 500, C["rt_text"], anchor="ls", mono=True)
            x += w + 14
        else:
            x += cv.text((x, y), p, size, weight, color, anchor="ls")
    return x

PASTEL = [
    ("#FEF3C7", "#B45309", "#FDE68A"),
] * 5

def icon_badge(cv, x, y, size, idx, label):
    fill, fg, border = PASTEL[idx]
    cv.rrect([x, y, x + size, y + size], size * 0.3, fill=hexrgb(fill) + (255,), outline=hexrgb(border) + (255,), width=1.25)
    cv.text((x + size / 2, y + size / 2 + 1), label, size * 0.4, 700, fg, anchor="mm", mono=True)

def tag(cv, x, cy, t, idx=None):
    tww = cv.width(t, 16, 600, mono=True) + 22
    if idx is None:
        fill, fg, border = "#F8FAFC", C["slate"], "#E2E8F0"
    else:
        fill, fg, border = PASTEL[idx]
    cv.rrect([x, cy - 16, x + tww, cy + 16], 8, fill=hexrgb(fill) + (255,), outline=hexrgb(border) + (255,), width=1)
    cv.text((x + tww / 2, cy + 1), t, 16, 600, fg, anchor="mm", mono=True)
    return tww

def card3(spec):
    cv = Canvas()
    kicker(cv, M, 44)
    x = M
    x += cv.text((x, 132), "Inside ", 56, 800, C["ink"], anchor="ls")
    cv.text((x, 132), "RattleDB", 56, 800, C["rt_deep"], anchor="ls")
    badge(cv, W - M, 40)
    hero(cv, W - M, 124, (SUM.get("overall") or {}).get("geo"), overall_caption())
    x = M
    for txt, col, wt in [("Formally verified embedded SQL", C["slate"], 500), ("   ·   written in ", C["slate"], 500),
                         ("Anthropic’s Rattle", C["ink"], 600), ("   ·   compared against ", C["slate"], 500),
                         ("SQLite " + SQV, C["ink"], 600)]:
        x += cv.text((x, 172), txt, 23, wt, col, anchor="ls")
    feats = spec["features"]
    top = 204
    gap = 18
    fw = (W - 2 * M - gap) / 2
    fh = 228
    for i, f in enumerate(feats[:4]):
        x0 = M + (i % 2) * (fw + gap)
        y0 = top + (i // 2) * (fh + gap)
        cv.card([x0, y0, x0 + fw, y0 + fh], 24)
        icon_badge(cv, x0 + 30, y0 + 26, 56, i, f["n"])
        tx = x0 + 108
        maxw = fw - 108 - 28
        cv.text((tx, y0 + 52), f["title"], 28, 800, C["ink"], anchor="lm")
        for k, ln in enumerate(wrap(cv, f["desc"], 19, 500, maxw)):
            rich_line(cv, tx, y0 + 90 + k * 25.5, ln, 19, 500, C["slate"])
        xx = tx
        for t in f["tags"]:
            xx += tag(cv, xx, y0 + fh - 30, t, i) + 10
    wy0 = top + 2 * (fh + gap)
    wy1 = 828
    f = feats[4]
    cv.card([M, wy0, W - M, wy1], 24)
    hgt = wy1 - wy0
    icon_badge(cv, M + 32, wy0 + hgt / 2 - 30, 60, 4, f["n"])
    tx = M + 116
    cv.text((tx, wy0 + hgt / 2 - 24), f["title"], 30, 800, C["ink"], anchor="lm")
    for k, ln in enumerate(wrap(cv, f["desc"], 20.5, 500, W - 2 * M - 116 - 32 - 380)):
        rich_line(cv, tx, wy0 + hgt / 2 + 12 + k * 29, ln, 20.5, 500, C["slate"])
    tags = f["tags"]
    tw = [cv.width(t, 16, 600, mono=True) + 22 for t in tags]
    xx = W - M - 32 - sum(tw) - 10 * (len(tags) - 1)
    for t in tags:
        xx += tag(cv, xx, wy0 + hgt / 2, t, 4) + 10
    # bottom strip
    y = 862
    parts = ["Open source", "Built for x86-64 Linux", "rattle-lang"]
    widths = [cv.width(p, 20, 600) for p in parts]
    total = sum(widths) + (len(parts) - 1) * 64
    x = W / 2 - total / 2
    for i, p in enumerate(parts):
        cv.text((x, y), p, 20, 600, C["slate"], anchor="lm", spacing=0.4)
        x += widths[i]
        if i < len(parts) - 1:
            cv.circle(x + 32, y, 3.5, C["rt_a"])
            x += 64
    return cv.save("x-card-3-stack.png")


# ------------------------------------------------------------ card 4

def fp_mb_bytes(b):
    return f"{b / (1024 * 1024):.2f} MB"

def fp_mb_kb(kb):
    return f"{kb / 1024:.1f} MB"

def outcome_pill(cv, right, cy, a, b, kind, size=16):
    """Pill comparing RattleDB value a with SQLite value b (lower is better).
    Amber when RattleDB is lower, neutral gray when SQLite is lower. Returns width."""
    if not a or not b:
        txt, fill, fg, border = "n/a", "#F1F5F9", "#475569", "#E2E8F0"
    else:
        rt_better = a <= b
        ratio = b / a if rt_better else a / b
        txt = f"{'RattleDB' if rt_better else 'SQLite'} {ratio:.2f}× {kind}"
        if rt_better:
            fill, fg, border = C["rt_tint"], C["rt_text"], C["rt_edge"]
        else:
            fill, fg, border = "#F4F4F5", "#52525B", "#E4E4E7"
    w = cv.width(txt, size, 700) + size * 1.4
    h = size * 1.85
    x0 = right - w
    cv.rrect([x0, cy - h / 2, right, cy + h / 2], h / 2, fill=hexrgb(fill) + (255,), outline=hexrgb(border) + (255,), width=1.25)
    cv.text(((x0 + right) / 2, cy + size * 0.04), txt, size, 700, fg, anchor="mm")
    return w

def fp_bars(cv, x, y, w, rt, sq, fmt, bh=18, gap=7):
    """RattleDB bar above SQLite bar, scaled to the larger value; values right-aligned at x + w."""
    mx = max(rt or 0, sq or 0) or 1
    vw = max(cv.width(fmt(v), 18, 700, mono=True) for v in (rt or 0, sq or 0)) if fmt else 80
    tw = w - vw - 14
    for j, (v, c1, c2, vc, wt) in enumerate([
        (rt, C["rt_a"], C["rt_b"], C["rt_val"], 700),
        (sq, C["sq_a"], C["sq_b"], C["sq_val"], 600)]):
        by = y + j * (bh + gap)
        hbar(cv, x, by, tw, (v / mx) if v else 0, bh, c1, c2)
        cv.text((x + w, by + bh / 2 + 1), fmt(v) if v else "n/a", 18, wt, vc, anchor="rm", mono=True)
    return 2 * bh + gap

def fp_heading(cv, x, y, title, sub):
    cv.text((x, y), title, 25, 800, C["ink"], anchor="lm")
    cv.text((x, y + 28), sub, 15.5, 500, C["muted"], anchor="lm")

def card4(fp):
    cv = Canvas()
    ov = (SUM.get("overall") or {}).get("geo")
    header(cv,
        [("RattleDB", C["rt_deep"], 800), ("  vs  ", C["faint"], 500), ("SQLite " + SQV, C["sq_val"], 800)],
        [("Footprint", C["slate"], 500), ("   ·   ", C["faint"], 500),
         ("binary size, memory & on-disk size", C["ink"], 600), ("   ·   x86-64 Linux   ·   Lower is better", C["slate"], 500)],
        hero_spec=(ov, overall_caption()))

    top, bottom = 206, 832
    gap = 22
    cw = (W - 2 * M - 2 * gap) / 3
    cols = [(M + i * (cw + gap), M + i * (cw + gap) + cw) for i in range(3)]
    pad = 26
    bs = fp["binary_sizes"]

    # ---------------- left: binary size
    x0, x1 = cols[0]
    cv.card([x0, top, x1, bottom], 24)
    L, R = x0 + pad, x1 - pad
    fp_heading(cv, L, top + 38, "Binary Size", "CLI executable, statically linked")
    rt = bs["rattledb_proved"]["unstripped_bytes"]
    sq = bs["sqlite_cli_static"]["unstripped_bytes"]
    y = top + 104
    cv.text((L, y), "Static CLI binary", 19, 700, C["ink"], anchor="lm")
    outcome_pill(cv, R, y, rt, sq, "smaller", 15.5)
    cv.text((L, y + 25), "proved RattleDB vs sqlite3 shell", 14.5, 500, C["muted"], anchor="lm")
    fp_bars(cv, L, y + 48, R - L, rt, sq, fp_mb_bytes, bh=22, gap=8)

    cv.line(L, top + 262, R, top + 262, C["line"], 1)
    cv.text((L, top + 292), "Other builds (reference)", 17, 700, C["slate"], anchor="lm")
    refs = [
        ("RattleDB fast build (-O3)", bs["rattledb_fast"]["unstripped_bytes"], True),
        ("SQLite " + SQV + " dynamic shell", bs["sqlite_cli_dynamic"]["unstripped_bytes"], False),
        ("SQLite benchmark driver", bs["sqlite_bench"]["unstripped_bytes"], False),
    ]
    yy = top + 328
    for label, v, is_rt in refs:
        cv.circle(L + 5, yy, 5, C["rt_b"] if is_rt else C["sq_b"])
        cv.text((L + 18, yy), label, 16, 600 if is_rt else 500, C["ink"] if is_rt else C["slate"], anchor="lm")
        cv.text((R, yy), fp_mb_bytes(v), 16, 600, C["rt_val"] if is_rt else C["sq_val"], anchor="rm", mono=True)
        yy += 34
    cv.line(L, top + 440, R, top + 440, C["line"], 1)
    cv.text((L, top + 470), "Stripped sizes", 17, 700, C["slate"], anchor="lm")
    rts, sqs = bs["rattledb_proved"]["stripped_bytes"], bs["sqlite_cli_static"]["stripped_bytes"]
    cv.text((L, top + 500), f"RattleDB {fp_mb_bytes(rts)}   ·   SQLite {fp_mb_bytes(sqs)}", 16, 500, C["slate"], anchor="lm")
    rs = sqs / rts
    cv.text((L, top + 526), f"Static SQLite shell is {rs:.2f}× larger after strip" if rs >= 1 else f"RattleDB is {1 / rs:.2f}× larger after strip", 15, 500, C["muted"], anchor="lm")
    cv.text((L, bottom - 34), "MB = MiB (1,048,576 bytes) · unstripped unless noted", 13.5, 500, C["faint"], anchor="lm")

    # ---------------- middle: peak memory
    x0, x1 = cols[1]
    cv.card([x0, top, x1, bottom], 24)
    L, R = x0 + pad, x1 - pad
    fp_heading(cv, L, top + 38, "Peak Memory (100K rows)", "peak RSS of the full benchmark, median of 5 runs")
    modes = fp["peak_rss_100k_benchmark"]["modes"]
    y = top + 104
    for mode, label in [("memory", ":memory:"), ("wal_normal", "WAL NORMAL"), ("wal_full", "WAL FULL")]:
        m = modes[mode]
        rtk, sqk = m["rattledb_median_kb"], m["sqlite_median_kb"]
        cv.text((L, y), label, 19, 700, C["ink"], anchor="lm")
        outcome_pill(cv, R, y, rtk, sqk, "smaller", 15.5)
        fp_bars(cv, L, y + 22, R - L, rtk, sqk, fp_mb_kb, bh=17, gap=7)
        y += 124
    cv.line(L, top + 462, R, top + 462, C["line"], 1)
    sr = fp.get("startup_rss_select_1") or {}
    idle = fp.get("idle_http_server_rss") or {}
    cv.text((L, top + 492), "Startup & idle server RSS", 17, 700, C["slate"], anchor="lm")
    ny = top + 524
    if sr.get("rattledb_proved") and sr.get("sqlite_cli_static"):
        cv.text((L, ny), "Startup, SELECT 1 (peak RSS)", 15.5, 500, C["slate"], anchor="lm")
        cv.text((R, ny), f"{fp_mb_kb(sr['rattledb_proved']['median_kb'])}  ·  {fp_mb_kb(sr['sqlite_cli_static']['median_kb'])}", 15.5, 600, C["ink"], anchor="rm", mono=True)
        ny += 28
    if idle.get("memory") and idle.get("file"):
        cv.text((L, ny), "Idle rattledb --serve, :memory:", 15.5, 500, C["slate"], anchor="lm")
        cv.text((R, ny), fp_mb_kb(idle["memory"]["median_kb"]), 15.5, 600, C["rt_val"], anchor="rm", mono=True)
        ny += 28
        cv.text((L, ny), "Idle rattledb --serve, file", 15.5, 500, C["slate"], anchor="lm")
        cv.text((R, ny), fp_mb_kb(idle["file"]["median_kb"]), 15.5, 600, C["rt_val"], anchor="rm", mono=True)

    # ---------------- right: on-disk + cold startup
    x0, x1 = cols[2]
    cv.card([x0, top, x1, bottom], 24)
    L, R = x0 + pad, x1 - pad
    fp_heading(cv, L, top + 38, "On-Disk Database Size", "100K users rows, WAL NORMAL, checkpointed")
    od = fp["on_disk_100k_users"]
    rtb, sqb = od["rattledb"]["total_bytes"], od["sqlite"]["total_bytes"]
    y = top + 104
    cv.text((L, y), "Database file", 19, 700, C["ink"], anchor="lm")
    outcome_pill(cv, R, y, rtb, sqb, "smaller", 15.5)
    fp_bars(cv, L, y + 24, R - L, rtb, sqb, fp_mb_bytes, bh=22, gap=8)
    rows = od.get("rows", 100000)
    cv.text((L, y + 104), "Bytes per row", 16, 600, C["slate"], anchor="lm")
    cv.text((R, y + 104), f"{rtb / rows:.1f} B  ·  {sqb / rows:.1f} B", 16, 600, C["ink"], anchor="rm", mono=True)
    # small legend dots before the bytes-per-row values
    vw = cv.width(f"{rtb / rows:.1f} B  ·  {sqb / rows:.1f} B", 16, 600, mono=True)
    cv.text((R - vw, y + 130), "RattleDB", 13.5, 600, C["rt_val"], anchor="lm")
    cv.text((R, y + 130), "SQLite", 13.5, 600, C["sq_val"], anchor="rm")

    cv.line(L, top + 352, R, top + 352, C["line"], 1)
    fp_heading(cv, L, top + 390, "Cold Startup", "one-shot SELECT 1, median of 31 pinned runs")
    cs = fp["cold_startup"]
    rtc, sqc = cs["rattledb_proved"]["median_ms"], cs["sqlite_cli_static"]["median_ms"]
    y = top + 452
    cv.text((L, y), "Process start to exit", 19, 700, C["ink"], anchor="lm")
    outcome_pill(cv, R, y, rtc, sqc, "faster", 15.5)
    fp_bars(cv, L, y + 24, R - L, rtc, sqc, lambda v: f"{v:.2f} ms", bh=22, gap=8)
    cv.text((L, bottom - 34), "MB = MiB (1,048,576 bytes)", 13.5, 500, C["faint"], anchor="lm")

    fy = 856
    cv.text((M, fy), f"SQLite {SQV} · gcc -O3 -march=native · Peak RSS via wait4 · Median of pinned runs on one CPU core", 17, 500, C["muted"], anchor="lm")
    cv.text((W - M, fy), "Lower is better for size, memory and startup", 17, 500, C["muted"], anchor="rm")
    return cv.save("x-card-4-footprint.png")

os.makedirs(OUT, exist_ok=True)
written = [card1(SPEC["cards"]["card1"]), card2(SPEC["cards"]["card2"]), card3(SPEC["cards"]["card3"])]
if SPEC["cards"].get("card4"):
    written.append(card4(SPEC["cards"]["card4"]))
for p in written:
    im = Image.open(p)
    print(f"wrote {p} ({im.size[0]}x{im.size[1]})" + ("  [PLACEHOLDER DATA]" if PH and "stack" not in p else ""))
