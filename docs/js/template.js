// Draws the printable handwriting sheet. Same geometry as python/make_template.py.

import * as L from "./layout.js";
import { canvasesToPdf } from "./pdfout.js";
import { PAPER } from "./writer.js";

const DPI = 200;
const px = (mm) => Math.round((mm * DPI) / 25.4);
const FONT = "Arial, Helvetica, sans-serif";

function drawSheet(pageNo, chars, total) {
  const c = document.createElement("canvas");
  c.width = px(L.PAGE_W);
  c.height = px(L.PAGE_H);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.textBaseline = "top";

  ctx.fillStyle = "#000";
  const h = L.MARKER_SIZE / 2;
  for (const [cx, cy] of L.MARKER_CENTERS) ctx.fillRect(px(cx - h), px(cy - h), px(L.MARKER_SIZE), px(L.MARKER_SIZE));

  ctx.fillStyle = "#3c3c3c";
  ctx.font = `bold ${px(3.6)}px ${FONT}`;
  ctx.fillText(`Handwriting sheet  ${pageNo} / ${total}`, px(L.CONTENT_X0), px(10.5));
  ctx.fillStyle = "#5a5a5a";
  ctx.font = `${px(2.6)}px ${FONT}`;
  ctx.fillText("Dark pen. Write the character once in each box, normal size, sitting on the dotted line.", px(L.CONTENT_X0), px(16));

  ctx.font = `${px(2.8)}px ${FONT}`;
  ctx.lineWidth = 1.5;
  [...chars].forEach((ch, i) => {
    const row = Math.floor(i / L.GROUPS_PER_ROW), group = i % L.GROUPS_PER_ROW;
    ctx.fillStyle = "#6e6e6e";
    ctx.fillText(L.LABELS[ch] || ch, px(L.groupX(group)), px(L.rowY(row) + 0.2));
    for (let v = 0; v < L.VARIANTS; v++) {
      const [x0, y0, x1, y1] = L.boxRect(row, group, v);
      ctx.strokeStyle = "#969696";
      ctx.setLineDash([]);
      ctx.strokeRect(px(x0), px(y0), px(x1) - px(x0), px(y1) - px(y0));
      ctx.strokeStyle = "#afafaf";
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(px(x0) + 3, px(y0 + L.BASELINE));
      ctx.lineTo(px(x1) - 3, px(y0 + L.BASELINE));
      ctx.stroke();
    }
  });

  ctx.fillStyle = "#000";
  for (let k = 0; k < pageNo; k++) {
    const [x, y] = L.pageIdCenter(k);
    const s = L.PAGE_ID_SIZE / 2;
    ctx.fillRect(px(x - s), px(y - s), px(L.PAGE_ID_SIZE), px(L.PAGE_ID_SIZE));
  }
  return c;
}

/** The sheet as a PDF. On Letter paper the A4 layout is scaled down a little; the corner squares make that harmless. */
export async function sheetPdf(paper) {
  const pages = L.sheets();
  let canvases = pages.map((chars, i) => drawSheet(i + 1, chars, pages.length));
  const [wMm, hMm] = PAPER[paper];
  if (paper !== "a4") {
    canvases = canvases.map((a4) => {
      const c = document.createElement("canvas");
      c.width = px(wMm);
      c.height = px(hMm);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, c.width, c.height);
      const s = Math.min(wMm / L.PAGE_W, hMm / L.PAGE_H);
      const w = a4.width * s, h = a4.height * s;
      ctx.drawImage(a4, (c.width - w) / 2, (c.height - h) / 2, w, h);
      return c;
    });
  }
  return canvasesToPdf(canvases, wMm, hMm, 0.92);
}
