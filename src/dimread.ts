/**
 * Find printed dimensions on a drawing.
 *
 * A PDF made from CAD or a drafting program carries its dimension text as real
 * text, which is read exactly. A photo, a scan, or a PDF that is only a picture
 * goes through OCR in the browser; nothing is uploaded anywhere.
 */
import { collectDimensions, type DimText, type Rawish } from "./dimmatch";

export type DimSource = "pdf-text" | "ocr" | "none";

export interface DimReading {
  dims: DimText[];
  source: DimSource;
}

interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

interface PdfPageLike {
  getViewport(o: { scale: number }): { width: number; height: number; scale: number; transform: number[] };
  getTextContent(): Promise<{ items: unknown[] }>;
}

function isTextItem(item: unknown): item is PdfTextItem {
  return Boolean(item) && typeof (item as PdfTextItem).str === "string" && Array.isArray((item as PdfTextItem).transform);
}

/** Dimensions from a PDF page's own text, positioned in the pixels of the rendered canvas. */
export async function readPdfDimensions(page: PdfPageLike, renderScale: number): Promise<DimText[]> {
  const viewport = page.getViewport({ scale: renderScale });
  const content = await page.getTextContent();
  const vt = viewport.transform;
  const runs: Rawish[] = [];
  for (const item of content.items) {
    if (!isTextItem(item) || !item.str.trim()) continue;
    const t = item.transform;
    // Page space → canvas pixels.
    const m = [
      vt[0] * t[0] + vt[2] * t[1],
      vt[1] * t[0] + vt[3] * t[1],
      vt[0] * t[2] + vt[2] * t[3],
      vt[1] * t[2] + vt[3] * t[3],
      vt[0] * t[4] + vt[2] * t[5] + vt[4],
      vt[1] * t[4] + vt[3] * t[5] + vt[5],
    ];
    const dirLen = Math.hypot(m[0], m[1]);
    if (dirLen === 0) continue;
    const w = item.width * renderScale;
    const h = Math.hypot(m[2], m[3]);
    const ux = m[0] / dirLen;
    const uy = m[1] / dirLen;
    const cx = m[4] + ux * (w / 2) + m[2] / 2;
    const cy = m[5] + uy * (w / 2) + m[3] / 2;
    const deg = (Math.atan2(uy, ux) * 180) / Math.PI;
    let orient: "h" | "v" | null = null;
    let rev = false;
    if (Math.abs(deg) <= 12 || Math.abs(deg) >= 168) orient = "h";
    else if (Math.abs(Math.abs(deg) - 90) <= 12) {
      orient = "v";
      rev = deg < 0; // screen y grows downward: -90° reads upward
    }
    if (!orient) continue;
    runs.push({ text: item.str, x: cx, y: cy, w, h, orient, rev, conf: 1 });
  }
  return collectDimensions(runs);
}

// ----- OCR

interface OcrWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

let workerPromise: Promise<import("tesseract.js").Worker> | null = null;

function ocrBase() {
  return new URL(`${import.meta.env.BASE_URL}ocr/`, window.location.href).href.replace(/\/$/, "");
}

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker, PSM } = await import("tesseract.js");
      const base = ocrBase();
      const worker = await createWorker("eng", 1, {
        workerPath: `${base}/worker.min.js`,
        corePath: base,
        langPath: base,
        gzip: true,
        workerBlobURL: false,
      });
      await worker.setParameters({
        tessedit_char_whitelist: `0123456789'"-/ `,
        tessedit_pageseg_mode: PSM.SPARSE_TEXT,
        preserve_interword_spaces: "1",
      });
      return worker;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

export async function disposeOcr() {
  const pending = workerPromise;
  workerPromise = null;
  try {
    await (await pending)?.terminate();
  } catch {
    /* already gone */
  }
}

function wordsOf(blocks: unknown): OcrWord[] {
  const out: OcrWord[] = [];
  type B = { paragraphs?: { lines?: { words?: OcrWord[] }[] }[] };
  for (const block of (blocks as B[] | null) ?? []) {
    for (const para of block.paragraphs ?? []) {
      for (const line of para.lines ?? []) out.push(...(line.words ?? []));
    }
  }
  return out;
}

function rotated90(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = src.height;
  out.height = src.width;
  const ctx = out.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, out.width, out.height);
  // Clockwise: source (x, y) lands at (H - y, x).
  ctx.translate(out.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(src, 0, 0);
  return out;
}

/** OCR a rendered drawing, upright and turned, and return the dimensions in the canvas's own pixels. */
export async function readOcrDimensions(
  canvas: HTMLCanvasElement,
  onProgress?: (msg: string) => void,
): Promise<DimText[]> {
  const worker = await getWorker();
  const runs: Rawish[] = [];

  // The engine reads text best when it is roughly 20–40 px tall, and drops characters when it is much
  // bigger or smaller (48'-0" came back as 28-0", 20'-0" as 2 + '-0"). A drawing's text size is not
  // known, so read at two sizes and keep whatever parses. Confidence scores are unreliable, so no word
  // is filtered on them; only text that parses as a dimension survives.
  const longSide = Math.max(canvas.width, canvas.height);
  const factors = longSide < 1400 ? [2, 1.3] : longSide < 2200 ? [1.5, 0.8] : [1, 0.55];
  const resize = (src: HTMLCanvasElement, f: number) => {
    if (f === 1) return src;
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(src.width * f));
    out.height = Math.max(1, Math.round(src.height * f));
    const ctx = out.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, out.width, out.height);
    return out;
  };

  // Words are assembled into dimensions one pass at a time: pieces from different passes are not
  // neighbours of each other, and joining them invents numbers (3 + 36'-0" → 336'-0").
  const all: DimText[] = [];
  const H = canvas.height;
  const turnedFull = rotated90(canvas);
  let step = 0;
  const total = factors.length * 2;
  for (const f of factors) {
    onProgress?.(`Reading dimensions (OCR ${++step}/${total})…`);
    const pass = await worker.recognize(resize(canvas, f), {}, { blocks: true });
    runs.length = 0;
    for (const w of wordsOf(pass.data.blocks)) {
      const bw = (w.bbox.x1 - w.bbox.x0) / f;
      const bh = (w.bbox.y1 - w.bbox.y0) / f;
      if (bw <= 0 || bh <= 0) continue;
      runs.push({
        text: w.text,
        x: (w.bbox.x0 + w.bbox.x1) / 2 / f,
        y: (w.bbox.y0 + w.bbox.y1) / 2 / f,
        w: bw,
        h: bh,
        orient: "h",
        conf: w.confidence / 100,
      });
    }
    all.push(...collectDimensions(runs));
    runs.length = 0;
    onProgress?.(`Reading vertical dimensions (OCR ${++step}/${total})…`);
    const side = await worker.recognize(resize(turnedFull, f), {}, { blocks: true });
    for (const w of wordsOf(side.data.blocks)) {
      const bw = (w.bbox.x1 - w.bbox.x0) / f;
      const bh = (w.bbox.y1 - w.bbox.y0) / f;
      if (bw <= 0 || bh <= 0) continue;
      // Turned image (x', y') ← original (x, y): x' = H - y, y' = x.
      const cxT = (w.bbox.x0 + w.bbox.x1) / 2 / f;
      const cyT = (w.bbox.y0 + w.bbox.y1) / 2 / f;
      runs.push({
        text: w.text,
        x: cyT,
        y: H - cxT,
        w: bw,
        h: bh,
        orient: "v",
        // Text that reads left-to-right after a clockwise turn read bottom-to-top before it.
        rev: true,
        conf: w.confidence / 100,
      });
    }
    all.push(...collectDimensions(runs));
  }
  // The same printed number read at both sizes is one dimension; different readings stay separate
  // candidates, and the matcher decides which (if any) agrees with the outline.
  const keep: DimText[] = [];
  for (const d of all) {
    const dup = keep.find(
      (k) =>
        k.orient === d.orient &&
        Math.abs(k.feet - d.feet) < 1e-6 &&
        Math.hypot(k.x - d.x, k.y - d.y) < Math.max(k.size, d.size) * 3,
    );
    if (!dup) keep.push(d);
  }
  return keep;
}
