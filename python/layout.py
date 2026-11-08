"""Shared page geometry for the template and the extractor. All units are mm."""

DPI = 300
PAGE_W, PAGE_H = 210.0, 297.0

LOWER = "abcdefghijklmnopqrstuvwxyz"
UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
DIGITS = "0123456789"
PUNCT = ".,;:!?'\"()[]-/&@#%+=*$<>_"
CHARSET = LOWER + UPPER + DIGITS + PUNCT

# Labels for characters that are easy to confuse or hard to read when printed small.
LABELS = {
    "l": "l  (small L)", "I": "I  (capital i)", "O": "O  (letter)", "0": "0  (zero)",
    "1": "1  (one)", ".": ".  period", ",": ",  comma", ";": ";  semicolon",
    ":": ":  colon", "'": "'  apostrophe", '"': '"  quote', "-": "-  dash",
    "_": "_  underscore", "/": "/  slash", "*": "*  star",
}

VARIANTS = 3
GROUPS_PER_ROW = 3
ROWS_PER_PAGE = 10

MARKER_SIZE = 8.0
MARKER_CENTERS = [(15.0, 15.0), (195.0, 15.0), (195.0, 282.0), (15.0, 282.0)]

CONTENT_X0 = 20.0
CONTENT_Y0 = 24.0
BOX_W = 18.0
BOX_H = 19.0
BASELINE = 13.0  # from top of box
GROUP_GAP = 4.0
LABEL_H = 4.0
ROW_GAP = 2.0
ROW_PITCH = LABEL_H + BOX_H + ROW_GAP

MAX_PAGES = 4
PAGE_ID_SIZE = 4.0


def px(mm):
    return round(mm * DPI / 25.4)


def group_x(group):
    return CONTENT_X0 + group * (VARIANTS * BOX_W + GROUP_GAP)


def row_y(row):
    return CONTENT_Y0 + row * ROW_PITCH


def box_rect(row, group, variant):
    x0 = group_x(group) + variant * BOX_W
    y0 = row_y(row) + LABEL_H
    return x0, y0, x0 + BOX_W, y0 + BOX_H


def page_id_center(k):
    return 90.0 + k * 10.0, 282.0


def pages():
    per_page = ROWS_PER_PAGE * GROUPS_PER_ROW
    return [CHARSET[i:i + per_page] for i in range(0, len(CHARSET), per_page)]
