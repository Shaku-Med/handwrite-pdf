"""Cuts every handwritten character out of the upright scan made by fix_orientation.py.

Each page is flattened onto the template's exact geometry using the four corner
squares, every box edge is then snapped to where it actually printed, and the
ink inside is saved as a transparent PNG with its position relative to the
dotted baseline.

Usage: python extract_glyphs.py [scans_fixed.pdf]
"""
import json
import shutil
import sys
from collections import deque
from pathlib import Path

import pymupdf
from PIL import Image, ImageChops, ImageDraw, ImageFilter

import layout as L
from fix_orientation import detect, find_marks, render_small

HERE = Path(__file__).parent
OUT_DIR = HERE / "glyphs"
PPM = 12  # pixels per mm in the flattened page
SNAP_MM = 1.6  # how far a printed box edge may drift from where the corners predict
INSET_MM = 0.7  # keep clear of the printed box lines
MIN_SPECK = 10  # px; smaller ink islands are scan noise
EDGE_BAND_MM = 1.5  # ink touching the crop edge and staying this close to it is a box line, not writing


def solve(a, b):
    """Gauss-Jordan solve for a small dense system."""
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(m[r][c]))
        m[c], m[p] = m[p], m[c]
        if abs(m[c][c]) < 1e-12:
            raise ValueError("degenerate corner squares")
        for r in range(n):
            if r != c:
                f = m[r][c] / m[c][c]
                m[r] = [x - f * y for x, y in zip(m[r], m[c])]
    return [m[i][n] / m[i][i] for i in range(n)]


def perspective_coeffs(dst_pts, src_pts):
    """Coefficients PIL needs to map output (dst) pixels back to input (src) pixels."""
    a, b = [], []
    for (x, y), (u, v) in zip(dst_pts, src_pts):
        a.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.append(u)
        a.append([0, 0, 0, x, y, 1, -v * x, -v * y]); b.append(v)
    return solve(a, b)


def order_corners(pts):
    tl = min(pts, key=lambda p: p[0] + p[1])
    br = max(pts, key=lambda p: p[0] + p[1])
    tr = max(pts, key=lambda p: p[0] - p[1])
    bl = min(pts, key=lambda p: p[0] - p[1])
    return [tl, tr, br, bl]


def flatten(page):
    name, page_no, _ = detect(page)
    if name != "none":
        raise SystemExit(f"Page is not upright ({name}). Run fix_orientation.py first.")
    small = render_small(page)
    markers, _ = find_marks(small)
    pix = page.get_pixmap(dpi=300, colorspace=pymupdf.csGRAY)
    full = Image.frombytes("L", (pix.width, pix.height), pix.samples)
    k = full.width / small.width
    src = order_corners([(x * k, y * k) for x, y in markers])
    src = [refine_marker(full, x, y, k) for x, y in src]
    dst = [(x * PPM, y * PPM) for x, y in L.MARKER_CENTERS]
    size = (round(L.PAGE_W * PPM), round(L.PAGE_H * PPM))
    flat = full.transform(size, Image.Transform.PERSPECTIVE, perspective_coeffs(dst, src),
                          resample=Image.Resampling.BICUBIC, fillcolor=255)
    return page_no, flat


def refine_marker(img, x, y, k):
    """Centroid of the dark square near (x, y) at full resolution."""
    r = round(3 * k)
    box = (max(0, round(x) - r), max(0, round(y) - r), min(img.width, round(x) + r), min(img.height, round(y) + r))
    crop = img.crop(box)
    w = crop.width
    sx = sy = n = 0
    for i, v in enumerate(crop.tobytes()):
        if v < 110:
            sx += i % w; sy += i // w; n += 1
    return (box[0] + sx / n, box[1] + sy / n) if n else (x, y)


def line_profile(img, box, axis):
    """Darkness summed along rows (axis=1) or columns (axis=0) of a region."""
    crop = img.crop(box)
    w, h = crop.size
    data = crop.tobytes()
    if axis == 0:
        return [sum(255 - data[r * w + c] for r in range(h)) for c in range(w)]
    return [sum(255 - data[r * w + c] for c in range(w)) for r in range(h)]


def snap(img, row, group, variant):
    """Find the printed box edges near where the template says they are."""
    x0, y0, x1, y1 = (v * PPM for v in L.box_rect(row, group, variant))
    s = round(SNAP_MM * PPM)
    mid_y = (round(y0 + 3 * PPM), round(y1 - 3 * PPM))
    mid_x = (round(x0 + 3 * PPM), round(x1 - 3 * PPM))

    def best(profile, offset):
        return offset + max(range(len(profile)), key=profile.__getitem__)

    left = best(line_profile(img, (round(x0) - s, mid_y[0], round(x0) + s, mid_y[1]), 0), round(x0) - s)
    right = best(line_profile(img, (round(x1) - s, mid_y[0], round(x1) + s, mid_y[1]), 0), round(x1) - s)
    top = best(line_profile(img, (mid_x[0], round(y0) - s, mid_x[1], round(y0) + s), 1), round(y0) - s)
    bottom = best(line_profile(img, (mid_x[0], round(y1) - s, mid_x[1], round(y1) + s), 1), round(y1) - s)
    return left, top, right, bottom


def ink_alpha(crop):
    """Soft ink mask: background estimated per box, so shading in the photo doesn't matter."""
    vals = sorted(crop.tobytes())
    bg = vals[int(len(vals) * 0.9)]
    lo, hi = bg * 0.45, bg * 0.72  # darker than lo is full ink, lighter than hi is paper
    lut = [0 if v >= hi else 255 if v <= lo else round(255 * (hi - v) / (hi - lo)) for v in range(256)]
    return crop.point(lut)


def clean(alpha):
    """Drop specks and leftover box-line fragments hugging the crop edge."""
    w, h = alpha.size
    data = bytearray(alpha.tobytes())
    seen = bytearray(w * h)
    for start in range(w * h):
        if data[start] < 90 or seen[start]:
            continue
        seen[start] = 1
        q, pts = deque([start]), []
        while q:
            i = q.popleft()
            pts.append(i)
            x = i % w
            for j in (i - 1 if x else -1, i + 1 if x < w - 1 else -1, i - w, i + w):
                if 0 <= j < w * h and data[j] >= 90 and not seen[j]:
                    seen[j] = 1
                    q.append(j)
        xs, ys = [p % w for p in pts], [p // w for p in pts]
        bw, bh = max(xs) - min(xs) + 1, max(ys) - min(ys) + 1
        on_edge = min(xs) <= 1 or min(ys) <= 1 or max(xs) >= w - 2 or max(ys) >= h - 2
        line_like = min(bw, bh) <= 4 and max(bw, bh) > 0.3 * min(w, h)
        band = EDGE_BAND_MM * PPM
        in_edge_band = ((min(ys) <= 1 and max(ys) < band) or (max(ys) >= h - 2 and min(ys) > h - band)
                        or (min(xs) <= 1 and max(xs) < band) or (max(xs) >= w - 2 and min(xs) > w - band))
        if len(pts) < MIN_SPECK or (on_edge and line_like) or in_edge_band:
            # also clear the faint halo around the removed pixels
            for p in pts:
                px_, py_ = p % w, p // w
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        xx, yy = px_ + dx, py_ + dy
                        if 0 <= xx < w and 0 <= yy < h:
                            data[yy * w + xx] = 0
    out = Image.frombytes("L", (w, h), bytes(data))
    # Keep soft stroke edges, but only next to real strokes; faint printed lines elsewhere go.
    near_stroke = out.point(lambda v: 255 if v >= 90 else 0).filter(ImageFilter.MaxFilter(5))
    return ImageChops.multiply(out, near_stroke)


def drop_odd_copies(meta, limit_mm=1.8):
    """A copy far off from its two siblings is usually a stray mark or a one-off form."""
    dropped = []
    for ch, copies in meta.items():
        if len(copies) < 3:
            continue

        def dist(a, b):
            return max(abs(a["top_mm"] - b["top_mm"]),
                       abs(a["top_mm"] + a["h_mm"] - b["top_mm"] - b["h_mm"]),
                       abs(a["w_mm"] - b["w_mm"]))

        def off(i):  # distance to the closest sibling
            return min(dist(copies[i], copies[j]) for j in range(len(copies)) if j != i)

        worst = max(range(len(copies)), key=off)
        if off(worst) > limit_mm:
            (OUT_DIR / copies[worst]["file"]).unlink()
            dropped.append(f"{ch!r} copy {worst + 1}")
            del copies[worst]
    return dropped


def extract(scan):
    doc = pymupdf.open(scan)
    sheets = L.pages()
    if len(doc) != len(sheets):
        raise SystemExit(f"Expected {len(sheets)} pages, got {len(doc)}.")
    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    OUT_DIR.mkdir()

    meta, empty = {}, []
    for page in doc:
        page_no, flat = flatten(page)
        if DEBUG:
            flat.save(HERE / f"_flat{page_no}.png")
        for i, ch in enumerate(sheets[page_no - 1]):
            row, group = divmod(i, L.GROUPS_PER_ROW)
            for v in range(L.VARIANTS):
                left, top, right, bottom = snap(flat, row, group, v)
                inset = round(INSET_MM * PPM)
                crop_box = (left + inset, top + inset, right - inset, bottom - inset)
                alpha = clean(ink_alpha(flat.crop(crop_box)))
                bbox = alpha.getbbox()
                if not bbox or (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) < 12:
                    empty.append(f"{ch!r} copy {v + 1}")
                    continue
                glyph = alpha.crop(bbox)
                baseline = top + (bottom - top) * L.BASELINE / L.BOX_H
                fname = f"u{ord(ch):04x}_{v}.png"
                glyph.save(OUT_DIR / fname)
                meta.setdefault(ch, []).append({
                    "file": fname,
                    "w_mm": glyph.width / PPM,
                    "h_mm": glyph.height / PPM,
                    # top of the ink, measured from the baseline (negative = above it)
                    "top_mm": (crop_box[1] + bbox[1] - baseline) / PPM,
                })
    dropped = drop_odd_copies(meta)
    if dropped:
        print("Dropped copies that don't match their siblings:", ", ".join(dropped))
    (OUT_DIR / "glyphs.json").write_text(json.dumps({"ppm": PPM, "glyphs": meta}, indent=1))
    missing = [c for c in L.CHARSET if c not in meta]
    print(f"Saved {sum(len(v) for v in meta.values())} glyphs for {len(meta)} characters to {OUT_DIR}")
    if empty:
        print("Empty boxes skipped:", ", ".join(empty))
    if missing:
        print("No usable copy at all for:", " ".join(missing))
    return meta


def contact_sheet(meta, out):
    cell = 22 * PPM // 2
    cols = 12
    chars = list(meta)
    rows = (len(chars) + cols - 1) // cols
    sheet = Image.new("L", (cols * cell * 3 // 2, rows * cell), 255)
    d = ImageDraw.Draw(sheet)
    for n, ch in enumerate(chars):
        cx, cy = (n % cols) * cell * 3 // 2, (n // cols) * cell
        d.text((cx + 4, cy + 2), ch, fill=150)
        base = cy + cell * 2 // 3
        d.line([(cx, base), (cx + cell * 3 // 2 - 6, base)], fill=220)
        for k, g in enumerate(meta[ch]):
            img = Image.open(OUT_DIR / g["file"])
            img = img.resize((max(1, img.width // 2), max(1, img.height // 2)))
            x = cx + 14 + k * (cell * 3 // 2 - 20) // 3
            y = base + round(g["top_mm"] * PPM / 2)
            sheet.paste(0, (x, y, x + img.width, y + img.height), img)
    sheet.save(out)
    print(f"Contact sheet: {out}")


DEBUG = "--debug" in sys.argv


def main():
    args = [a for a in sys.argv[1:] if a != "--debug"]
    scan = Path(args[0]) if args else HERE / "scans_fixed.pdf"
    if scan.suffix.lower() != ".pdf" or not scan.is_file():
        raise SystemExit(f"Not a PDF file: {scan}")
    meta = extract(scan)
    contact_sheet(meta, HERE / "glyphs_preview.png")


if __name__ == "__main__":
    main()
