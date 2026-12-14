"""Rewrites the text of a PDF (or .txt) in your handwriting.

Usage:
  python write_handwriting.py <input.pdf|input.txt> [output.pdf]
      [--size 1.0] [--ink black|blue] [--paper auto|a4|letter]
      [--fit-pages N] [--split] [--seed N] [--dpi 200]

--fit-pages N shrinks the writing until everything fits on N pages (a crib sheet
front and back is --fit-pages 2). --split also saves every page as its own PDF.
"""
import argparse
import json
import math
import random
import re
import statistics
import unicodedata
from pathlib import Path

import pymupdf
from PIL import Image, ImageDraw, ImageFont, ImageOps

HERE = Path(__file__).parent
GLYPHS = HERE / "glyphs"
PAPER = {"a4": (210.0, 297.0), "letter": (215.9, 279.4)}
MAX_INPUT_BYTES = 50 * 1024 * 1024
MAX_PAGES_IN = 300
MAX_CHARS = 400_000
MIN_FIT_SIZE = 0.3
COLUMN_GAP = 6.0  # mm between columns
INKS = {"black": (32, 32, 40), "blue": (28, 48, 125)}
SMALL_LETTERS = "acemnorsuvwxz"  # no ascenders or descenders
FONT_DIR = Path(r"C:\Windows\Fonts")
FALLBACK_FONTS = [FONT_DIR / n for n in ("Inkfree.ttf", "segoepr.ttf", "seguisym.ttf")]
MONO_FONT_HINTS = ("consolas", "courier", "mono", "menlo", "code")

REPLACE = {
    "\u2018": "'", "\u2019": "'", "\u201a": ",", "\u201c": '"', "\u201d": '"', "\u201e": '"',
    "\u2032": "'", "\u2033": '"', "\u00ab": '"', "\u00bb": '"',
    "\u2013": "-", "\u2014": "-", "\u2212": "-", "\u2010": "-", "\u2011": "-",
    "\u2022": "-", "\u25aa": "-", "\u25cf": "-", "\u25e6": "-", "\uf0b7": "-",
    "\u2026": "...", "\u00a0": " ", "\t": " ", "\ufb01": "fi", "\ufb02": "fl",
    "\u00d7": "x", "\u2192": "->", "\u2190": "<-", "\u00bd": "1/2", "\u00bc": "1/4", "\u00be": "3/4",
    "\ufeff": "", "\u200b": "", "\u200c": "", "\u200d": "", "\u00ad": "", "\x00": "", "\r": "",
}
SUP = dict(zip("\u2070\u00b9\u00b2\u00b3\u2074\u2075\u2076\u2077\u2078\u2079\u207b\u207a\u207f\u2071",
               "0123456789-+ni"))
SUB = dict(zip("\u2080\u2081\u2082\u2083\u2084\u2085\u2086\u2087\u2088\u2089\u208b\u208a\u2090\u2091\u2092\u2093",
               "0123456789-+aeox"))
DRAWN = {"\u00b7", "\u2609", "\u2295", "\u00b0", "\u221a"}  # middle dot, sun, earth, degree, root
LIST_ITEM = re.compile(r"^([-\u2022\u25aa\u25cf\u25e6\uf0b7]|([1-9]\d{0,2}|[a-zA-Z])[.)])\s")


def mm_to_px(v, dpi):
    return v * dpi / 25.4


# ---------------------------------------------------------------- handwriting

class Hand:
    """Your letters, plus measurements of how you write them (all in sheet mm)."""

    def __init__(self):
        meta = json.loads((GLYPHS / "glyphs.json").read_text())
        self.ppm = meta["ppm"]
        self.glyphs = {ch: [dict(g, img=Image.open(GLYPHS / g["file"]).convert("L")) for g in copies]
                       for ch, copies in meta["glyphs"].items()}

        def med(chars, f):
            return statistics.median(f(g) for c in chars if c in self.glyphs for g in self.glyphs[c])

        self.base = med(SMALL_LETTERS, lambda g: g["top_mm"] + g["h_mm"])  # where you really write the line
        self.xh = med(SMALL_LETTERS, lambda g: g["h_mm"])
        self.cap_top = med("ABDEHKLMNRT", lambda g: g["top_mm"])
        self.char_w = med(SMALL_LETTERS, lambda g: g["w_mm"])
        dash = [g for g in self.glyphs.get("-", [])]
        self.stroke = statistics.median(
            sum(g["img"].tobytes()) / 255 / g["img"].width / self.ppm for g in dash) if dash else 0.35
        self.place_punctuation()
        self.fonts = [p for p in FALLBACK_FONTS if p.is_file()]
        self._covers = {}
        self._font_cache = {}

    def place_punctuation(self):
        """Marks drawn in an empty box float; move them relative to your real baseline."""
        base, xh, cap_top = self.base, self.xh, self.cap_top
        rules = {
            ".:!?%#@&/": lambda h: base - h,
            "$": lambda h: base + 0.6 - h,
            "()[]": lambda h: base + 0.9 - h,
            ",": lambda h: base - h * 0.55,
            ";": lambda h: base - h * 0.8,
            "_": lambda h: base + 0.4 - h,
            "-=+<>": lambda h: base - xh * 0.5 - h / 2,
            "'\"*": lambda h: cap_top,
        }
        for chars, top in rules.items():
            for c in chars:
                for g in self.glyphs.get(c, []):
                    g["top_mm"] = top(g["h_mm"])

    def fallback_font(self, ch):
        if ch not in self._covers:
            self._covers[ch] = next((p for p in self.fonts if pymupdf.Font(fontfile=str(p)).has_glyph(ord(ch))), None)
        return self._covers[ch]

    def font(self, path, x_height_px):
        key = (path, round(x_height_px * 4))
        if key not in self._font_cache:
            probe = ImageFont.truetype(str(path), 100)
            bb = probe.getbbox("x", anchor="ls")
            xh100 = -bb[1] if bb[1] < 0 else 50
            self._font_cache[key] = ImageFont.truetype(str(path), max(4, round(100 * x_height_px / xh100)))
        return self._font_cache[key]


# ---------------------------------------------------------------- reading text

def is_known(ch, hand):
    return ch in hand.glyphs or ch in DRAWN or ch in " \n"


def to_chars(text, bold, hand, unknown, pos="base"):
    """Text -> list of (char, position, bold, dot_above). Handles x_sub, x^sup, â¸ and â‚‚."""
    out = []

    def classify(c, p):
        c = REPLACE.get(c, c)
        if len(c) != 1:
            for x in c:
                classify(x, p)
            return
        if c in SUP:
            out.append((SUP[c], "sup", bold, False))
        elif c in SUB:
            out.append((SUB[c], "sub", bold, False))
        elif c == "\u221b":  # cube root: small 3 + root sign
            out.append(("3", "sup", bold, False))
            out.append(("\u221a", p, bold, False))
        elif is_known(c, hand):
            out.append((c, p, bold, False))
        else:
            nfd = unicodedata.normalize("NFD", c)
            base = "".join(x for x in nfd if not unicodedata.combining(x))
            if base and base != c and all(b in hand.glyphs for b in base):
                for b in base:
                    out.append((b, p, bold, "\u0307" in nfd))  # keep a dot above (r-dot, m-dot)
            elif hand.fallback_font(c):
                out.append((c, p, bold, False))
            else:
                unknown[c] = unknown.get(c, 0) + 1

    i, n = 0, len(text)
    while i < n:
        c = text[i]
        prev = text[i - 1] if i else " "
        attached = prev.isalnum() or prev in ")\u2609\u2295"
        if c == "_" and attached and i + 1 < n and text[i + 1].isalnum():
            j = i + 1
            while j < n and text[j].isalnum():
                j += 1
            out += to_chars(text[i + 1:j], bold, hand, unknown, "sub" if pos == "base" else pos)
            i = j
            continue
        if c == "^" and i + 1 < n:
            if text[i + 1] == "(":
                depth, j = 0, i + 1
                while j < n:
                    depth += {"(": 1, ")": -1}.get(text[j], 0)
                    if depth == 0:
                        break
                    j += 1
                out += to_chars(text[i + 2:j], bold, hand, unknown, "sup")
                i = j + 1
                continue
            j = i + 1 + (text[i + 1] in "+-\u2212")
            while j < n and text[j].isalnum():
                j += 1
            if j > i + 1:
                out += to_chars(text[i + 1:j], bold, hand, unknown, "sup")
                i = j
                continue
        classify(c, pos)
        i += 1
    return out


def in_reading_order(page):
    """Text blocks column by column, each top to bottom, so two column layouts don't get interleaved."""
    blocks = [b for b in page.get_text("dict")["blocks"] if b.get("type") == 0]
    width = page.rect.width
    narrow = [b for b in blocks if b["bbox"][2] - b["bbox"][0] < width * 0.55]
    right = [b for b in narrow if b["bbox"][0] > width * 0.4]
    split = None
    left = [b for b in narrow if b["bbox"][2] < width * 0.6]
    if right and left and len(narrow) >= len(blocks) * 0.7:
        split = min(b["bbox"][0] for b in right) - 2
        # A real second column has nothing from the left column crossing into it.
        if any(b["bbox"][0] < split < b["bbox"][2] for b in blocks if b["bbox"][2] - b["bbox"][0] < width * 0.6):
            split = None
    column = (lambda b: 0 if b["bbox"][0] < split else 1) if split else (lambda b: 0)
    return sorted(blocks, key=lambda b: (column(b), round(b["bbox"][1]), b["bbox"][0]))


def read_input(path):
    """Returns blocks: {'kind': 'para'|'mono', 'lines': [[(text, bold), ...], ...]}."""
    if path.suffix.lower() == ".txt":
        text = path.read_text(encoding="utf-8-sig", errors="replace")
        return [{"kind": "para", "lines": [[(line, False)] for line in p.strip().split("\n")]}
                for p in text.split("\n\n") if p.strip()]

    doc = pymupdf.open(path)
    if doc.is_encrypted:
        raise SystemExit("The PDF is password protected.")
    if len(doc) > MAX_PAGES_IN:
        raise SystemExit(f"Too many pages ({len(doc)}), limit is {MAX_PAGES_IN}.")

    raw, sizes = [], []
    for page in doc:
        for b in in_reading_order(page):
            # A PDF block can mix formula lines and prose, so group consecutive lines by kind.
            group, group_mono = None, None
            for line in b["lines"]:
                runs, mono_chars, all_chars, bold_chars, max_size = [], 0, 0, 0, 0
                full = max((s for s in line["spans"] if s["text"].strip()), key=lambda s: s["size"], default=None)
                for s in line["spans"]:
                    t = s["text"]
                    if full is not None and t.strip() and s is not full:
                        t = shifted(t, s, full)
                    visible = len(t.replace("\u200b", "").strip())
                    bold = bool(s["flags"] & 16) or "bold" in s["font"].lower()
                    runs.append((t, bold))
                    all_chars += visible
                    bold_chars += visible * bold
                    mono_chars += visible * any(h in s["font"].lower() for h in MONO_FONT_HINTS)
                    if visible:
                        max_size = max(max_size, s["size"])
                        sizes.append(round(s["size"], 1))
                mono = bool(all_chars) and mono_chars / all_chars > 0.5
                if not all_chars:
                    mono = group_mono if group_mono is not None else False
                if group is None or mono != group_mono:
                    group = {"lines": [], "mono": mono, "chars": 0, "bold": 0, "size": 0}
                    group_mono = mono
                    raw.append(group)
                group["lines"].append(runs)
                group["chars"] += all_chars
                group["bold"] += bold_chars
                group["size"] = max(group["size"], max_size)
    raw = [(g["lines"], g["mono"], g["bold"] / g["chars"] > 0.9, g["size"]) for g in raw if g["chars"]]
    if not raw:
        raise SystemExit("No text found. The PDF may be scanned images; it needs real text to copy.")

    body = statistics.mode(sizes)
    blocks = []
    for lines, mono, all_bold, size in raw:
        heading = all_bold or size > body * 1.2
        if heading:
            lines = [[(t, True) for t, _ in runs] for runs in lines]
        if mono:
            blocks.append({"kind": "mono", "lines": [strip_runs(r) for r in lines], "heading": heading})
        else:
            blocks.append({"kind": "para", "lines": join_lines([strip_runs(r) for r in lines if run_text(r).strip()]),
                           "heading": heading})
    return blocks


def shifted(t, span, full):
    """Word style superscripts and subscripts are just small raised or lowered text; mark them up."""
    small = span["size"] < full["size"] * 0.85
    rise = full["origin"][1] - span["origin"][1]
    if span["flags"] & 1 or (small and rise > full["size"] * 0.15):
        return f"^({t.strip()})"
    if small and rise < -full["size"] * 0.08 and t.strip().isalnum():
        return f"_{t.strip()}"
    return t


def run_text(runs):
    return "".join(t for t, _ in runs).replace("\u200b", "")


def strip_runs(runs):
    """Drop trailing whitespace and zero-width spaces at the end of a line."""
    runs = [(t, b) for t, b in runs]
    while runs and not runs[-1][0].replace("\u200b", "").strip():
        runs.pop()
    if runs:
        runs[-1] = (runs[-1][0].rstrip().rstrip("\u200b").rstrip(), runs[-1][1])
    return runs


def join_lines(lines):
    """Wrapped PDF lines -> logical lines; list items and hyphenated words handled."""
    out = []
    for runs in lines:
        text = run_text(runs).strip()
        if not out or LIST_ITEM.match(text):
            out.append(list(runs))
            continue
        prev = run_text(out[-1])
        if prev.endswith("-") and not prev.endswith(" -") and text[:1].islower():
            t, b = out[-1][-1]
            out[-1][-1] = (t[:-1], b)
            out[-1] += runs
        else:
            out[-1] += [(" ", False)] + list(runs)
    return out


# ---------------------------------------------------------------- layout

class Writer:
    def __init__(self, hand, size, paper, compact, dpi, ink, seed, dry, columns=1):
        self.hand, self.size, self.dpi, self.ink, self.dry = hand, size, dpi, ink, dry
        self.rng = random.Random(seed)            # layout decisions: identical in dry and real runs
        self.draw_rng = random.Random(seed + 1)   # visual jitter only
        self.page_w, self.page_h = PAPER[paper]
        if compact:
            self.margin = {"left": 7.0, "right": 6.0, "top": 7.0, "bottom": 6.0}
            self.pitch, self.para_gap = 2.05, 0.5
        else:
            self.margin = {"left": 24.0, "right": 18.0, "top": 22.0, "bottom": 20.0}
            self.pitch, self.para_gap = 2.6, 0.45
        self.xh = hand.xh * size
        self.line_pitch = self.xh * self.pitch
        self.columns = columns
        self.col_w = (self.page_w - self.margin["left"] - self.margin["right"] - COLUMN_GAP * (columns - 1)) / columns
        self.pages = []
        self.bold_seg = None
        self.last = {}
        self.new_page()

    # ----- page and line state
    def new_page(self):
        if not self.dry:
            px = (round(mm_to_px(self.page_w, self.dpi)), round(mm_to_px(self.page_h, self.dpi)))
            self.page = Image.new("RGB", px, (255, 255, 255))
        else:
            self.page = len(self.pages)
        self.pages.append(self.page)
        self.set_column(0)

    def set_column(self, col):
        self.col = col
        self.left = self.margin["left"] + col * (self.col_w + COLUMN_GAP)
        self.right = self.left + self.col_w
        self.y = self.margin["top"] + self.line_pitch * 0.55
        self.start_line()

    def start_line(self, indent=0.0):
        self.x = self.left + indent + self.rng.uniform(-0.5, 0.5) * self.size
        # Tilt drifts at most ~12% of the line spacing across the line, so neighbours never touch.
        self.slope = self.rng.uniform(-1, 1) * 0.12 * self.line_pitch / (self.right - self.left)
        self.wave = (self.rng.uniform(0.03, 0.08) * self.line_pitch, self.rng.uniform(25, 60), self.rng.uniform(0, 6.3))
        self.line_x0 = self.x

    def newline(self, extra=0.0, indent=0.0):
        self.flush_underline()
        self.y += self.line_pitch * (1 + extra) + self.rng.uniform(-0.2, 0.2) * self.size
        if self.y > self.page_h - self.margin["bottom"]:
            if self.col + 1 < self.columns:
                self.set_column(self.col + 1)
            else:
                self.new_page()
        self.start_line(indent)

    def state(self):
        return id(self.page) if not self.dry else self.page, self.y, self.slope, self.wave, self.line_x0

    def baseline(self, x, st=None):
        _, y, slope, (amp, period, phase), x0 = st or self.state()
        return y + (x - x0) * slope + amp * math.sin(x / period + phase)

    # ----- turning characters into drawable pieces
    def scaled(self, img, f):
        k = mm_to_px(1, self.dpi) * f / self.hand.ppm
        return img.resize((max(1, round(img.width * k)), max(1, round(img.height * k))), Image.Resampling.LANCZOS)

    def shape(self, kind, w, h, f):
        """Hand-drawn-looking symbol as a soft mask, w and h in mm."""
        s = 4
        pad = self.hand.stroke * f
        W, H = mm_to_px(w + 2 * pad, self.dpi) * s, mm_to_px(h + 2 * pad, self.dpi) * s
        img = Image.new("L", (max(1, round(W)), max(1, round(H))), 0)
        d = ImageDraw.Draw(img)
        lw = max(1, round(mm_to_px(self.hand.stroke * f, self.dpi) * s))
        P = lambda u, v: (mm_to_px(pad + u * w, self.dpi) * s, mm_to_px(pad + v * h, self.dpi) * s)
        if kind in ("\u2609", "\u2295", "\u00b0"):
            d.ellipse([P(0, 0), P(1, 1)], outline=255, width=lw)
            if kind == "\u2609":
                r = max(lw * 1.3, mm_to_px(w * 0.13, self.dpi) * s)
                cx, cy = P(0.5, 0.5)
                d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
            elif kind == "\u2295":
                d.line([P(0.5, 0.05), P(0.5, 0.95)], fill=255, width=lw)
                d.line([P(0.05, 0.5), P(0.95, 0.5)], fill=255, width=lw)
        elif kind == "\u221a":
            d.line([P(0, 0.62), P(0.2, 0.52), P(0.42, 1.0), P(0.78, 0.0), P(1.0, 0.0)], fill=255, width=lw, joint="curve")
        img = img.resize((max(1, round(W / s)), max(1, round(H / s))), Image.Resampling.LANCZOS)
        return img, -pad

    def plan_char(self, ch, f_base):
        """Returns (advance_mm, [(mask or None, dx_mm, top_mm_from_line_origin), ...])."""
        c, pos, _, dot = ch
        h = self.hand
        f = f_base * (0.62 if pos != "base" else 1.0)
        dy = h.base * (f_base - f) + {"sup": -h.xh * f_base * 0.72, "sub": h.xh * f_base * 0.3}.get(pos, 0.0)
        real_base = dy + h.base * f
        pieces = []

        if c in h.glyphs and c != "\u00b7":
            g = self.hand_pick(c)
            adv = g["w_mm"] * f
            top = dy + g["top_mm"] * f
            pieces.append((None if self.dry else self.scaled(g["img"], f), 0.0, top))
            if dot:
                d = self.hand_pick(".")
                fd = f * 0.85
                pieces.append((None if self.dry else self.scaled(d["img"], fd),
                               adv / 2 - d["w_mm"] * fd / 2, top - d["h_mm"] * fd - 0.5 * f))
            return adv, pieces

        if c == "\u00b7":  # middle dot: your period, lifted to mid letter height
            d = self.hand_pick(".")
            fd = f * 0.9
            top = real_base - h.xh * f * 0.5 - d["h_mm"] * fd / 2
            return d["w_mm"] * fd, [(None if self.dry else self.scaled(d["img"], fd), 0.0, top)]

        if c in ("\u2609", "\u2295"):
            dia = h.xh * f * 1.15
            mask, off = (None, 0.0) if self.dry else self.shape(c, dia, dia, f)
            return dia, [(mask, off, real_base - dia + off)]
        if c == "\u00b0":
            dia = h.xh * f * 0.45
            mask, off = (None, 0.0) if self.dry else self.shape(c, dia, dia, f)
            return dia, [(mask, off, dy + h.cap_top * f + off)]
        if c == "\u221a":
            w, hh = h.xh * f * 1.1, (h.base - h.cap_top) * f
            mask, off = (None, 0.0) if self.dry else self.shape(c, w, hh, f)
            return w, [(mask, off, real_base - hh + off)]

        path = h.fallback_font(c)
        font = h.font(path, mm_to_px(h.xh * f, self.dpi))
        bb = font.getbbox(c, anchor="ls")
        px_mm = mm_to_px(1, self.dpi)
        adv = max(0.5, (bb[2] - bb[0]) / px_mm)
        mask = None
        if not self.dry:
            mask = Image.new("L", (max(1, bb[2] - bb[0]), max(1, bb[3] - bb[1])), 0)
            ImageDraw.Draw(mask).text((-bb[0], -bb[1]), c, font=font, fill=255, anchor="ls")
        return adv, [(mask, 0.0, real_base + bb[1] / px_mm)]

    def hand_pick(self, ch):
        """Pick one of your copies of a character, never the same copy twice in a row."""
        copies = self.hand.glyphs[ch]
        options = [i for i in range(len(copies)) if i != self.last.get(ch)] or [0]
        i = self.rng.choice(options)
        self.last[ch] = i
        return copies[i]

    # ----- drawing
    def gap(self, pos="base"):
        g = self.xh * self.rng.uniform(0.12, 0.24)
        return g * 0.6 if pos != "base" else g

    def space(self):
        return self.xh * self.rng.uniform(0.75, 1.0)

    def draw_pieces(self, pieces):
        if self.dry:
            return
        for mask, dx, top in pieces:
            angle = self.draw_rng.uniform(-2.5, 2.5)
            w, h = mask.size
            mask = mask.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True)
            y = self.baseline(self.x) + top + self.draw_rng.uniform(-0.15, 0.15) * self.size
            px_x = round(mm_to_px(self.x + dx, self.dpi)) - (mask.width - w) // 2
            px_y = round(mm_to_px(y, self.dpi)) - (mask.height - h) // 2
            opacity = self.draw_rng.uniform(0.82, 1.0)
            mask = mask.point(lambda v: round(v * opacity))
            self.page.paste(self.ink, (px_x, px_y, px_x + mask.width, px_y + mask.height), mask)

    def word(self, chars, indent=0.0):
        items = []
        for ch in chars:
            adv, pieces = self.plan_char(ch, self.size * self.rng.uniform(0.94, 1.06))
            items.append((adv, pieces, self.gap(ch[1])))
        width = sum(a for a, _, _ in items) + sum(g for _, _, g in items[:-1])
        if self.x + width > self.right and self.x > self.line_x0 + 0.1:
            self.newline(indent=indent)
        x0 = self.x
        for adv, pieces, gap in items:
            if self.x + adv > self.right + 1.5:  # one word longer than the line
                self.newline(indent=indent)
            self.draw_pieces(pieces)
            self.x += adv + gap
        x1 = self.x - (items[-1][2] if items else 0)
        if chars and all(c[2] for c in chars):
            self.mark_bold(x0, x1)
        else:
            self.flush_underline()

    def mark_bold(self, x0, x1):
        st = self.state()
        if self.bold_seg and self.bold_seg[0] == st:
            self.bold_seg[2] = x1
        else:
            self.flush_underline()
            self.bold_seg = [st, x0, x1]

    def flush_underline(self):
        seg, self.bold_seg = self.bold_seg, None
        if not seg or self.dry:
            return
        st, x0, x1 = seg
        page = next(p for p in self.pages if id(p) == st[0])
        pts = []
        steps = max(2, int((x1 - x0) / 3))
        for i in range(steps + 1):
            x = x0 + (x1 - x0) * i / steps
            y = self.baseline(x, st) + (self.hand.base + 0.9) * self.size + self.draw_rng.uniform(-0.1, 0.1) * self.size
            pts.append((mm_to_px(x, self.dpi), mm_to_px(y, self.dpi)))
        width = max(1, round(mm_to_px(self.hand.stroke * self.size * 0.9, self.dpi)))
        ImageDraw.Draw(page).line(pts, fill=self.ink, width=width, joint="curve")

    def write_words(self, chars, indent=0.0):
        word = []
        for ch in chars + [(" ", "base", False, False)]:
            if ch[0] == " ":
                if word:
                    self.word(word, indent)
                    word = []
                    self.x += self.space()
            else:
                word.append(ch)

    def column_width(self, block):
        """mm per source character column, wide enough that table cells don't run into each other."""
        adv = self.hand.char_w * self.size * 1.15 + self.xh * 0.18  # 1.15: wide letters (m, w, caps) run over the median
        need, last_col = adv, 1
        for runs in block["lines"]:
            cells = [(m.start(), m.group()) for m in re.finditer(r"\S+(?: \S+)*", run_text(runs))]
            for (s0, t0), (s1, _) in zip(cells, cells[1:]):
                need = max(need, (len(t0) * adv + 1.5 * self.xh) / (s1 - s0))
            if cells:
                last_col = max(last_col, cells[-1][0])
        room = (self.right - self.left) * 0.85 / last_col  # the last column must still start on the page
        return min(need, max(adv, room))

    def block(self, block, convert):
        if block["kind"] == "para":
            for n, runs in enumerate(block["lines"]):
                if n:
                    self.newline()
                chars = [c for t, b in runs for c in convert(t, b)]
                self.write_words(chars)
        else:
            col_w = self.column_width(block)
            for n, runs in enumerate(block["lines"]):
                text = run_text(runs)
                if n:
                    self.newline(extra=-0.45 if not text.strip() else 0.0)
                if not text.strip():
                    continue
                bold = all(b for t, b in runs if t.strip())
                for m in re.finditer(r"\S+(?: \S+)*", text):  # cells are split by 2+ spaces
                    target = self.line_x0 + m.start() * col_w
                    if target > self.x:
                        self.x = min(target, self.right - 5 * col_w)
                    self.write_words(convert(m.group(), bold), indent=2 * col_w)
                    self.x += self.space()
        # Space goes between sections; a heading stays close to the text it introduces.
        self.newline(extra=0.08 if block.get("heading") else self.para_gap)


def render(blocks, hand, size, paper, compact, dpi, ink, seed, dry, unknown, columns=1):
    w = Writer(hand, size, paper, compact, dpi, ink, seed, dry, columns)
    convert = lambda t, b: to_chars(t, b, hand, unknown)
    for b in blocks:
        w.block(b, convert)
    w.flush_underline()
    pages = w.pages
    if dry:
        last_used = w.col > 0 or w.y > w.margin["top"] + w.line_pitch * 0.6
        return len(pages) - (0 if last_used or len(pages) == 1 else 1)
    if len(pages) > 1 and ImageOps.invert(pages[-1].convert("L")).getbbox() is None:
        pages.pop()  # the last newline can open a page with nothing on it
    return pages


def fit_size(blocks, hand, max_size, paper, dpi, seed, n_pages, columns=1):
    count = lambda s: render(blocks, hand, s, paper, True, dpi, None, seed, True, {}, columns)
    if count(max_size) <= n_pages:
        return max_size
    lo, hi = MIN_FIT_SIZE, max_size
    if count(lo) > n_pages:
        raise SystemExit(f"Doesn't fit on {n_pages} page(s) even at the smallest size. Try --fit-pages {n_pages + 1}.")
    for _ in range(14):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if count(mid) <= n_pages else (lo, mid)
    return lo


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output", nargs="?")
    ap.add_argument("--size", type=float, default=1.0, help="1.0 = as written on the sheet")
    ap.add_argument("--ink", choices=INKS, default="black")
    ap.add_argument("--paper", choices=["auto", *PAPER], default="auto")
    ap.add_argument("--fit-pages", type=int, default=None)
    ap.add_argument("--split", action="store_true", help="also save each page as its own PDF")
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--dpi", type=int, default=None)
    ap.add_argument("--columns", type=int, choices=[1, 2, 3], default=1)
    args = ap.parse_args()

    src = Path(args.input)
    if src.suffix.lower() not in (".pdf", ".txt") or not src.is_file():
        raise SystemExit(f"Input must be an existing .pdf or .txt file: {src}")
    if src.stat().st_size > MAX_INPUT_BYTES:
        raise SystemExit("Input is larger than 50 MB.")
    if not 0.3 <= args.size <= 1.6:
        raise SystemExit("--size must be between 0.3 and 1.6")
    if args.fit_pages is not None and not 1 <= args.fit_pages <= 100:
        raise SystemExit("--fit-pages must be between 1 and 100")
    dpi = args.dpi or (300 if args.fit_pages else 200)
    if not 100 <= dpi <= 600:
        raise SystemExit("--dpi must be between 100 and 600")
    dst = Path(args.output) if args.output else HERE / f"{src.stem}_handwritten.pdf"
    if dst.suffix.lower() != ".pdf":
        raise SystemExit("Output must end in .pdf")
    if dst.resolve() == src.resolve():
        raise SystemExit("Refusing to overwrite the input.")
    if not (GLYPHS / "glyphs.json").is_file():
        raise SystemExit("No glyphs found. Run extract_glyphs.py first.")

    paper = args.paper
    if paper == "auto":
        paper = "a4"
        if src.suffix.lower() == ".pdf":
            r = pymupdf.open(src)[0].rect
            if abs(r.width / 72 * 25.4 - 215.9) < 3 and abs(r.height / 72 * 25.4 - 279.4) < 3:
                paper = "letter"

    hand = Hand()
    blocks = read_input(src)
    total = sum(len(t) for b in blocks for runs in b["lines"] for t, _ in runs)
    if total > MAX_CHARS:
        raise SystemExit(f"Too much text ({total} characters), limit is {MAX_CHARS}.")

    seed = args.seed if args.seed is not None else random.randrange(1_000_000)
    size, compact = args.size, bool(args.fit_pages)
    if args.fit_pages:
        size = fit_size(blocks, hand, min(args.size, 1.0), paper, dpi, seed, args.fit_pages, args.columns)

    unknown = {}
    pages = render(blocks, hand, size, paper, compact, dpi, INKS[args.ink], seed, False, unknown, args.columns)
    if args.ink == "black":
        pages = [p.convert("L") for p in pages]  # a third of the size, looks the same
    save = lambda imgs, path: imgs[0].save(path, save_all=True, append_images=imgs[1:], resolution=dpi, quality=82)
    save(pages, dst)

    print(f"Wrote {dst}: {len(pages)} page(s), {paper}, size {size:.2f}, seed {seed}")
    if args.fit_pages and len(pages) > args.fit_pages:
        print(f"Warning: came out at {len(pages)} pages, not {args.fit_pages}.")
    if args.split:
        names = ["front", "back"] if len(pages) == 2 else [f"page{i + 1}" for i in range(len(pages))]
        for img, name in zip(pages, names):
            part = dst.with_name(f"{dst.stem}_{name}.pdf")
            save([img], part)
            print(f"  {part.name}")
    if unknown:
        listed = ", ".join(f"{c!r} x{n}" for c, n in sorted(unknown.items(), key=lambda kv: -kv[1])[:20])
        print(f"Skipped characters with no handwriting sample: {listed}")


if __name__ == "__main__":
    main()
