// Reads a photographed or scanned template page and cuts out every handwritten character.
// Port of python/fix_orientation.py + python/extract_glyphs.py.

import * as L from "./layout.js";
import {
  bbox, components, crop, fitMap, homography, leastSquares, mapPoint, maxFilter, percentile, shrink, warp, warpWith,
} from "./imaging.js";

export const PPM = 12; // pixels per mm on the flattened page
const WORK_W = 420;
const SNAP_MM = 1.6;
const INSET_MM = 0.7;
const MIN_SPECK = 10;
const EDGE_BAND_MM = 1.5;
const MAX_SCORE = 0.25;
const MIN_INK_CONTRAST = 35;
const FRAME_W = L.MARKER_CENTERS[1][0] - L.MARKER_CENTERS[0][0];
const FRAME_H = L.MARKER_CENTERS[2][1] - L.MARKER_CENTERS[1][1];

// The 8 ways a page can be turned or mirrored, as point maps on a w x h image.
const TRANSFORMS = [
  (x, y) => [x, y],
  (x, y, w, h) => [h - y, x],
  (x, y, w, h) => [w - x, h - y],
  (x, y, w) => [y, w - x],
  (x, y, w) => [w - x, y],
  (x, y, w, h) => [x, h - y],
  (x, y) => [y, x],
  (x, y, w, h) => [h - y, w - x],
];

function orderCorners(pts) {
  const by = (f, max) => pts.reduce((best, p) => ((max ? f(p) > f(best) : f(p) < f(best)) ? p : best));
  return [
    by((p) => p[0] + p[1], false),
    by((p) => p[0] - p[1], true),
    by((p) => p[0] + p[1], true),
    by((p) => p[0] - p[1], false),
  ];
}

function score(markers, ids) {
  const [tl, tr, br, bl] = orderCorners(markers);
  const left = (tl[0] + bl[0]) / 2, right = (tr[0] + br[0]) / 2;
  const top = (tl[1] + tr[1]) / 2, bottom = (bl[1] + br[1]) / 2;
  if (right - left <= 0 || bottom - top <= 0) return Infinity;
  let s = Math.abs((right - left) / (bottom - top) - FRAME_W / FRAME_H);
  const us = ids.map(([x]) => (x - left) / (right - left)).sort((a, b) => a - b);
  us.forEach((u, k) => { s += Math.abs(u - (L.pageIdCenter(k)[0] - L.MARKER_CENTERS[0][0]) / FRAME_W); });
  ids.forEach(([, y]) => { s += Math.abs((y - top) / (bottom - top) - 1); });
  return s / (1 + ids.length);
}

function squareBlobs(small, level = 0.5) {
  const bg = percentile(small.data, 0.9);
  const thr = level === 0.5 ? Math.min(140, bg * 0.5) : bg * level;
  const mask = new Uint8Array(small.data.length);
  for (let i = 0; i < mask.length; i++) mask[i] = small.data[i] < thr ? 1 : 0;
  return components(mask, small.w, small.h)
    .filter((c) => {
      const bw = c.maxX - c.minX + 1, bh = c.maxY - c.minY + 1;
      return Math.min(bw, bh) >= 2 && bw / bh > 0.6 && bw / bh < 1.6 && c.area / (bw * bh) > 0.65;
    })
    .sort((a, b) => b.area - a.area);
}

/** Finds the corner squares, the page number and how the page is turned. */
export function locate(small) {
  const blobs = squareBlobs(small);
  let best = null;
  // Try each run of 4 similar-sized squares as the corners (a dark table edge can also look square).
  for (let i = 0; i + 4 <= blobs.length && i < 8; i++) {
    const corners = blobs.slice(i, i + 4);
    if (corners[3].area < corners[0].area / 2.5) continue;
    const ref = corners[1].area;
    const ids = blobs.slice(i + 4).filter((b) => b.area > 0.1 * ref && b.area < 0.5 * ref);
    if (ids.length < 1 || ids.length > L.MAX_PAGES) continue;
    for (const t of TRANSFORMS) {
      const m = corners.map((b) => t(b.cx, b.cy, small.w, small.h));
      const s = score(m, ids.map((b) => t(b.cx, b.cy, small.w, small.h)));
      if (!best || s < best.score) best = { score: s, t, corners, pageNo: ids.length };
    }
  }
  if (!best || best.score > MAX_SCORE) return null;
  // Put the raw corner points in template order (TL, TR, BR, BL) using the winning transform.
  const mapped = best.corners.map((b) => ({ raw: [b.cx, b.cy], t: best.t(b.cx, b.cy, small.w, small.h) }));
  const ordered = orderCorners(mapped.map((m) => m.t)).map((p) => mapped.find((m) => m.t === p).raw);
  return { pageNo: best.pageNo, corners: ordered, score: best.score };
}

function refineCorner(img, x, y, r) {
  const x0 = Math.max(0, Math.round(x - r)), x1 = Math.min(img.w, Math.round(x + r));
  const y0 = Math.max(0, Math.round(y - r)), y1 = Math.min(img.h, Math.round(y + r));
  let sx = 0, sy = 0, n = 0;
  let lo = 255, hi = 0;
  for (let yy = y0; yy < y1; yy++) {
    for (let xx = x0; xx < x1; xx++) {
      const v = img.data[yy * img.w + xx];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  const thr = (lo + hi) / 2;
  for (let yy = y0; yy < y1; yy++) {
    for (let xx = x0; xx < x1; xx++) {
      if (img.data[yy * img.w + xx] < thr) { sx += xx; sy += yy; n++; }
    }
  }
  return n ? [sx / n, sy / n] : [x, y];
}

export function flatten(gray) {
  const small = shrink(gray, WORK_W);
  const outW = Math.round(L.PAGE_W * PPM), outH = Math.round(L.PAGE_H * PPM);
  const found = locate(small);
  if (found) {
    const k = small.factor;
    const src = found.corners.map(([x, y]) => refineCorner(gray, x * k + k / 2, y * k + k / 2, 3 * k));
    const dst = L.MARKER_CENTERS.map(([x, y]) => [x * PPM, y * PPM]);
    return { pageNo: found.pageNo, flat: warp(gray, homography(dst, src), outW, outH) };
  }
  // Part of the page is missing (often the bottom strip when A4 is printed on Letter paper):
  // work from any two corner squares plus the printed box grid, and read the page from its labels.
  const alt = locateByGrid(gray, small);
  if (!alt) {
    throw new Error("Couldn't find the sheet. Make sure at least the top of the page with both black corner squares is in the photo, flat and evenly lit.");
  }
  return { pageNo: alt.pageNo, flat: warpWith(gray, (x, y) => alt.map(x / PPM, y / PPM), outW, outH) };
}

// ------------------------------------------------------------------ fallback: two corners + box grid

const ADJACENT = [[0, 1], [1, 2], [2, 3], [3, 0]];
const EDGE_STEP_MM = 0.1;
const MIN_EDGE_CONTRAST = 12;
const MIN_LABEL_SCORE = 0.8;
const MAX_TRIES = 40; // keeps a photo full of square shapes from freezing the tab

/** Similarity map (template mm -> image px) sending template points w1, w2 to p1, p2, optionally mirrored. */
function similarity([x1, y1], [x2, y2], [u1, v1], [u2, v2], mirror) {
  const s = mirror ? -1 : 1;
  const wx = x2 - x1, wy = s * (y2 - y1), px = u2 - u1, py = v2 - v1;
  const den = wx * wx + wy * wy;
  const ar = (px * wx + py * wy) / den, ai = (py * wx - px * wy) / den;
  const br = u1 - (ar * x1 - ai * s * y1), bi = v1 - (ai * x1 + ar * s * y1);
  return [ar, -ai * s, br, ai, ar * s, bi, 0, 0];
}

function pixel(img, x, y) {
  const xi = Math.round(x), yi = Math.round(y);
  return xi < 0 || yi < 0 || xi >= img.w || yi >= img.h ? -1 : img.data[yi * img.w + xi];
}

/** Mean darkness along a template-space segment, or NaN when it is mostly off the image. */
function lineInk(img, f, ax, ay, bx, by, n = 24) {
  let sum = 0, m = 0;
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n;
    const [u, v] = f(ax + (bx - ax) * t, ay + (by - ay) * t);
    const p = pixel(img, u, v);
    if (p >= 0) { sum += 255 - p; m++; }
  }
  return m >= n * 0.6 ? sum / m : NaN;
}

/** Finds a printed box edge near where the map predicts it; returns the offset in mm and how clear it was. */
function snapEdge(img, f, horizontal, at, from, to, range) {
  const ink = [];
  let best = null;
  for (let d = -range; d <= range + 1e-9; d += EDGE_STEP_MM) {
    const v = horizontal ? lineInk(img, f, from, at + d, to, at + d) : lineInk(img, f, at + d, from, at + d, to);
    if (Number.isNaN(v)) return null;
    ink.push(v);
    const s = v - 3 * Math.abs(d);
    if (!best || s > best.s) best = { s, d, v };
  }
  const sorted = [...ink].sort((a, b) => a - b);
  return { d: best.d, contrast: best.v - sorted[sorted.length >> 1] };
}

/** Every printed box edge found near its predicted place: template midpoint, direction and offset in mm. */
function gridEdges(img, f, range, near = () => true) {
  const edges = [];
  let contrast = 0;
  for (let row = 0; row < L.ROWS_PER_PAGE; row++) {
    for (let group = 0; group < L.GROUPS_PER_ROW; group++) {
      for (let v = 0; v < L.VARIANTS; v++) {
        const [x0, y0, x1, y1] = L.boxRect(row, group, v);
        if (!near((x0 + x1) / 2, (y0 + y1) / 2)) continue;
        const xm = (x0 + x1) / 2, ym = (y0 + y1) / 2;
        for (const [h, at, from, to, x, y] of [
          [true, y0, x0 + 2, x1 - 2, xm, y0], [true, y1, x0 + 2, x1 - 2, xm, y1],
          [false, x0, y0 + 2, y1 - 2, x0, ym], [false, x1, y0 + 2, y1 - 2, x1, ym],
        ]) {
          const e = snapEdge(img, f, h, at, from, to, range);
          if (!e || e.contrast < MIN_EDGE_CONTRAST) continue;
          edges.push({ h, x, y, d: e.d });
          contrast += e.contrast;
        }
      }
    }
  }
  return { edges, contrast: edges.length ? contrast / edges.length : 0 };
}

const edgePairs = (edges, f) => edges.map(({ h, x, y, d }) => [[x, y], f(h ? x : x + d, h ? y + d : y)]);

// Paper that isn't lying flat bends the grid in ways one perspective map can't follow,
// so a smooth cubic correction (in mm) is fitted on top of it from the box edges.
const cubic = (x, y) => {
  x /= 100; y /= 100;
  return [1, x, y, x * x, x * y, y * y, x * x * x, x * x * y, x * y * y, y * y * y];
};
const evalCubic = (k, x, y) => cubic(x, y).reduce((s, t, i) => s + t * k[i], 0);
const MAX_BEND_MM = 4;

function fitBend(points, old) {
  if (points.length < 20) return old;
  const fit = (pts) => leastSquares(pts.map(([x, y]) => cubic(x, y)), pts.map(([, , t]) => t));
  let k = fit(points);
  const err = points.map(([x, y, t]) => Math.abs(evalCubic(k, x, y) - t));
  const limit = Math.max(3 * [...err].sort((a, b) => a - b)[err.length >> 1], 0.3);
  const kept = points.filter((_, i) => err[i] <= limit);
  if (kept.length >= 20 && kept.length < points.length) k = fit(kept);
  return k;
}

function bent(c, bx, by) {
  return (x, y) => {
    const dx = Math.max(-MAX_BEND_MM, Math.min(MAX_BEND_MM, evalCubic(bx, x, y)));
    const dy = Math.max(-MAX_BEND_MM, Math.min(MAX_BEND_MM, evalCubic(by, x, y)));
    return mapPoint(c, x + dx, y + dy);
  };
}

/** Fits, drops the worst-matching edges (usually a pen stroke touching a line), fits again. */
function robustFit(pairs, perspective) {
  let c = fitMap(pairs, perspective);
  const err = pairs.map(([[x, y], [u, v]]) => { const [pu, pv] = mapPoint(c, x, y); return Math.hypot(pu - u, pv - v); });
  const limit = Math.max(3 * [...err].sort((a, b) => a - b)[err.length >> 1], 1);
  const kept = pairs.filter((_, i) => err[i] <= limit);
  if (kept.length >= 12 && kept.length < pairs.length) c = fitMap(kept, perspective);
  return c;
}

/** Pulls a rough two-corner map onto the printed grid, coarse to fine. */
/**
 * Pulls a rough two-corner map onto the printed grid. Phone scanner apps can stretch a page unevenly,
 * so it starts with the boxes nearest the two corners and works outward before tightening.
 */
function refineToGrid(img, c, tm, tn) {
  // Distance in mm from the line through the two corner squares the map started from.
  const len = Math.hypot(tn[0] - tm[0], tn[1] - tm[1]);
  const away = (x, y) => Math.abs((tn[0] - tm[0]) * (tm[1] - y) - (tm[0] - x) * (tn[1] - tm[1])) / len;
  let last = null;
  for (const [range, reach, perspective] of [
    [3.5, 70, false], [3.5, 140, false], [3.5, 400, false], [3.5, 400, true], [2.5, 400, true], [1.8, 400, true],
  ]) {
    const f = (x, y) => mapPoint(c, x, y);
    last = gridEdges(img, f, range, (x, y) => away(x, y) < reach);
    if (last.edges.length < 24) return null;
    c = robustFit(edgePairs(last.edges, f), perspective);
  }
  return { c, f: (x, y) => mapPoint(c, x, y), edges: last.edges.length, contrast: last.contrast };
}

/** Smooth correction for paper that isn't lying flat; done once, on the winning match. */
function bendToGrid(img, c) {
  let bx = new Array(10).fill(0), by = new Array(10).fill(0);
  let last;
  for (const range of [1.8, 1.0]) {
    last = gridEdges(img, bent(c, bx, by), range);
    const vx = last.edges.filter((e) => !e.h).map(({ x, y, d }) => [x, y, evalCubic(bx, x, y) + d]);
    const hy = last.edges.filter((e) => e.h).map(({ x, y, d }) => [x, y, evalCubic(by, x, y) + d]);
    [bx, by] = [fitBend(vx, bx), fitBend(hy, by)];
  }
  return bent(c, bx, by);
}

/**
 * Reads the printed labels above each group of boxes: whether a label starts where it should,
 * and whether it is a long one like "l  (small L)". Returns the best matching page and how well it matched.
 */
function readPage(img, f) {
  // Darkest value in each thin column of every label band.
  const groups = [];
  for (let row = 0; row < L.ROWS_PER_PAGE; row++) {
    for (let group = 0; group < L.GROUPS_PER_ROW; group++) {
      const gx = L.groupX(group), y = L.rowY(row);
      const cols = [];
      const samples = [];
      for (let x = gx - 0.5; x < gx + 37; x += 0.15) {
        // Second darkest pixel, so one grain of paper texture doesn't count as ink.
        let d1 = 255, d2 = 255;
        for (let yy = y + 0.3; yy < y + 3.3; yy += 0.15) {
          const p = pixel(img, ...f(x, yy));
          if (p < 0) continue;
          if (p < d1) { d2 = d1; d1 = p; } else if (p < d2) d2 = p;
          samples.push(p);
        }
        cols.push([x - gx, d2]);
      }
      // Paper brightness right here, since photos are often shaded across the page.
      const paper = samples.length ? percentile(Uint8Array.from(samples), 0.8) : 255;
      groups.push({ cols, paper, start: Math.min(...cols.filter(([dx]) => dx < 2.5).map(([, v]) => v)) });
    }
  }
  // Labels print light gray and can scan fainter still, so measure how dark they came out.
  const depth = groups.map((g) => g.paper - g.start).sort((a, b) => a - b)[groups.length >> 1];
  const seen = groups.map(({ cols, paper }) => {
    const thr = paper - Math.max(12, 0.5 * depth);
    return {
      present: cols.some(([dx, v]) => dx < 2.5 && v < thr),
      long: cols.filter(([dx, v]) => dx > 3.5 && dx < 34 && v < thr).length >= 10,
      // A dark column where a box's side would be means this "label band" is really inside a row of boxes.
      boxed: cols.some(([dx, v]) => Math.abs(dx - 2 * L.BOX_W) < 0.4 && v < thr),
    };
  });
  let best = null;
  L.sheets().forEach((chars, i) => {
    let s = 0;
    seen.forEach((g, idx) => {
      const ch = chars[idx];
      s += g.present === Boolean(ch);
      s += g.long === Boolean(ch && (L.LABELS[ch] || ch).length > 2);
      s += !g.boxed;
    });
    const score = s / (3 * seen.length);
    if (!best || score > best.score) best = { pageNo: i + 1, score };
  });
  return best;
}

function locateByGrid(gray, small) {
  const k = small.factor;
  const blobs = [...squareBlobs(small, 0.5), ...squareBlobs(small, 0.72)].slice(0, 16);
  const seenPairs = new Set();
  let best = null;
  let tries = 0;
  for (let i = 0; i < blobs.length; i++) {
    for (let j = i + 1; j < blobs.length; j++) {
      const a = blobs[i], b = blobs[j];
      if (Math.max(a.area, b.area) > 2.5 * Math.min(a.area, b.area)) continue;
      const key = [a, b].map((o) => `${Math.round(o.cx)},${Math.round(o.cy)}`).sort().join("|");
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const side = Math.sqrt((a.area + b.area) / 2);
      const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
      const pa = refineCorner(gray, a.cx * k + k / 2, a.cy * k + k / 2, 3 * k);
      const pb = refineCorner(gray, b.cx * k + k / 2, b.cy * k + k / 2, 3 * k);
      for (const [m, n] of ADJACENT) {
        const tm = L.MARKER_CENTERS[m], tn = L.MARKER_CENTERS[n];
        const tdist = Math.hypot(tn[0] - tm[0], tn[1] - tm[1]);
        if (Math.abs(dist / side / (tdist / L.MARKER_SIZE) - 1) > 0.3) continue;
        for (const [p, q] of [[pa, pb], [pb, pa]]) {
          for (const mirror of [false, true]) {
            if (++tries > MAX_TRIES) break;
            let fit;
            try {
              fit = refineToGrid(gray, similarity(tm, tn, p, q, mirror), tm, tn);
            } catch {
              continue; // degenerate fit
            }
            if (!fit) continue;
            const page = readPage(gray, fit.f);
            const rank = page.score + fit.contrast / 1e4;
            if (!best || rank > best.rank) best = { rank, score: page.score, pageNo: page.pageNo, c: fit.c };
          }
        }
      }
    }
  }
  if (!best || best.score < MIN_LABEL_SCORE) return null;
  try {
    return { pageNo: best.pageNo, map: bendToGrid(gray, best.c) };
  } catch {
    return { pageNo: best.pageNo, map: (x, y) => mapPoint(best.c, x, y) };
  }
}

function profile(img, x0, y0, x1, y1, alongX) {
  const c = crop(img, x0, y0, x1, y1);
  const n = alongX ? c.w : c.h;
  const out = new Float64Array(n);
  for (let y = 0; y < c.h; y++) {
    for (let x = 0; x < c.w; x++) out[alongX ? x : y] += 255 - c.data[y * c.w + x];
  }
  return out;
}

const argmax = (arr) => arr.reduce((bi, v, i) => (v > arr[bi] ? i : bi), 0);

/** Printed box edges near where the template says they are. */
function snap(flat, row, group, variant) {
  const [x0, y0, x1, y1] = L.boxRect(row, group, variant).map((v) => Math.round(v * PPM));
  const s = Math.round(SNAP_MM * PPM);
  const my0 = y0 + 3 * PPM, my1 = y1 - 3 * PPM;
  const mx0 = x0 + 3 * PPM, mx1 = x1 - 3 * PPM;
  return [
    x0 - s + argmax(profile(flat, x0 - s, my0, x0 + s, my1, true)),
    y0 - s + argmax(profile(flat, mx0, y0 - s, mx1, y0 + s, false)),
    x1 - s + argmax(profile(flat, x1 - s, my0, x1 + s, my1, true)),
    y1 - s + argmax(profile(flat, mx0, y1 - s, mx1, y1 + s, false)),
  ];
}

/** Soft ink mask; paper level measured per box so photo shading doesn't matter. */
function inkAlpha(c) {
  const bg = percentile(c.data, 0.9);
  // Thresholds sit between the paper and this box's darkest strokes, so light pens work too.
  const core = percentile(c.data, 0.002);
  const out = new Uint8Array(c.data.length);
  if (bg - core < MIN_INK_CONTRAST) return { w: c.w, h: c.h, data: out };
  const lo = Math.max(bg * 0.45, bg - 0.69 * (bg - core));
  const hi = Math.max(bg * 0.72, bg - 0.35 * (bg - core));
  for (let i = 0; i < out.length; i++) {
    const v = c.data[i];
    out[i] = v >= hi ? 0 : v <= lo ? 255 : Math.round((255 * (hi - v)) / (hi - lo));
  }
  return { w: c.w, h: c.h, data: out };
}

/** Removes specks, printed box-line leftovers and faint haze away from real strokes. */
function clean(a) {
  const { w, h } = a;
  const data = a.data.slice();
  const strong = new Uint8Array(w * h);
  for (let i = 0; i < data.length; i++) strong[i] = data[i] >= 90 ? 1 : 0;
  const band = EDGE_BAND_MM * PPM;
  for (const c of components(strong, w, h, true)) {
    const bw = c.maxX - c.minX + 1, bh = c.maxY - c.minY + 1;
    const onEdge = c.minX <= 1 || c.minY <= 1 || c.maxX >= w - 2 || c.maxY >= h - 2;
    const lineLike = Math.min(bw, bh) <= 4 && Math.max(bw, bh) > 0.3 * Math.min(w, h);
    const inBand = (c.minY <= 1 && c.maxY < band) || (c.maxY >= h - 2 && c.minY > h - band) ||
      (c.minX <= 1 && c.maxX < band) || (c.maxX >= w - 2 && c.minX > w - band);
    if (c.area < MIN_SPECK || (onEdge && lineLike) || inBand) {
      for (const p of c.pixels) {
        strong[p] = 0;
        const x = p % w, y = (p - x) / w;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < w && yy < h) data[yy * w + xx] = 0;
          }
        }
      }
    }
  }
  const near = maxFilter({ w, h, data: strong.map((v) => v * 255) }, 2);
  for (let i = 0; i < data.length; i++) data[i] = near.data[i] ? data[i] : 0;
  return { w, h, data };
}

/** All glyphs on one flattened page: { char: [glyph, ...] }. */
export function cutGlyphs(flat, pageNo) {
  const chars = L.sheets()[pageNo - 1] || "";
  const out = {};
  const inset = Math.round(INSET_MM * PPM);
  [...chars].forEach((ch, i) => {
    const row = Math.floor(i / L.GROUPS_PER_ROW), group = i % L.GROUPS_PER_ROW;
    for (let v = 0; v < L.VARIANTS; v++) {
      const [left, top, right, bottom] = snap(flat, row, group, v);
      const cb = [left + inset, top + inset, right - inset, bottom - inset];
      const alpha = clean(inkAlpha(crop(flat, ...cb)));
      const b = bbox(alpha);
      if (!b || (b[2] - b[0]) * (b[3] - b[1]) < 12) continue;
      const g = crop(alpha, ...b);
      const baseline = top + ((bottom - top) * L.BASELINE) / L.BOX_H;
      (out[ch] ||= []).push({
        w: g.w, h: g.h, data: g.data,
        wMm: g.w / PPM, hMm: g.h / PPM,
        topMm: (cb[1] + b[1] - baseline) / PPM,
      });
    }
  });
  return out;
}

/** A copy far from both its siblings is usually a stray mark or a one-off form. */
export function dropOddCopies(glyphs, limitMm = 1.8) {
  const dropped = [];
  const dist = (a, b) => Math.max(Math.abs(a.topMm - b.topMm),
    Math.abs(a.topMm + a.hMm - b.topMm - b.hMm), Math.abs(a.wMm - b.wMm));
  for (const [ch, copies] of Object.entries(glyphs)) {
    if (copies.length < 3) continue;
    const off = copies.map((g, i) => Math.min(...copies.filter((_, j) => j !== i).map((o) => dist(g, o))));
    const worst = off.indexOf(Math.max(...off));
    if (off[worst] > limitMm) {
      dropped.push(`${ch} copy ${worst + 1}`);
      copies.splice(worst, 1);
    }
  }
  return dropped;
}
