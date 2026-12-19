# Rasterizer for bench/render_charts.mjs (called by it; not meant to be run directly): draws the three 1600x900 cards with Pillow.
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

INTER = "/usr/share/fonts/truetype/sand-box/google/Inter/Inter-VariableFont_opsz,wght.ttf"
MONO = "/usr/share/fonts/truetype/sand-box/google/JetBrains Mono/JetBrainsMono-VariableFont_wght.ttf"
_fonts = {}

def font(size, weight=500, mono=False):
    key = (size, weight, mono)
    if key not in _fonts:
        f = ImageFont.truetype(MONO if mono else INTER, int(round(size * S)))
        if mono:
            f.set_variation_by_axes([weight])
        else:
            f.set_variation_by_axes([min(32, max(14, size)), weight])
        _fonts[key] = f
    return _fonts[key]

def hexrgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))

C = {
    "text": "#f8fafc", "text2": "#e2e8f0", "muted": "#a9b7cb", "muted2": "#8b9bb3",
    "cyan": "#67e8f9", "rt_a": "#10b981", "rt_b": "#22d3ee", "sq_a": "#6366f1", "sq_b": "#94a3b8",
    "rt_val": "#a7f3d0", "sq_val": "#c7d2fe", "rt_who": "#5eead4", "sq_who": "#a5b4fc",
    "amber": "#fbbf24", "amber2": "#f59e0b", "amber_hi": "#fcd34d",
}

class Canvas:
    def __init__(self):
        self.img = self.background()

    def background(self):
        yy, xx = np.mgrid[0:H * S, 0:W * S].astype(np.float32)
        x = xx / S; y = yy / S
        t = (x / W * 0.45 + y / H * 0.55)[..., None]
        a = np.array(hexrgb("#070b14"), np.float32); b = np.array(hexrgb("#0b1220"), np.float32); c = np.array(hexrgb("#070a12"), np.float32)
        base = np.where(t < 0.55, a + (b - a) * (t / 0.55), b + (c - b) * ((t - 0.55) / 0.45))
        def glow(cx, cy, rx, ry, color, strength):
            d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2
            m = np.clip(1 - np.sqrt(d), 0, 1) ** 1.6 * strength
            return m[..., None] * (np.array(hexrgb(color), np.float32) - base)
        base = base + glow(130, -90, 1100, 620, "#22d3ee", 0.13)
        base = base + glow(1600, 0, 1000, 600, "#6366f1", 0.16)
        base = base + glow(960, 1030, 900, 500, "#10b981", 0.10)
        # faint grid, fading toward edges
        gx = ((np.arange(W * S) % (40 * S)) < S).astype(np.float32)[None, :]
        gy = ((np.arange(H * S) % (40 * S)) < S).astype(np.float32)[:, None]
        grid = np.clip(gx + gy, 0, 1)
        fade = np.clip(1 - np.sqrt(((x - 800) / 1000) ** 2 + ((y - 450) / 620) ** 2), 0, 1)
        fade = np.clip((fade - 0.15) / 0.7, 0, 1)
        base = base + (grid * fade * 0.045)[..., None] * (np.array(hexrgb("#94a3b8"), np.float32) - base)
        return Image.fromarray(np.clip(base, 0, 255).astype(np.uint8), "RGB").convert("RGBA")

    # ---- primitives (coordinates in 1600x900 space)
    def rrect(self, box, r, fill=None, outline=None, width=1):
        ov = Image.new("RGBA", self.img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(ov)
        d.rounded_rectangle([v * S for v in box], radius=r * S, fill=fill, outline=outline, width=max(1, int(round(width * S))))
        self.img.alpha_composite(ov)

    def gradient_rrect(self, box, r, c1, c2, alpha=255, vertical=False):
        x0, y0, x1, y1 = [int(round(v * S)) for v in box]
        w, h = max(1, x1 - x0), max(1, y1 - y0)
        a = np.array(hexrgb(c1), np.float32); b = np.array(hexrgb(c2), np.float32)
        if vertical:
            t = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
            g = a + (b - a) * t
            g = np.repeat(g, w, axis=1)
        else:
            t = np.linspace(0, 1, w, dtype=np.float32)[None, :, None]
            g = a + (b - a) * t
            g = np.repeat(g, h, axis=0)
        gi = Image.fromarray(g.astype(np.uint8), "RGB").convert("RGBA")
        mask = Image.new("L", (w, h), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], radius=r * S, fill=alpha)
        self.img.paste(gi, (x0, y0), mask)

    def glow_rrect(self, box, r, color, blur=14, alpha=90):
        x0, y0, x1, y1 = [int(round(v * S)) for v in box]
        pad = int(blur * 3 * S)
        layer = Image.new("RGBA", (x1 - x0 + 2 * pad, y1 - y0 + 2 * pad), (0, 0, 0, 0))
        ImageDraw.Draw(layer).rounded_rectangle([pad, pad, pad + x1 - x0, pad + y1 - y0], radius=r * S, fill=hexrgb(color) + (alpha,))
        layer = layer.filter(ImageFilter.GaussianBlur(blur * S / 2))
        self.img.alpha_composite(layer, (x0 - pad, y0 - pad))

    def line(self, x0, y0, x1, y1, color, width=1, alpha=255):
        ov = Image.new("RGBA", self.img.size, (0, 0, 0, 0))
        ImageDraw.Draw(ov).line([x0 * S, y0 * S, x1 * S, y1 * S], fill=hexrgb(color) + (alpha,), width=max(1, int(round(width * S))))
        self.img.alpha_composite(ov)

    def circle(self, cx, cy, r, color):
        ov = Image.new("RGBA", self.img.size, (0, 0, 0, 0))
        ImageDraw.Draw(ov).ellipse([(cx - r) * S, (cy - r) * S, (cx + r) * S, (cy + r) * S], fill=hexrgb(color))
        self.img.alpha_composite(ov)

    def text(self, xy, s, size, weight=500, color="#ffffff", anchor="la", mono=False, spacing=0):
        d = ImageDraw.Draw(self.img)
        f = font(size, weight, mono)
        if spacing:
            # manual letter spacing
            x, y = xy[0] * S, xy[1] * S
            total = self.width(s, size, weight, mono, spacing)
            if anchor[0] == "r": x -= total * S
            elif anchor[0] == "m": x -= total * S / 2
            for ch in s:
                d.text((x, y), ch, font=f, fill=hexrgb(color), anchor="l" + anchor[1])
                x += (f.getlength(ch) + spacing * S)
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

def pill_colors(ratio):
    if ratio is None or 0.995 < ratio < 1.005:
        return ("#cbd5e1", "#94a3b8", 30, 90)
    if ratio >= 1.005:
        return ("#6ee7b7", "#34d399", 36, 115)
    return ("#fda4af", "#fb7185", 30, 115)

def pill_width(cv, ratio, size):
    txt = pill_text(ratio)
    w = cv.width(txt, size, 800) + size * 1.45
    if PH and ratio is not None:
        es = size * 0.6
        w += cv.width("EXAMPLE", es, 800, spacing=es * 0.08) + es * 1.0 + size * 0.36
    return w

def draw_pill(cv, right, cy, ratio, size):
    """Draw a speedup pill whose right edge is at `right`, vertically centered at cy."""
    txt = pill_text(ratio)
    fg, border, fa, ba = pill_colors(ratio)
    w = pill_width(cv, ratio, size)
    h = size * 1.95
    x0 = right - w
    cv.rrect([x0, cy - h / 2, right, cy + h / 2], h / 2, fill=hexrgb(border) + (fa,), outline=hexrgb(border) + (ba,), width=1.5)
    tx = x0 + size * 0.72
    cv.text((tx, cy + size * 0.04), txt, size, 800, fg, anchor="lm")
    if PH and ratio is not None:
        es = size * 0.6
        ew = cv.width("EXAMPLE", es, 800, spacing=es * 0.08) + es * 1.0
        ex1 = right - size * 0.5
        ex0 = ex1 - ew
        eh = es * 1.55
        cv.rrect([ex0, cy - eh / 2, ex1, cy + eh / 2], es * 0.35, fill=hexrgb("#fbbf24") + (255,))
        cv.text(((ex0 + ex1) / 2, cy + es * 0.03), "EXAMPLE", es, 800, "#1c1203", anchor="mm", spacing=es * 0.08)
    return w

def badge(cv, right, top):
    if not PH:
        return
    label = "PLACEHOLDER DATA · PREVIEW"
    size = 24
    tw = cv.width(label, size, 800, spacing=size * 0.08)
    w = tw + 24 + 14 + 22 + 24
    h = 56
    x0 = right - w
    cv.glow_rrect([x0, top, right, top + h], h / 2, "#f59e0b", blur=18, alpha=80)
    cv.rrect([x0 - 3, top - 3, right + 3, top + h + 3], h / 2 + 3, outline=hexrgb("#fbbf24") + (64,), width=3)
    cv.gradient_rrect([x0, top, right, top + h], h / 2, C["amber_hi"], C["amber2"])
    cv.circle(x0 + 24 + 7, top + h / 2, 7, "#7c2d12")
    cv.text((x0 + 24 + 14 + 22, top + h / 2 + 1), label, size, 800, "#1c1203", anchor="lm", spacing=size * 0.08)

def kicker(cv, x, y):
    cv.gradient_rrect([x, y, x + 30, y + 30], 9, "#34d399", "#22d3ee", vertical=True)
    cv.text((x + 15, y + 16), "R", 18, 800, "#04121a", anchor="mm")
    cv.text((x + 42, y + 16), "RATTLEDB BENCHMARKS", 19, 600, C["cyan"], anchor="lm", spacing=19 * 0.16)

def legend(cv, right, cy):
    items = [("SQLite " + SQV, C["sq_a"], C["sq_b"]), ("RattleDB" + (" (example)" if PH else ""), C["rt_a"], C["rt_b"])]
    x = right
    for label, a, b in items:
        tw = cv.width(label, 21, 600)
        cv.text((x, cy), label, 21, 600, "#cbd5e1", anchor="rm")
        x -= tw + 10
        cv.gradient_rrect([x - 26, cy - 7, x, cy + 7], 5, a, b)
        x -= 26 + 28

def footer(cv, y=846):
    cv.line(56, y, 1544, y, "#94a3b8", 1, 42)
    left = f"SQLite {SQV} · gcc -O3 -march=native · Prepared statements · Median of 3 runs · ops/sec, higher is faster"
    if PH:
        cv.text((56, y + 17), left, 17, 500, C["muted2"], anchor="lm")
        cv.text((56, y + 39), "PLACEHOLDER DATA: RattleDB figures are examples, not measurements — pending final compiler build & benchmark", 17, 700, C["amber"], anchor="lm")
    else:
        cv.text((56, y + 26), left, 17.5, 500, C["muted2"], anchor="lm")
        cv.text((1544, y + 26), "Speedup = RattleDB ÷ SQLite ops/sec", 17.5, 500, C["muted2"], anchor="rm")

def header_common(cv, title_parts, subtitle_parts):
    kicker(cv, 56, 40)
    x = 56
    for txt, col, wt in title_parts:
        x += cv.text((x, 118), txt, 52, wt, col, anchor="ls")
    x = 56
    for txt, col, wt in subtitle_parts:
        x += cv.text((x, 156), txt, 23, wt, col, anchor="ls")
    badge(cv, 1544, 38)
    legend(cv, 1544, 124 if PH else 118)

def panel(cv, box, r=16, top="#1e293b", bot="#0f172a", a_top=140, a_bot=90, border=26):
    cv.gradient_rrect(box, r, top, bot, vertical=True)
    # tint down alpha by overlaying background? Use translucent overlay instead:

def translucent_panel(cv, box, r, c_top, c_bot, a_top, a_bot, border_alpha=26, border="#94a3b8"):
    x0, y0, x1, y1 = [int(round(v * S)) for v in box]
    w, h = x1 - x0, y1 - y0
    a = np.array(hexrgb(c_top), np.float32); b = np.array(hexrgb(c_bot), np.float32)
    t = np.linspace(0, 1, h, dtype=np.float32)[:, None]
    rgb = a + (b - a) * t
    al = (a_top + (a_bot - a_top) * t)
    arr = np.concatenate([np.repeat(rgb, w, axis=0).reshape(h, w, 3), np.repeat(al, w, axis=0).reshape(h, w, 1)], axis=2)
    gi = Image.fromarray(arr.astype(np.uint8), "RGBA")
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], radius=r * S, fill=255)
    gi.putalpha(Image.fromarray((np.asarray(gi.getchannel("A"), np.float32) * np.asarray(mask, np.float32) / 255).astype(np.uint8)))
    cv.img.alpha_composite(gi, (x0, y0))
    cv.rrect(box, r, outline=hexrgb(border) + (border_alpha,), width=1)

def hbar(cv, x, y, w_total, frac, h, c1, c2, glow=False):
    cv.rrect([x, y, x + w_total, y + h], h * 0.35, fill=hexrgb("#94a3b8") + (20,))
    bw = max(h * 0.7, w_total * frac)
    if glow:
        cv.glow_rrect([x, y, x + bw, y + h], h * 0.35, "#22d3ee", blur=9, alpha=70)
    cv.gradient_rrect([x, y, x + bw, y + h], h * 0.35, c1, c2)

# ------------------------------------------------------------ card 1

def card1(spec):
    cv = Canvas()
    header_common(cv,
        [("RattleDB", C["text"], 800), ("  vs  ", "#94a3b8", 600), ("SQLite " + SQV, "#c7d2fe", 800)],
        [("Core SQL Throughput (WAL NORMAL)", C["muted"], 500), ("  ·  ", "#64748b", 500),
         ("100K-row users table", C["text2"], 600), ("  ·  x86-64 Linux  ·  Higher is faster", C["muted"], 500)])
    rows = spec["rows"]
    top, bottom = 186, 828
    gap = 8
    rh = (bottom - top - gap * (len(rows) - 1)) / len(rows)
    pill_right = 1526
    pill_size = 22
    pw = max(pill_width(cv, r["ratio"], pill_size) for r in rows)
    sp_left = pill_right - pw
    lab_x = 78
    track_x = 436
    val_w = 116
    track_w = sp_left - 30 - val_w - 14 - track_x
    val_right = track_x + track_w + 14 + val_w
    for i, r in enumerate(rows):
        y0 = top + i * (rh + gap)
        y1 = y0 + rh
        cy = (y0 + y1) / 2
        translucent_panel(cv, [56, y0, 1544, y1], 16, "#1e293b", "#0f172a", 140, 90)
        cv.text((lab_x, cy - 12), r["label"], 25, 700, "#f1f5f9", anchor="lm")
        cv.text((lab_x, cy + 15), r["note"], 16.5, 500, "#8fa0b8", anchor="lm", mono=True)
        mx = max(r["sqlite"] or 0, r["rattledb"] or 0) or 1
        bh = 20
        for j, (who, key, wc, vc, c1, c2) in enumerate([
            ("RATTLEDB", "rattledb", C["rt_who"], C["rt_val"], C["rt_a"], C["rt_b"]),
            ("SQLITE", "sqlite", C["sq_who"], C["sq_val"], C["sq_a"], C["sq_b"])]):
            by = cy - bh - 3 + j * (bh + 6)
            v = r[key]
            hbar(cv, track_x, by, track_w, (v or 0) / mx if v else 0, bh, c1, c2, glow=(j == 0))
            cv.text((val_right, by + bh / 2 + 1), fmt_ops(v), 22, 700, vc, anchor="rm", mono=True)
        draw_pill(cv, pill_right, cy, r["ratio"], pill_size)
    footer(cv)
    return cv.save("x-card-1-overview.png")

# ------------------------------------------------------------ card 2

def card2(spec):
    cv = Canvas()
    header_common(cv,
        [("Durability Modes", C["text"], 800)],
        [("RattleDB vs SQLite " + SQV, "#c7d2fe", 600), ("   ·   ", "#64748b", 500), (":memory:", C["text2"], 600), (" vs ", C["muted"], 500), ("WAL NORMAL", C["text2"], 600),
         (" vs ", C["muted"], 500), ("WAL FULL", C["text2"], 600),
         ("   ·   100K-row users table   ·   x86-64 Linux   ·   Higher is faster", C["muted"], 500)])
    cols = spec["modes"]
    top, bottom = 188, 828
    gap = 22
    cw = (1544 - 56 - gap * 2) / 3
    ps = 17.5
    for ci, col in enumerate(cols):
        x0 = 56 + ci * (cw + gap)
        x1 = x0 + cw
        translucent_panel(cv, [x0, top, x1, bottom], 22, "#1e293b", "#0f172a", 140, 90, border_alpha=36)
        cv.text((x0 + 22, top + 40), col["title"], 31, 800, C["text"], anchor="lm", mono=True)
        cv.text((x1 - 22, top + 42), col["desc"], 16, 500, "#94a3b8", anchor="rm")
        cv.line(x0 + 18, top + 74, x1 - 18, top + 74, "#94a3b8", 1, 36)
        items = col["items"]
        iy = top + 86
        geo_h = 58
        avail = bottom - 14 - geo_h - iy
        ig = 10
        ih = (avail - ig * (len(items) - 1)) / len(items)
        for k, it in enumerate(items):
            wy0 = iy + k * (ih + ig)
            cv.rrect([x0 + 14, wy0, x1 - 14, wy0 + ih], 14, fill=(2, 6, 23, 90), outline=hexrgb("#94a3b8") + (20,), width=1)
            cv.text((x0 + 28, wy0 + 24), it["label"], 22, 700, "#f1f5f9", anchor="lm")
            cv.text((x0 + 28, wy0 + 47), it["note"], 14, 500, "#8394ac", anchor="lm", mono=True)
            draw_pill(cv, x1 - 26, wy0 + 31, it["ratio"], ps)
            mx = max(it["sqlite"] or 0, it["rattledb"] or 0) or 1
            bh = 15
            bx = x0 + 28 + 12 + 10
            val_right = x1 - 28
            tw = val_right - 104 - 12 - bx
            for j, (key, c1, c2, vc) in enumerate([
                ("rattledb", C["rt_a"], C["rt_b"], C["rt_val"]),
                ("sqlite", C["sq_a"], C["sq_b"], C["sq_val"])]):
                by = wy0 + 64 + j * (bh + 6)
                cv.gradient_rrect([x0 + 28, by + 1.5, x0 + 40, by + bh - 1.5], 4, c1, c2)
                v = it[key]
                hbar(cv, bx, by, tw, (v or 0) / mx if v else 0, bh, c1, c2)
                cv.text((val_right, by + bh / 2 + 1), fmt_ops(v), 19, 700, vc, anchor="rm", mono=True)
        gy = bottom - 14 - geo_h
        cv.line(x0 + 18, gy, x1 - 18, gy, "#94a3b8", 1, 36)
        cv.text((x0 + 24, gy + 22), "Geomean speedup", 18, 600, C["muted"], anchor="lm")
        cv.text((x0 + 24, gy + 43), "across these 4 workloads", 14, 500, "#7f90a8", anchor="lm")
        draw_pill(cv, x1 - 26, gy + 32, col["geo"], ps)
    footer(cv)
    return cv.save("x-card-2-modes.png")

# ------------------------------------------------------------ card 3

def wrap(cv, text, size, weight, max_w, mono=False):
    words = text.split(" ")
    lines, cur = [], ""
    for w in words:
        t = (cur + " " + w).strip()
        if cv.width(t.replace("`", ""), size, weight, mono) <= max_w or not cur:
            cur = t
        else:
            lines.append(cur); cur = w
    if cur: lines.append(cur)
    return lines

def rich_line(cv, x, y, line, size, weight, color):
    """Draw a line where `backtick` spans are rendered in mono code style. Returns end x."""
    parts = line.split("`")
    for i, p in enumerate(parts):
        if not p: continue
        if i % 2 == 1:
            cs = size * 0.9
            w = cv.width(p, cs, 500, mono=True)
            cv.rrect([x - 2, y - cs * 0.78, x + w + 8, y + cs * 0.42], 6, fill=hexrgb("#22d3ee") + (26,))
            cv.text((x + 3, y), p, cs, 500, "#a5f3fc", anchor="ls", mono=True)
            x += w + 10
        else:
            x += cv.text((x, y), p, size, weight, color, anchor="ls")
    return x

def card3(spec):
    cv = Canvas()
    kicker(cv, 56, 40)
    cv.text((56, 118), "Inside RattleDB", 52, 800, C["text"], anchor="ls")
    x = 56
    for txt, col, wt in [("Formally verified embedded SQL", C["muted"], 500), ("  ·  written in ", C["muted"], 500),
                         ("Anthropic’s Rattle", C["text2"], 600), ("  ·  compared against ", C["muted"], 500),
                         ("SQLite " + SQV, C["text2"], 600)]:
        x += cv.text((x, 156), txt, 23, wt, col, anchor="ls")
    feats = spec["features"]
    top = 190
    gap = 20
    fw = (1544 - 56 - gap) / 2
    fh = 200
    for i, f in enumerate(feats[:4]):
        cx0 = 56 + (i % 2) * (fw + gap)
        cy0 = top + (i // 2) * (fh + gap)
        translucent_panel(cv, [cx0, cy0, cx0 + fw, cy0 + fh], 22, "#1e293b", "#0f172a", 158, 97, border_alpha=36)
        draw_feature(cv, f, cx0, cy0, fw, i)
    wy0 = top + 2 * (fh + gap)
    wy1 = 812
    translucent_panel(cv, [56, wy0, 1544, wy1], 22, "#10b981", "#6366f1", 42, 36, border_alpha=90, border="#34d399")
    draw_feature(cv, feats[4], 56, wy0, 1544 - 56, 4, height=wy1 - wy0)
    # bottom strip
    y = 850
    cv.line(56, y, 1544, y, "#94a3b8", 1, 42)
    parts = ["Open source", "Built for x86-64 Linux", "rattle-lang"]
    widths = [cv.width(p, 22, 700) for p in parts]
    total = sum(widths) + (len(parts) - 1) * 72
    x = 800 - total / 2
    for i, p in enumerate(parts):
        cv.text((x, y + 27), p, 22, 700, "#cbd5e1", anchor="lm", spacing=0.9)
        x += widths[i]
        if i < len(parts) - 1:
            cv.circle(x + 36, y + 27, 4, "#22d3ee")
            x += 72
    return cv.save("x-card-3-stack.png")

def draw_feature(cv, f, x0, y0, w, idx, height=200):
    wide = idx == 4
    ny = y0 + (height / 2 - 31 if wide else 24)
    if idx in (1, 3):
        cv.gradient_rrect([x0 + 26, ny, x0 + 88, ny + 62], 16, "#818cf8", "#c7d2fe", vertical=True)
    else:
        cv.gradient_rrect([x0 + 26, ny, x0 + 88, ny + 62], 16, "#34d399", "#22d3ee", vertical=True)
    cv.text((x0 + 57, ny + 32), f["n"], 26, 700, "#04121a", anchor="mm", mono=True)
    tx = x0 + 110
    maxw = w - 110 - 26
    if wide:
        cv.text((tx, y0 + height / 2 - 22), f["title"], 31, 800, C["text"], anchor="lm")
        lines = wrap(cv, f["desc"], 21, 500, maxw - 330)
        for k, ln in enumerate(lines):
            rich_line(cv, tx, y0 + height / 2 + 14 + k * 30, ln, 21, 500, "#b6c3d6")
        # tags on the right
        tags = f["tags"]
        tw = [cv.width(t, 16, 600, mono=True) + 22 for t in tags]
        xx = x0 + w - 28 - sum(tw) - 10 * (len(tags) - 1)
        for t, tww in zip(tags, tw):
            cv.rrect([xx, y0 + height / 2 - 17, xx + tww, y0 + height / 2 + 17], 8, fill=(2, 6, 23, 90), outline=hexrgb("#94a3b8") + (72,), width=1)
            cv.text((xx + tww / 2, y0 + height / 2 + 1), t, 16, 600, "#cbd5e1", anchor="mm", mono=True)
            xx += tww + 10
        return
    cv.text((tx, y0 + 40), f["title"], 31, 800, C["text"], anchor="lm")
    lines = wrap(cv, f["desc"], 21, 500, maxw)
    for k, ln in enumerate(lines):
        rich_line(cv, tx, y0 + 84 + k * 30, ln, 21, 500, "#b6c3d6")
    xx = tx
    ty = y0 + height - 36
    for t in f["tags"]:
        tww = cv.width(t, 16, 600, mono=True) + 22
        cv.rrect([xx, ty - 16, xx + tww, ty + 16], 8, fill=(2, 6, 23, 90), outline=hexrgb("#94a3b8") + (72,), width=1)
        cv.text((xx + tww / 2, ty + 1), t, 16, 600, "#cbd5e1", anchor="mm", mono=True)
        xx += tww + 10

os.makedirs(OUT, exist_ok=True)
written = [card1(SPEC["cards"]["card1"]), card2(SPEC["cards"]["card2"]), card3(SPEC["cards"]["card3"])]
for p in written:
    im = Image.open(p)
    print(f"wrote {p} ({im.size[0]}x{im.size[1]})" + ("  [PLACEHOLDER DATA]" if PH and "stack" not in p else ""))
