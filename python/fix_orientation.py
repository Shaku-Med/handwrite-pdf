"""Turns scanned template pages upright (rotation or mirroring) and sorts them by page number.

Orientation comes from the printed marks: four corner squares, plus 1 to 3 small
squares that sit at the bottom, left of centre, on an upright page.

Usage: python fix_orientation.py <scanned.pdf> [output.pdf]
"""
import io
import sys
from collections import deque
from pathlib import Path

import pymupdf
from PIL import Image

import layout as L

WORK_W = 420  # analysis width in px, ~0.5 mm per px on an A4 page
INK_LEVEL = 110
FRAME_W = L.MARKER_CENTERS[1][0] - L.MARKER_CENTERS[0][0]
FRAME_H = L.MARKER_CENTERS[2][1] - L.MARKER_CENTERS[1][1]
MAX_SCORE = 0.25

# (PIL transpose, how to map a point, clockwise degrees if it is a pure rotation)
TRANSFORMS = {
    "none": (None, lambda x, y, w, h: (x, y), 0),
    "rotate 90": (Image.Transpose.ROTATE_270, lambda x, y, w, h: (h - y, x), 90),
    "rotate 180": (Image.Transpose.ROTATE_180, lambda x, y, w, h: (w - x, h - y), 180),
    "rotate 270": (Image.Transpose.ROTATE_90, lambda x, y, w, h: (y, w - x), 270),
    "mirror left-right": (Image.Transpose.FLIP_LEFT_RIGHT, lambda x, y, w, h: (w - x, y), None),
    "mirror top-bottom": (Image.Transpose.FLIP_TOP_BOTTOM, lambda x, y, w, h: (x, h - y), None),
    "mirror diagonal": (Image.Transpose.TRANSPOSE, lambda x, y, w, h: (y, x), None),
    "mirror anti-diagonal": (Image.Transpose.TRANSVERSE, lambda x, y, w, h: (h - y, w - x), None),
}


def render_small(page):
    pix = page.get_pixmap(matrix=pymupdf.Matrix(3 * WORK_W / page.rect.width, 3 * WORK_W / page.rect.width),
                          colorspace=pymupdf.csGRAY)
    img = Image.frombytes("L", (pix.width, pix.height), pix.samples)
    return img.reduce(3)  # box-averaging washes out thin pen strokes, solid squares stay dark


def solid_blobs(img):
    w, h = img.size
    dark = [v < INK_LEVEL for v in img.tobytes()]
    seen = bytearray(w * h)
    blobs = []
    for start in range(w * h):
        if not dark[start] or seen[start]:
            continue
        seen[start] = 1
        queue, pts = deque([start]), []
        while queue:
            i = queue.popleft()
            pts.append(i)
            x, y = i % w, i // w
            for j in (i - 1 if x else -1, i + 1 if x < w - 1 else -1, i - w, i + w):
                if 0 <= j < w * h and dark[j] and not seen[j]:
                    seen[j] = 1
                    queue.append(j)
        xs, ys = [p % w for p in pts], [p // w for p in pts]
        bw, bh = max(xs) - min(xs) + 1, max(ys) - min(ys) + 1
        if min(bw, bh) >= 2 and 0.6 < bw / bh < 1.6 and len(pts) / (bw * bh) > 0.65:
            blobs.append((len(pts), sum(xs) / len(xs), sum(ys) / len(ys)))
    return blobs


def find_marks(img):
    blobs = sorted(solid_blobs(img), reverse=True)
    if len(blobs) < 5:
        return None
    markers = blobs[:4]
    ref = sorted(b[0] for b in markers)[1]
    if markers[3][0] < 0.5 * ref:
        return None
    ids = [b for b in blobs[4:] if 0.1 * ref < b[0] < 0.5 * ref]
    return [(x, y) for _, x, y in markers], [(x, y) for _, x, y in ids]


def score(markers, ids):
    """Lower is better. 0 means the page id squares sit exactly where an upright page has them."""
    tl = min(markers, key=lambda p: p[0] + p[1])
    br = max(markers, key=lambda p: p[0] + p[1])
    tr = max(markers, key=lambda p: p[0] - p[1])
    bl = min(markers, key=lambda p: p[0] - p[1])
    left, right = (tl[0] + bl[0]) / 2, (tr[0] + br[0]) / 2
    top, bottom = (tl[1] + tr[1]) / 2, (bl[1] + br[1]) / 2
    if right - left <= 0 or bottom - top <= 0:
        return float("inf")
    s = abs((right - left) / (bottom - top) - FRAME_W / FRAME_H)
    us = sorted((x - left) / (right - left) for x, _ in ids)
    for k, u in enumerate(us):
        expect_u = (L.page_id_center(k)[0] - L.MARKER_CENTERS[0][0]) / FRAME_W
        s += abs(u - expect_u)
    for _, y in ids:
        s += abs((y - top) / (bottom - top) - 1.0)
    return s / (1 + len(ids))


def detect(page):
    img = render_small(page)
    marks = find_marks(img)
    if not marks:
        return None, None, None
    markers, ids = marks
    if not 1 <= len(ids) <= L.MAX_PAGES:
        return None, None, None
    w, h = img.size
    best = min(TRANSFORMS, key=lambda name: score(
        [TRANSFORMS[name][1](x, y, w, h) for x, y in markers],
        [TRANSFORMS[name][1](x, y, w, h) for x, y in ids]))
    fn = TRANSFORMS[best][1]
    s = score([fn(x, y, w, h) for x, y in markers], [fn(x, y, w, h) for x, y in ids])
    return best, len(ids), s


def mirrored_page(out, page, transpose):
    pix = page.get_pixmap(dpi=200)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples).transpose(transpose)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=92)
    w, h = page.rect.width, page.rect.height
    if (img.width > img.height) != (w > h):
        w, h = h, w
    new = out.new_page(width=w, height=h)
    new.insert_image(new.rect, stream=buf.getvalue())


def main():
    if len(sys.argv) not in (2, 3):
        raise SystemExit(__doc__)
    src = Path(sys.argv[1])
    if src.suffix.lower() != ".pdf" or not src.is_file():
        raise SystemExit(f"Not a PDF file: {src}")
    dst = Path(sys.argv[2]) if len(sys.argv) == 3 else Path(__file__).with_name("scans_fixed.pdf")
    if dst.resolve() == src.resolve():
        raise SystemExit("Refusing to overwrite the original scan.")

    doc = pymupdf.open(src)
    if not 1 <= len(doc) <= L.MAX_PAGES:
        raise SystemExit(f"Expected 1 to {L.MAX_PAGES} pages, got {len(doc)}.")

    plan, problems = [], []
    for i, page in enumerate(doc):
        fix, page_no, s = detect(page)
        if fix is None or s > MAX_SCORE:
            problems.append(f"scan page {i + 1}: could not find the corner and page squares clearly")
            continue
        print(f"scan page {i + 1}: template sheet {page_no}, fix = {fix} (fit {s:.3f})")
        plan.append((page_no, i, fix))

    numbers = sorted(p[0] for p in plan)
    if len(set(numbers)) != len(numbers):
        problems.append(f"duplicate sheet numbers: {numbers}")
    if problems:
        raise SystemExit("Stopped, nothing written:\n  " + "\n  ".join(problems))

    out = pymupdf.open()
    for page_no, i, fix in sorted(plan):
        transpose, _, cw = TRANSFORMS[fix]
        if cw is not None:
            out.insert_pdf(doc, from_page=i, to_page=i)
            out[-1].set_rotation((doc[i].rotation + cw) % 360)
        else:
            mirrored_page(out, doc[i], transpose)
    out.save(dst, garbage=3, deflate=True)
    expected = len(L.pages())
    missing = sorted(set(range(1, expected + 1)) - set(numbers))
    print(f"Wrote {dst}" + (f"  (missing sheets: {missing})" if missing else ""))


if __name__ == "__main__":
    main()
