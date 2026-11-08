"""Builds a printable A4 template for collecting handwriting samples.

Geometry is shared with the extractor through layout.py, so the boxes can be
located again after the page is photographed.
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

import layout as L

FONT_DIR = Path(r"C:\Windows\Fonts")
OUT = Path(__file__).with_name("handwriting_template.pdf")


def load_font(name, size_mm):
    path = FONT_DIR / name
    if not path.exists():
        raise SystemExit(f"Font not found: {path}")
    return ImageFont.truetype(str(path), L.px(size_mm))


def dashed_hline(draw, x0, x1, y, color, dash=6, gap=6, width=2):
    x = x0
    while x < x1:
        draw.line([(x, y), (min(x + dash, x1), y)], fill=color, width=width)
        x += dash + gap


def draw_page(page_no, chars, total):
    img = Image.new("L", (L.px(L.PAGE_W), L.px(L.PAGE_H)), 255)
    d = ImageDraw.Draw(img)
    label_font = load_font("arial.ttf", 2.8)
    head_font = load_font("arialbd.ttf", 3.6)
    small_font = load_font("arial.ttf", 2.6)

    for cx, cy in L.MARKER_CENTERS:
        h = L.MARKER_SIZE / 2
        d.rectangle([L.px(cx - h), L.px(cy - h), L.px(cx + h), L.px(cy + h)], fill=0)

    d.text((L.px(L.CONTENT_X0), L.px(10.5)), f"Handwriting sheet  {page_no} / {total}",
           font=head_font, fill=60)
    d.text((L.px(L.CONTENT_X0), L.px(16)),
           "Dark pen. Write the character once in each box, normal size, sitting on the dotted line.",
           font=small_font, fill=90)

    for i, ch in enumerate(chars):
        row, group = divmod(i, L.GROUPS_PER_ROW)
        gx = L.group_x(group)
        ry = L.row_y(row)
        label = L.LABELS.get(ch, ch)
        d.text((L.px(gx), L.px(ry + 0.2)), label, font=label_font, fill=110)
        for v in range(L.VARIANTS):
            x0, y0, x1, y1 = L.box_rect(row, group, v)
            d.rectangle([L.px(x0), L.px(y0), L.px(x1), L.px(y1)], outline=150, width=2)
            dashed_hline(d, L.px(x0) + 4, L.px(x1) - 4, L.px(y0 + L.BASELINE), 175)

    for k in range(L.MAX_PAGES):
        x, y = L.page_id_center(k)
        h = L.PAGE_ID_SIZE / 2
        rect = [L.px(x - h), L.px(y - h), L.px(x + h), L.px(y + h)]
        if k < page_no:
            d.rectangle(rect, fill=0)
    return img


def main():
    pages = L.pages()
    images = [draw_page(i + 1, chars, len(pages)) for i, chars in enumerate(pages)]
    images[0].save(OUT, save_all=True, append_images=images[1:], resolution=L.DPI)
    print(f"Wrote {OUT} ({len(images)} pages, {len(L.CHARSET)} characters x {L.VARIANTS})")


if __name__ == "__main__":
    main()
