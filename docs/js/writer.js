// Lays text out in someone's handwriting. Pages are display lists in mm, drawn at any resolution later.
// Port of the layout half of python/write_handwriting.py.

import { DRAWN, runText, toChars } from "./textin.js";

export const PAPER = { a4: [210, 297], letter: [215.9, 279.4] };
export const INKS = { black: "rgb(32, 32, 40)", blue: "rgb(28, 48, 125)" };
const SMALL_LETTERS = "acemnorsuvwxz";
const FALLBACK_FONT = '"Ink Free", "Segoe Print", "Bradley Hand", "Comic Sans MS", "Segoe UI Symbol", cursive';
const MIN_FIT_SIZE = 0.3;

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { uniform: (lo, hi) => lo + (hi - lo) * next(), int: (n) => Math.floor(next() * n) };
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
};

/** A handwriting profile with measurements of how the person writes (all in sheet mm). */
export class Hand {
  constructor(profile) {
    this.ppm = profile.ppm;
    this.glyphs = {};
    for (const [ch, copies] of Object.entries(profile.glyphs)) {
      const active = copies.filter((g) => !g.off);
      if (active.length) this.glyphs[ch] = active.map((g) => ({ ...g }));
    }
    const all = (chars, f) => [...chars].flatMap((c) => (this.glyphs[c] || []).map(f));
    if (!all(SMALL_LETTERS, (g) => g).length) throw new Error("This handwriting profile has no small letters.");
    this.base = median(all(SMALL_LETTERS, (g) => g.topMm + g.hMm));
    this.xh = median(all(SMALL_LETTERS, (g) => g.hMm));
    this.capTop = median(all("ABDEHKLMNRT", (g) => g.topMm)) || this.base - this.xh * 1.6;
    this.charW = median(all(SMALL_LETTERS, (g) => g.wMm));
    const dashes = this.glyphs["-"] || [];
    this.stroke = dashes.length
      ? median(dashes.map((g) => g.data.reduce((s, v) => s + v, 0) / 255 / g.w / this.ppm))
      : 0.35;
    this.known = new Set(Object.keys(this.glyphs));
    this.placePunctuation();
  }

  /** Marks written in an empty box float; place them relative to the real baseline instead. */
  placePunctuation() {
    const { base, xh, capTop } = this;
    const rules = [
      [".:!?%#@&/", (h) => base - h],
      ["$", (h) => base + 0.6 - h],
      ["()[]", (h) => base + 0.9 - h],
      [",", (h) => base - h * 0.55],
      [";", (h) => base - h * 0.8],
      ["_", (h) => base + 0.4 - h],
      ["-=+<>", (h) => base - xh * 0.5 - h / 2],
      ["'\"*", () => capTop],
    ];
    for (const [chars, top] of rules) {
      for (const c of chars) for (const g of this.glyphs[c] || []) g.topMm = top(g.hMm);
    }
  }
}

// Text measurement for fallback characters (Greek letters, ≈, ∫ ...), in units of a 100px font.
const measureCtx = document.createElement("canvas").getContext("2d");
const metricCache = new Map();
function metrics100(c) {
  if (!metricCache.has(c)) {
    measureCtx.font = `100px ${FALLBACK_FONT}`;
    const m = measureCtx.measureText(c);
    metricCache.set(c, { left: m.actualBoundingBoxLeft, right: m.actualBoundingBoxRight, ascent: m.actualBoundingBoxAscent });
  }
  return metricCache.get(c);
}

class Writer {
  constructor(hand, { size, paper, compact, seed }) {
    this.hand = hand;
    this.size = size;
    [this.pageW, this.pageH] = PAPER[paper];
    this.rng = rng(seed);
    this.jitter = rng(seed + 1);
    this.margin = compact ? { left: 7, right: 6, top: 7, bottom: 6 } : { left: 24, right: 18, top: 22, bottom: 20 };
    this.pitch = compact ? 2.05 : 2.6;
    this.paraGap = compact ? 0.5 : 0.6;
    this.xh = hand.xh * size;
    this.linePitch = this.xh * this.pitch;
    this.right = this.pageW - this.margin.right;
    this.pages = [];
    this.last = {};
    this.boldSeg = null;
    this.newPage();
  }

  newPage() {
    this.page = { ops: [] };
    this.pages.push(this.page);
    this.y = this.margin.top + this.linePitch * 0.55;
    this.startLine();
  }

  startLine(indent = 0) {
    this.x = this.margin.left + indent + this.rng.uniform(-0.5, 0.5) * this.size;
    this.slope = this.rng.uniform(-1, 1) * 0.12 * this.linePitch / (this.right - this.margin.left);
    this.wave = [this.rng.uniform(0.03, 0.08) * this.linePitch, this.rng.uniform(25, 60), this.rng.uniform(0, 6.3)];
    this.lineX0 = this.x;
    this.lineId = (this.lineId || 0) + 1;
  }

  newline(extra = 0, indent = 0) {
    this.flushUnderline();
    this.y += this.linePitch * (1 + extra) + this.rng.uniform(-0.2, 0.2) * this.size;
    if (this.y > this.pageH - this.margin.bottom) this.newPage();
    this.startLine(indent);
  }

  line() {
    return { page: this.page, id: this.lineId, y: this.y, slope: this.slope, wave: this.wave, x0: this.lineX0 };
  }

  baseline(x, ln = this.line()) {
    const [amp, period, phase] = ln.wave;
    return ln.y + (x - ln.x0) * ln.slope + amp * Math.sin(x / period + phase);
  }

  pick(ch) {
    const copies = this.hand.glyphs[ch];
    const options = copies.map((_, i) => i).filter((i) => i !== this.last[ch]);
    const i = options.length ? options[this.rng.int(options.length)] : 0;
    this.last[ch] = i;
    return copies[i];
  }

  gap(pos) {
    const g = this.xh * this.rng.uniform(0.12, 0.24);
    return pos === "base" ? g : g * 0.6;
  }

  space() { return this.xh * this.rng.uniform(0.75, 1.0); }

  /** -> { adv, pieces: [{ op, dx, top }] } with top measured from the line origin, in mm. */
  plan([c, pos, , dot], fBase) {
    const h = this.hand;
    const f = fBase * (pos === "base" ? 1 : 0.62);
    const dy = h.base * (fBase - f) + (pos === "sup" ? -h.xh * fBase * 0.72 : pos === "sub" ? h.xh * fBase * 0.3 : 0);
    const realBase = dy + h.base * f;

    if (h.glyphs[c] && c !== "·") {
      const g = this.pick(c);
      const adv = g.wMm * f;
      const top = dy + g.topMm * f;
      const pieces = [{ op: { t: "img", g, w: g.wMm * f, h: g.hMm * f }, dx: 0, top }];
      if (dot && h.glyphs["."]) {
        const d = this.pick(".");
        const fd = f * 0.85;
        pieces.push({ op: { t: "img", g: d, w: d.wMm * fd, h: d.hMm * fd }, dx: adv / 2 - (d.wMm * fd) / 2, top: top - d.hMm * fd - 0.5 * f });
      }
      return { adv, pieces };
    }
    if (c === "·" && h.glyphs["."]) {
      const d = this.pick(".");
      const fd = f * 0.9;
      return { adv: d.wMm * fd, pieces: [{ op: { t: "img", g: d, w: d.wMm * fd, h: d.hMm * fd }, dx: 0, top: realBase - h.xh * f * 0.5 - (d.hMm * fd) / 2 }] };
    }
    const stroke = h.stroke * f;
    if (c === "☉" || c === "⊕") {
      const d = h.xh * f * 1.15;
      return { adv: d, pieces: [{ op: { t: "shape", kind: c, w: d, h: d, stroke }, dx: 0, top: realBase - d }] };
    }
    if (c === "°") {
      const d = h.xh * f * 0.45;
      return { adv: d, pieces: [{ op: { t: "shape", kind: c, w: d, h: d, stroke }, dx: 0, top: dy + h.capTop * f }] };
    }
    if (c === "√") {
      const w = h.xh * f * 1.1, hh = (h.base - h.capTop) * f;
      return { adv: w, pieces: [{ op: { t: "shape", kind: c, w, h: hh, stroke }, dx: 0, top: realBase - hh }] };
    }
    // Anything else: a handwriting-style system font, sized to this person's letters.
    const x = metrics100("x");
    const fontMm = (100 * h.xh * f) / (x.ascent || 50);
    const m = metrics100(c);
    const k = fontMm / 100;
    return {
      adv: Math.max(0.5, (m.left + m.right) * k),
      pieces: [{ op: { t: "text", c, fontMm, left: m.left * k }, dx: 0, top: realBase }],
    };
  }

  emit(pieces) {
    for (const { op, dx, top } of pieces) {
      const x = this.x + dx;
      const y = this.baseline(this.x) + top + this.jitter.uniform(-0.15, 0.15) * this.size;
      this.page.ops.push({ ...op, x, y, angle: (this.jitter.uniform(-2.5, 2.5) * Math.PI) / 180, alpha: this.jitter.uniform(0.82, 1) });
    }
  }

  word(chars, indent = 0) {
    const items = chars.map((ch) => {
      const { adv, pieces } = this.plan(ch, this.size * this.rng.uniform(0.94, 1.06));
      return { adv, pieces, gap: this.gap(ch[1]) };
    });
    const width = items.reduce((s, it, i) => s + it.adv + (i < items.length - 1 ? it.gap : 0), 0);
    if (this.x + width > this.right && this.x > this.lineX0 + 0.1) this.newline(0, indent);
    const x0 = this.x;
    for (const it of items) {
      if (this.x + it.adv > this.right + 1.5) this.newline(0, indent);
      this.emit(it.pieces);
      this.x += it.adv + it.gap;
    }
    const x1 = this.x - (items.length ? items.at(-1).gap : 0);
    if (chars.length && chars.every((c) => c[2])) this.markBold(x0, x1);
    else this.flushUnderline();
  }

  markBold(x0, x1) {
    const ln = this.line();
    if (this.boldSeg && this.boldSeg.ln.id === ln.id) this.boldSeg.x1 = x1;
    else {
      this.flushUnderline();
      this.boldSeg = { ln, x0, x1 };
    }
  }

  flushUnderline() {
    const seg = this.boldSeg;
    this.boldSeg = null;
    if (!seg) return;
    const pts = [];
    const steps = Math.max(2, Math.floor((seg.x1 - seg.x0) / 3));
    for (let i = 0; i <= steps; i++) {
      const x = seg.x0 + ((seg.x1 - seg.x0) * i) / steps;
      pts.push([x, this.baseline(x, seg.ln) + (this.hand.base + 0.9) * this.size + this.jitter.uniform(-0.1, 0.1) * this.size]);
    }
    seg.ln.page.ops.push({ t: "line", pts, width: this.hand.stroke * this.size * 0.9 });
  }

  writeWords(chars, indent = 0) {
    let word = [];
    for (const ch of [...chars, [" ", "base", false, false]]) {
      if (ch[0] === " ") {
        if (word.length) {
          this.word(word, indent);
          word = [];
          this.x += this.space();
        }
      } else word.push(ch);
    }
  }

  columnWidth(block) {
    const adv = this.hand.charW * this.size * 1.15 + this.xh * 0.18;
    let need = adv, lastCol = 1;
    for (const runs of block.lines) {
      const cells = [...runText(runs).matchAll(/\S+(?: \S+)*/g)].map((m) => [m.index, m[0]]);
      for (let i = 0; i + 1 < cells.length; i++) {
        need = Math.max(need, (cells[i][1].length * adv + 1.5 * this.xh) / (cells[i + 1][0] - cells[i][0]));
      }
      if (cells.length) lastCol = Math.max(lastCol, cells.at(-1)[0]);
    }
    const room = ((this.right - this.margin.left) * 0.85) / lastCol;
    return Math.min(need, Math.max(adv, room));
  }

  block(block, convert) {
    if (block.kind === "para") {
      block.lines.forEach((runs, n) => {
        if (n) this.newline();
        this.writeWords(runs.flatMap(([t, b]) => convert(t, b)));
      });
    } else {
      const colW = this.columnWidth(block);
      block.lines.forEach((runs, n) => {
        const text = runText(runs);
        if (n) this.newline(text.trim() ? 0 : -0.45);
        if (!text.trim()) return;
        const bold = runs.filter(([t]) => t.trim()).every(([, b]) => b);
        for (const m of text.matchAll(/\S+(?: \S+)*/g)) {
          const target = this.lineX0 + m.index * colW;
          if (target > this.x) this.x = Math.min(target, this.right - 5 * colW);
          this.writeWords(convert(m[0], bold), 2 * colW);
          this.x += this.space();
        }
      });
    }
    // Space goes between sections; a heading stays close to the text it introduces.
    this.newline(block.heading ? 0.08 : this.paraGap);
  }
}

/** Lays out all blocks. Returns { pages, unknown, size }. */
export function layout(blocks, hand, { size, paper, fitPages, seed }) {
  const run = (s) => {
    const unknown = new Map();
    const w = new Writer(hand, { size: s, paper, compact: Boolean(fitPages), seed });
    const convert = (t, b) => toChars(t, b, hand.known, unknown);
    for (const b of blocks) w.block(b, convert);
    w.flushUnderline();
    const pages = w.pages.filter((p, i) => p.ops.length || i === 0);
    return { pages, unknown, size: s };
  };
  if (!fitPages) return run(size);
  let best = run(size);
  if (best.pages.length <= fitPages) return best;
  let lo = MIN_FIT_SIZE, hi = size;
  const smallest = run(lo);
  if (smallest.pages.length > fitPages) {
    throw new Error(`That doesn't fit on ${fitPages} page${fitPages > 1 ? "s" : ""} even with tiny writing. Try ${fitPages + 1}.`);
  }
  best = smallest;
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) / 2;
    const r = run(mid);
    if (r.pages.length <= fitPages) { best = r; lo = mid; } else hi = mid;
  }
  return best;
}

// ------------------------------------------------------------------ drawing

const tintCache = new WeakMap();
function tinted(g, ink) {
  let byInk = tintCache.get(g);
  if (!byInk) { byInk = new Map(); tintCache.set(g, byInk); }
  if (!byInk.has(ink)) {
    const c = document.createElement("canvas");
    c.width = g.w;
    c.height = g.h;
    const ctx = c.getContext("2d");
    ctx.fillStyle = ink;
    ctx.fillRect(0, 0, g.w, g.h);
    const img = ctx.getImageData(0, 0, g.w, g.h);
    for (let i = 0; i < g.data.length; i++) img.data[i * 4 + 3] = g.data[i];
    ctx.putImageData(img, 0, 0);
    byInk.set(ink, c);
  }
  return byInk.get(ink);
}

function shapePath(ctx, kind, w, h) {
  ctx.beginPath();
  if (kind === "√") {
    ctx.moveTo(0, 0.62 * h);
    ctx.lineTo(0.2 * w, 0.52 * h);
    ctx.lineTo(0.42 * w, h);
    ctx.lineTo(0.78 * w, 0);
    ctx.lineTo(w, 0);
    ctx.stroke();
    return;
  }
  ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  ctx.stroke();
  if (kind === "☉") {
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, Math.max(ctx.lineWidth * 0.65, w * 0.13), 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === "⊕") {
    ctx.beginPath();
    ctx.moveTo(w / 2, 0.05 * h); ctx.lineTo(w / 2, 0.95 * h);
    ctx.moveTo(0.05 * w, h / 2); ctx.lineTo(0.95 * w, h / 2);
    ctx.stroke();
  }
}

/** Draws one laid-out page onto a canvas at the given pixels-per-mm. */
export function drawPage(canvas, page, paper, pxPerMm, ink) {
  const [wMm, hMm] = PAPER[paper];
  canvas.width = Math.round(wMm * pxPerMm);
  canvas.height = Math.round(hMm * pxPerMm);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = ink;
  ctx.strokeStyle = ink;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const s = pxPerMm;
  for (const op of page.ops) {
    if (op.t === "line") {
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = Math.max(1, op.width * s);
      ctx.beginPath();
      op.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x * s, y * s) : ctx.moveTo(x * s, y * s)));
      ctx.stroke();
      continue;
    }
    ctx.save();
    ctx.globalAlpha = op.alpha;
    if (op.t === "img") {
      const w = op.w * s, h = op.h * s;
      ctx.translate(op.x * s + w / 2, op.y * s + h / 2);
      ctx.rotate(op.angle);
      ctx.drawImage(tinted(op.g, ink), -w / 2, -h / 2, w, h);
    } else if (op.t === "shape") {
      ctx.translate(op.x * s, op.y * s);
      ctx.rotate(op.angle);
      ctx.lineWidth = Math.max(1, op.stroke * s);
      ctx.scale(s, s);
      ctx.lineWidth = Math.max(1 / s, op.stroke);
      shapePath(ctx, op.kind, op.w, op.h);
    } else if (op.t === "text") {
      ctx.translate(op.x * s, op.y * s);
      ctx.rotate(op.angle);
      ctx.font = `${op.fontMm * s}px ${FALLBACK_FONT}`;
      ctx.fillText(op.c, op.left * s, 0);
    }
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}
