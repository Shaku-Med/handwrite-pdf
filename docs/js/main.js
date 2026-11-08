import { CHARSET, LABELS, sheets } from "./layout.js";
import { grayFromImageData } from "./imaging.js";
import { flatten, cutGlyphs, dropOddCopies, PPM } from "./scan.js";
import { openPdf, renderPdfPage, pdfToBlocks, textToBlocks } from "./textin.js";
import { Hand, layout, drawPage, PAPER, INKS } from "./writer.js";
import { jpegPagesToPdf, canvasToJpeg } from "./pdfout.js";
import { sheetPdf } from "./template.js";
import { saveProfile, loadProfile, deleteProfile, exportProfile, importProfile } from "./profile.js";

const MB = 1024 * 1024;
const LIMITS = { sheetFiles: 8, sheetBytes: 25 * MB, sheetPdfPages: 8, docBytes: 50 * MB, txtBytes: 2 * MB, textChars: 400_000 };
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_PHOTO_SIDE = 3000;
const SCAN_RENDER_W = 2500;
const PREVIEW_PAGES = 12;
const SPLIT_MAX_PAGES = 10;
const THUMB_PX_PER_MM = 4;

const $ = (id) => document.getElementById(id);
const state = { profile: null, source: null, result: null, busy: false };

// ------------------------------------------------------------------ small helpers

const tick = () => new Promise((r) => setTimeout(r, 0));

function setStatus(el, lines) {
  el.replaceChildren(...lines.map(([kind, text]) => {
    const p = document.createElement("p");
    p.className = `line ${kind}`;
    p.textContent = text;
    return p;
  }));
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const isPdfFile = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);

async function hasPdfMagic(file) {
  const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  return new TextDecoder("latin1").decode(head).includes("%PDF-");
}

const safeName = (name) => name.replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N} _()-]+/gu, "").trim().slice(0, 60) || "document";

function randomSeed() {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

function pressGroup(groupEl, value) {
  for (const b of groupEl.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.value === value));
}
const pressed = (groupEl) => groupEl.querySelector('button[aria-pressed="true"]')?.dataset.value;

// ------------------------------------------------------------------ theme

function currentTheme() {
  const set = document.documentElement.getAttribute("data-theme");
  if (set === "light" || set === "dark") return set;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

$("theme-toggle").addEventListener("click", () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem("theme", next); } catch { /* storage blocked: theme lasts for this visit */ }
  renderGlyphs();
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => renderGlyphs());

// ------------------------------------------------------------------ step 1: the sheet

for (const btn of document.querySelectorAll("[data-sheet]")) {
  btn.addEventListener("click", async () => {
    const paper = btn.dataset.sheet === "letter" ? "letter" : "a4";
    btn.disabled = true;
    try {
      download(await sheetPdf(paper), `handwriting-sheet-${paper}.pdf`);
    } finally {
      btn.disabled = false;
    }
  });
}

// ------------------------------------------------------------------ step 2: learning

async function photoToGray(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return grayFromImageData(ctx.getImageData(0, 0, c.width, c.height));
}

function canvasToGray(c) {
  return grayFromImageData(c.getContext("2d").getImageData(0, 0, c.width, c.height));
}

/** Every page image in the chosen files, as [label, () => gray] pairs so only one is in memory at a time. */
async function sheetImages(files, docs) {
  const out = [];
  for (const f of files) {
    if (f.size > LIMITS.sheetBytes) throw new Error(`${f.name} is over 25 MB.`);
    if (isPdfFile(f)) {
      if (!(await hasPdfMagic(f))) throw new Error(`${f.name} isn't a real PDF.`);
      const doc = await openPdf(new Uint8Array(await f.arrayBuffer()));
      docs.add(doc);
      if (doc.numPages > LIMITS.sheetPdfPages) {
        throw new Error(`${f.name} has ${doc.numPages} pages. The sheet only has ${sheets().length}.`);
      }
      for (let n = 1; n <= doc.numPages; n++) {
        out.push([`${f.name}, page ${n}`, async () => canvasToGray(await renderPdfPage(doc, n, SCAN_RENDER_W))]);
      }
    } else if (IMAGE_TYPES.has(f.type)) {
      out.push([f.name, () => photoToGray(f)]);
    } else {
      throw new Error(`${f.name} isn't a JPG, PNG, WebP or PDF. iPhone photos may need to be saved as JPG first.`);
    }
  }
  return out;
}

/** Marks odd copies as off instead of deleting them, so they can be switched back on. */
function flagOddCopies(glyphs) {
  const kept = Object.fromEntries(Object.entries(glyphs).map(([c, a]) => [c, [...a]]));
  dropOddCopies(kept);
  for (const [c, copies] of Object.entries(glyphs)) for (const g of copies) g.off = !kept[c].includes(g);
}

$("sheet-input").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  if (!files.length || state.busy) return;
  const status = $("learn-status");
  if (files.length > LIMITS.sheetFiles) {
    setStatus(status, [["err", `Pick at most ${LIMITS.sheetFiles} files at once.`]]);
    return;
  }
  state.busy = true;
  const lines = [];
  const docs = new Set();
  try {
    setStatus(status, [["busy", "Reading files…"]]);
    const pages = await sheetImages(files, docs);
    const learned = {};
    for (const [label, load] of pages) {
      setStatus(status, [...lines, ["busy", `Reading ${label}…`]]);
      await tick();
      try {
        const { pageNo, flat } = flatten(await load());
        if (pageNo < 1 || pageNo > sheets().length) throw new Error("That page number isn't on the sheet.");
        const glyphs = cutGlyphs(flat, pageNo);
        flagOddCopies(glyphs);
        Object.assign(learned, glyphs);
        lines.push(["ok", `${label}: sheet page ${pageNo}, ${Object.keys(glyphs).length} characters`]);
      } catch (err) {
        lines.push(["err", `${label}: ${err.message}`]);
      }
    }
    if (Object.keys(learned).length) {
      const profile = state.profile ?? { app: "handwrite-pdf", version: 1, ppm: PPM, created: Date.now(), glyphs: {} };
      Object.assign(profile.glyphs, learned);
      await useProfile(profile, true);
    }
    setStatus(status, lines);
  } catch (err) {
    setStatus(status, [...lines, ["err", err.message]]);
  } finally {
    for (const d of docs) d.destroy();
    state.busy = false;
  }
});

$("import-input").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    await useProfile(await importProfile(file), true);
    setStatus($("learn-status"), [["ok", "Profile imported."]]);
  } catch (err) {
    setStatus($("learn-status"), [["err", err.message]]);
  }
});

$("export-profile").addEventListener("click", () => {
  if (state.profile) download(exportProfile(state.profile), "handwriting-profile.json");
});

$("delete-profile").addEventListener("click", async () => {
  if (!confirm("Delete your handwriting from this browser? Export it first if you want to keep it.")) return;
  try { await deleteProfile(); } catch { /* nothing stored */ }
  state.profile = null;
  state.result = null;
  $("profile-panel").hidden = true;
  $("result").hidden = true;
  $("reshuffle").hidden = true;
  setStatus($("learn-status"), [["ok", "Deleted."]]);
  updateGenerate();
});

async function useProfile(profile, persist) {
  state.profile = profile;
  if (persist) {
    try {
      await saveProfile(profile);
    } catch {
      setStatus($("learn-status"), [["err", "This browser won't let the page save, so your letters only last until you close it. Export them to keep them."]]);
    }
  }
  renderGlyphs();
  updateGenerate();
}

function glyphCanvas(g, color) {
  const c = document.createElement("canvas");
  c.width = g.w;
  c.height = g.h;
  const ctx = c.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, g.w, g.h);
  const img = ctx.getImageData(0, 0, g.w, g.h);
  for (let i = 0; i < g.data.length; i++) img.data[i * 4 + 3] = g.data[i];
  ctx.putImageData(img, 0, 0);
  // Same scale for every glyph so a period looks small next to a W.
  c.style.height = `${Math.min(40, g.hMm * THUMB_PX_PER_MM)}px`;
  return c;
}

function renderGlyphs() {
  const p = state.profile;
  if (!p) return;
  const color = getComputedStyle(document.body).color;
  const grid = $("glyph-grid");
  const cells = [];
  const missing = [];
  for (const ch of CHARSET) {
    const copies = p.glyphs[ch] || [];
    if (!copies.length) { missing.push(LABELS[ch] || ch); continue; }
    const cell = document.createElement("div");
    cell.className = "glyph-cell";
    const label = document.createElement("div");
    label.className = "ch";
    label.textContent = LABELS[ch] || ch;
    const row = document.createElement("div");
    row.className = "copies";
    copies.forEach((g, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "copy";
      b.setAttribute("aria-pressed", String(!g.off));
      b.setAttribute("aria-label", `${LABELS[ch] || ch}, copy ${i + 1}`);
      b.append(glyphCanvas(g, color));
      b.addEventListener("click", async () => {
        g.off = !g.off;
        b.setAttribute("aria-pressed", String(!g.off));
        summarize();
        try { await saveProfile(p); } catch { /* kept in memory for this visit */ }
      });
      row.append(b);
    });
    cell.append(label, row);
    cells.push(cell);
  }
  grid.replaceChildren(...cells);
  if (missing.length) {
    const m = document.createElement("p");
    m.className = "missing";
    m.textContent = `Not learned yet: ${missing.join("  ")}. Those will be written in a stand-in font.`;
    grid.append(m);
  }
  summarize();
  $("profile-panel").hidden = false;
}

function summarize() {
  const p = state.profile;
  const learned = CHARSET.split("").filter((c) => (p.glyphs[c] || []).some((g) => !g.off)).length;
  $("profile-summary").textContent = `${learned} of ${CHARSET.length} characters learned`;
}

// ------------------------------------------------------------------ step 3: the document

function selectTab(which) {
  const pdf = which === "pdf";
  $("tab-pdf").setAttribute("aria-selected", String(pdf));
  $("tab-text").setAttribute("aria-selected", String(!pdf));
  $("source-pdf").hidden = !pdf;
  $("source-text").hidden = pdf;
  updateGenerate();
}
$("tab-pdf").addEventListener("click", () => selectTab("pdf"));
$("tab-text").addEventListener("click", () => selectTab("text"));
$("doc-text").addEventListener("input", updateGenerate);

const usingText = () => $("tab-text").getAttribute("aria-selected") === "true";

function paperFromPoints(w, h) {
  const long = Math.max(w, h);
  return Math.abs(long - 792) < Math.abs(long - 842) ? "letter" : "a4";
}

const localPaper = () => (/^en-(US|CA)|^es-(MX|US)$/.test(navigator.language || "") ? "letter" : "a4");

$("doc-input").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const status = $("write-status");
  state.source?.doc?.destroy();
  state.source = null;
  $("doc-name").textContent = "Choose a PDF or .txt file";
  updateGenerate();
  try {
    if (isPdfFile(file)) {
      if (file.size > LIMITS.docBytes) throw new Error("That PDF is over 50 MB.");
      if (!(await hasPdfMagic(file))) throw new Error("That file isn't a real PDF.");
      setStatus(status, [["busy", "Opening the PDF…"]]);
      const doc = await openPdf(new Uint8Array(await file.arrayBuffer()));
      const vp = (await doc.getPage(1)).getViewport({ scale: 1 });
      state.source = { kind: "pdf", doc, name: file.name, paper: paperFromPoints(vp.width, vp.height) };
      setStatus(status, []);
    } else if (file.type === "text/plain" || /\.txt$/i.test(file.name)) {
      if (file.size > LIMITS.txtBytes) throw new Error("That text file is over 2 MB.");
      const text = await file.text();
      if (text.length > LIMITS.textChars) throw new Error("That text file is too long.");
      state.source = { kind: "txt", text, name: file.name };
      setStatus(status, []);
    } else {
      throw new Error("Pick a PDF or a .txt file.");
    }
    $("doc-name").textContent = file.name;
  } catch (err) {
    setStatus(status, [["err", err.message]]);
  }
  updateGenerate();
});

function updateGenerate() {
  const hasSource = usingText() ? $("doc-text").value.trim().length > 0 : Boolean(state.source);
  $("generate").disabled = !state.profile || !hasSource || state.busy;
}

for (const id of ["ink", "paper"]) {
  $(id).addEventListener("click", (e) => {
    const b = e.target.closest("button[data-value]");
    if (b) pressGroup($(id), b.dataset.value);
  });
}

$("size").addEventListener("input", () => {
  $("size-out").textContent = `${Math.round(Number($("size").value) * 100)}%`;
});

function readOptions() {
  const size = Math.min(1.4, Math.max(0.5, Number($("size").value) || 1));
  const pagesRaw = Math.round(Number($("fit-pages").value));
  const fitPages = $("fit").checked ? Math.min(100, Math.max(1, Number.isFinite(pagesRaw) ? pagesRaw : 2)) : 0;
  const inkKey = pressed($("ink")) === "blue" ? "blue" : "black";
  let paper = pressed($("paper"));
  if (paper !== "a4" && paper !== "letter") paper = state.source?.kind === "pdf" && !usingText() ? state.source.paper : localPaper();
  return { size, fitPages, ink: INKS[inkKey], paper };
}

async function sourceBlocks() {
  if (usingText()) {
    const text = $("doc-text").value.slice(0, LIMITS.textChars);
    return { blocks: textToBlocks(text), name: "pasted text" };
  }
  const s = state.source;
  if (s.kind === "txt") return { blocks: textToBlocks(s.text), name: s.name };
  s.blocks ||= await pdfToBlocks(s.doc);
  return { blocks: s.blocks, name: s.name };
}

async function generate(seed) {
  if (state.busy || !state.profile) return;
  state.busy = true;
  updateGenerate();
  $("reshuffle").disabled = true;
  const status = $("write-status");
  try {
    setStatus(status, [["busy", "Reading the text…"]]);
    await tick();
    const { blocks, name } = await sourceBlocks();
    if (!blocks.length) throw new Error("There's no text to write.");
    const hand = new Hand(state.profile);
    const opts = readOptions();
    setStatus(status, [["busy", opts.fitPages ? "Finding the right size…" : "Writing…"]]);
    await tick();
    const out = layout(blocks, hand, { size: opts.size, paper: opts.paper, fitPages: opts.fitPages, seed });
    state.result = { ...opts, ...out, sizeAsked: opts.size, seed, name };
    showResult();
    const notes = [];
    if (out.unknown.size) {
      const chars = [...out.unknown.keys()].slice(0, 12).join(" ");
      const count = [...out.unknown.values()].reduce((a, b) => a + b, 0);
      notes.push(["note", `Left out ${count} character${count === 1 ? "" : "s"} it can't write: ${chars}`]);
    }
    setStatus(status, notes);
    $("reshuffle").hidden = false;
  } catch (err) {
    setStatus(status, [["err", err.message]]);
  } finally {
    state.busy = false;
    $("reshuffle").disabled = false;
    updateGenerate();
  }
}

$("generate").addEventListener("click", () => generate(randomSeed()));
$("reshuffle").addEventListener("click", () => generate(randomSeed()));

function showResult() {
  const r = state.result;
  const n = r.pages.length;
  let text = `${n} page${n === 1 ? "" : "s"}, ${r.paper === "a4" ? "A4" : "Letter"}`;
  if (r.fitPages && r.size < r.sizeAsked) text += `, writing shrunk to ${Math.round(r.size * 100)}% to fit`;
  $("result-summary").textContent = text;
  const split = $("download-split");
  split.hidden = n < 2 || n > SPLIT_MAX_PAGES;
  split.textContent = n === 2 ? "Front and back" : "Each page";

  const previews = r.pages.slice(0, PREVIEW_PAGES).map((page, i) => {
    const fig = document.createElement("figure");
    fig.className = "preview";
    const c = document.createElement("canvas");
    drawPage(c, page, r.paper, 3, r.ink);
    c.setAttribute("aria-label", `Page ${i + 1} preview`);
    const cap = document.createElement("span");
    cap.textContent = n === 2 ? (i ? "Back" : "Front") : `Page ${i + 1}`;
    fig.append(c, cap);
    return fig;
  });
  if (n > PREVIEW_PAGES) {
    const more = document.createElement("p");
    more.className = "muted small";
    more.textContent = `and ${n - PREVIEW_PAGES} more in the download`;
    previews.push(more);
  }
  $("previews").replaceChildren(...previews);
  $("result").hidden = false;
}

async function renderPdf(pages) {
  const r = state.result;
  const dpi = r.fitPages ? 300 : 200;
  const pxPerMm = dpi / 25.4;
  const [wMm, hMm] = PAPER[r.paper];
  const canvas = document.createElement("canvas");
  const out = [];
  for (const page of pages) {
    drawPage(canvas, page, r.paper, pxPerMm, r.ink);
    out.push({ jpeg: await canvasToJpeg(canvas, 0.88), widthPx: canvas.width, heightPx: canvas.height, widthMm: wMm, heightMm: hMm });
    await tick();
  }
  canvas.width = canvas.height = 0;
  return jpegPagesToPdf(out);
}

async function withButton(btn, label, fn) {
  const before = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try {
    await fn();
  } catch (err) {
    setStatus($("write-status"), [["err", err.message]]);
  } finally {
    btn.disabled = false;
    btn.textContent = before;
  }
}

$("download-all").addEventListener("click", (e) => withButton(e.currentTarget, "Making PDF…", async () => {
  const r = state.result;
  download(await renderPdf(r.pages), `${safeName(r.name)}_handwritten.pdf`);
}));

$("download-split").addEventListener("click", (e) => withButton(e.currentTarget, "Making PDFs…", async () => {
  const r = state.result;
  const base = safeName(r.name);
  for (let i = 0; i < r.pages.length; i++) {
    const tag = r.pages.length === 2 ? (i ? "back" : "front") : `page${i + 1}`;
    download(await renderPdf([r.pages[i]]), `${base}_handwritten_${tag}.pdf`);
    await new Promise((res) => setTimeout(res, 350));
  }
}));

// ------------------------------------------------------------------ start

for (const zone of document.querySelectorAll(".drop")) {
  zone.addEventListener("dragenter", () => zone.classList.add("over"));
  for (const ev of ["dragleave", "drop"]) zone.addEventListener(ev, () => zone.classList.remove("over"));
}

function looksLikeProfile(p) {
  return p && typeof p === "object" && p.app === "handwrite-pdf" && typeof p.ppm === "number" &&
    p.glyphs && typeof p.glyphs === "object" && !Array.isArray(p.glyphs);
}

(async () => {
  const saved = await loadProfile();
  if (looksLikeProfile(saved)) {
    try {
      await useProfile(saved, false);
    } catch {
      state.profile = null;
      $("profile-panel").hidden = true;
      setStatus($("learn-status"), [["err", "Your saved letters couldn't be read. Add your sheet again or import a profile file."]]);
    }
  }
  updateGenerate();
})();
