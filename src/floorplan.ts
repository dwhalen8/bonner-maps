/**
 * Floor-plan tracer.
 *
 * Open a drawing (image or PDF), set its scale from one dimensioned wall,
 * then tap the outside corners. The result is a footprint in real feet that
 * drops onto the map as a structure, with the drawing itself shown under it.
 */
import { matchScale, type DimText, type ScaleMatch } from "./dimmatch";
import { disposeOcr, readOcrDimensions, readPdfDimensions } from "./dimread";
import {
  dist,
  formatFt1,
  formatFtIn,
  openRing,
  parseFeet,
  ringArea,
  ringBounds,
  type XY,
} from "./plane";

export interface TraceResult {
  /** Open ring, feet east/north of the footprint's centre, drawing "up" = north. */
  footprintFt: XY[];
  /** Drawing corners TL, TR, BR, BL in the same feet. */
  imgQuadFt: XY[];
  image: Blob;
  widthFt: number;
  lengthFt: number;
  areaSqFt: number;
  /** How the scale was set, in words for the printed packet. */
  scaleBasis: string;
}

type Step = "scale" | "trace";

const HIT_PX = 16;
const TAP_SLOP_PX = 8;
const MAX_RENDER_PX = 3200;
const MAX_STORE_PX = 2000;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface PdfPage {
  getViewport(o: { scale: number }): { width: number; height: number; scale: number; transform: number[] };
  getTextContent(): Promise<{ items: unknown[] }>;
  render(o: Record<string, unknown>): { promise: Promise<void> };
}

interface PdfDoc {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
}

interface PdfRender {
  canvas: HTMLCanvasElement;
  page: PdfPage;
  scale: number;
}

async function openPdf(file: File): Promise<PdfDoc> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const worker = await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const data = new Uint8Array(await file.arrayBuffer());
  return (await pdfjs.getDocument({ data }).promise) as unknown as PdfDoc;
}

async function renderPdfPage(doc: PdfDoc, pageNo: number): Promise<PdfRender> {
  const page = await doc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(4, MAX_RENDER_PX / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  return { canvas, page, scale };
}

async function renderImage(file: File): Promise<HTMLCanvasElement> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("Could not read that image. Use a PDF, PNG, or JPEG (export HEIC as JPEG).");
  }
  const scale = Math.min(1, MAX_RENDER_PX / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas;
}

function toBlob(src: HTMLCanvasElement): Promise<Blob> {
  const scale = Math.min(1, MAX_STORE_PX / Math.max(src.width, src.height));
  const out = document.createElement("canvas");
  out.width = Math.round(src.width * scale);
  out.height = Math.round(src.height * scale);
  out.getContext("2d")!.drawImage(src, 0, 0, out.width, out.height);
  return new Promise((resolve, reject) => {
    out.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Could not save the drawing"))), "image/jpeg", 0.82);
  });
}

/** Snap `p` so the edge from `prev` runs along or square to the reference direction. */
export function snapSquare(prev: XY, p: XY, axis: XY): XY {
  const dx = p[0] - prev[0];
  const dy = p[1] - prev[1];
  const along = dx * axis[0] + dy * axis[1];
  const across = -dx * axis[1] + dy * axis[0];
  if (Math.abs(along) >= Math.abs(across)) {
    return [prev[0] + along * axis[0], prev[1] + along * axis[1]];
  }
  return [prev[0] - across * axis[1], prev[1] + across * axis[0]];
}

/** Move the last corner so the closing edge back to the first corner is square too. */
export function squareClose(pts: XY[], axis: XY): XY[] {
  if (pts.length < 4) return pts;
  const first = pts[0];
  const prev = pts[pts.length - 2];
  const last = pts[pts.length - 1];
  const u = (p: XY) => p[0] * axis[0] + p[1] * axis[1];
  const v = (p: XY) => -p[0] * axis[1] + p[1] * axis[0];
  const fromUV = (a: number, b: number): XY => [a * axis[0] - b * axis[1], a * axis[1] + b * axis[0]];
  const alongU = Math.abs(u(last) - u(prev)) >= Math.abs(v(last) - v(prev));
  const fixed = alongU ? fromUV(u(first), v(prev)) : fromUV(u(prev), v(first));
  return [...pts.slice(0, -1), fixed];
}

/** Image pixels → feet east/north of the outline's centre. `sx`/`sy` are feet per pixel along each axis. */
export function traceToFeet(ptsPx: XY[], sx: number, sy: number, imgW: number, imgH: number) {
  const b = ringBounds(ptsPx);
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const conv = (p: XY): XY => [(p[0] - cx) * sx, -(p[1] - cy) * sy];
  return {
    footprintFt: openRing(ptsPx).map(conv),
    imgQuadFt: [conv([0, 0]), conv([imgW, 0]), conv([imgW, imgH]), conv([0, imgH])],
    widthFt: (b.maxX - b.minX) * sx,
    lengthFt: (b.maxY - b.minY) * sy,
  };
}

let busy = false;

export async function openTracer(file: File): Promise<TraceResult | null> {
  if (busy) return null;
  busy = true;
  const modal = $("fp-modal");
  const canvas = $<HTMLCanvasElement>("fp-canvas");
  const msg = $("fp-msg");
  const lenInput = $<HTMLInputElement>("fp-len");
  const readout = $("fp-readout");
  const ctx = canvas.getContext("2d")!;

  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  let pdf: PdfDoc | null = null;
  let pageNo = 1;
  let src: HTMLCanvasElement;
  let pdfPage: PdfRender | null = null;
  try {
    if (isPdf) {
      pdf = await openPdf(file);
      pdfPage = await renderPdfPage(pdf, 1);
      src = pdfPage.canvas;
    } else {
      src = await renderImage(file);
    }
  } catch (err) {
    busy = false;
    throw err instanceof Error ? err : new Error("Could not open that file");
  }

  let step: Step = "scale";
  let scalePts: XY[] = [];
  let ftPerPx: number | null = null;
  // auto: scale comes from printed dimensions once the outline is closed. manual: two taps and a typed length.
  let scaleMode: "auto" | "manual" = "manual";
  let dims: DimText[] = [];
  let dimsFromPdfText = false;
  let dimsState: "reading" | "done" = "reading";
  let dimsNote = "Reading printed dimensions…";
  let dimsToken = 0;
  let match: ScaleMatch | null = null;
  let manualFeet = 0;
  let pts: XY[] = [];
  let closed = false;
  let square = true;
  const view = { k: 1, ox: 0, oy: 0 };

  const readDims = async () => {
    const token = ++dimsToken;
    dimsState = "reading";
    dims = [];
    match = null;
    let found: DimText[] = [];
    let how = "";
    let fromText = false;
    try {
      if (pdfPage) {
        found = await readPdfDimensions(pdfPage.page, pdfPage.scale);
        if (found.length) {
          how = "from the PDF's text";
          fromText = true;
        }
      }
      if (!found.length && token === dimsToken) {
        dimsNote = "Reading printed dimensions (OCR)…";
        sync();
        found = await readOcrDimensions(src, (m) => {
          if (token === dimsToken) {
            dimsNote = m;
            sync();
          }
        });
        if (found.length) how = "by OCR";
      }
    } catch {
      found = [];
      how = "";
    }
    if (token !== dimsToken) return;
    dims = found;
    dimsFromPdfText = fromText;
    dimsState = "done";
    dimsNote = found.length
      ? `Found ${found.length} printed dimension${found.length === 1 ? "" : "s"} ${how}.`
      : "No printed dimensions found.";
    // A text-layer PDF with a real set of dimensions goes straight to tracing.
    if (found.length >= 2 && how.includes("PDF") && step === "scale" && scalePts.length === 0) {
      scaleMode = "auto";
      step = "trace";
    }
    evaluate();
    sync();
  };

  /** Re-derive the scale from the outline as it stands. Cheap enough to run on every edit. */
  function evaluate() {
    if (scaleMode !== "auto") return;
    match = null;
    if (!closed || dimsState !== "done") {
      ftPerPx = null;
      return;
    }
    const b = ringBounds(pts);
    match = matchScale({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY }, dims, {
      allowLone: dimsFromPdfText,
    });
    ftPerPx = match ? match.ftPerPx : null;
  }

  /** Feet per pixel along x and y. Differs only when printed overall dimensions pin each axis. */
  const axisScale = (): [number, number] => {
    if (!ftPerPx) return [0, 0];
    return scaleMode === "auto" && match ? [match.sx, match.sy] : [ftPerPx, ftPerPx];
  };
  const lenFt = (a: XY, b: XY) => {
    const [sx, sy] = axisScale();
    return Math.hypot((b[0] - a[0]) * sx, (b[1] - a[1]) * sy);
  };

  const toScreen = (p: XY): XY => [p[0] * view.k + view.ox, p[1] * view.k + view.oy];
  const toImage = (p: XY): XY => [(p[0] - view.ox) / view.k, (p[1] - view.oy) / view.k];

  const fit = () => {
    const rect = canvas.getBoundingClientRect();
    view.k = Math.min(rect.width / src.width, rect.height / src.height) * 0.96;
    view.ox = (rect.width - src.width * view.k) / 2;
    view.oy = (rect.height - src.height * view.k) / 2;
  };

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    draw();
  };

  const axis = (): XY | null => {
    if (pts.length < 2) return null;
    const dx = pts[1][0] - pts[0][0];
    const dy = pts[1][1] - pts[0][1];
    const len = Math.hypot(dx, dy);
    return len > 0 ? [dx / len, dy / len] : null;
  };

  const label = (text: string, at: XY) => {
    ctx.font = "600 12px system-ui, sans-serif";
    const w = ctx.measureText(text).width + 8;
    ctx.fillStyle = "rgba(11,21,16,0.85)";
    ctx.fillRect(at[0] - w / 2, at[1] - 9, w, 18);
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, at[0], at[1]);
  };

  const dot = (p: XY, color: string, r = 6) => {
    const s = toScreen(p);
    ctx.beginPath();
    ctx.arc(s[0], s[1], r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#fff";
    ctx.stroke();
  };

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const rect = canvas.getBoundingClientRect();
    ctx.fillStyle = "#1a1f1c";
    ctx.fillRect(0, 0, rect.width, rect.height);
    ctx.imageSmoothingEnabled = view.k < 2;
    ctx.drawImage(src, view.ox, view.oy, src.width * view.k, src.height * view.k);

    if (dimsState === "done" && dims.length && (scaleMode === "auto" || step === "scale")) {
      for (const d of dims) {
        const chosen = match != null && (match.h === d || match.v === d);
        const w = d.orient === "h" ? d.length : d.size;
        const h = d.orient === "h" ? d.size : d.length;
        const a = toScreen([d.x - w / 2, d.y - h / 2]);
        const b = toScreen([d.x + w / 2, d.y + h / 2]);
        ctx.lineWidth = chosen ? 3 : 1.5;
        ctx.strokeStyle = chosen ? "#2a9d8f" : "rgba(0,150,199,0.75)";
        ctx.setLineDash(chosen ? [] : [4, 3]);
        ctx.strokeRect(a[0] - 3, a[1] - 3, b[0] - a[0] + 6, b[1] - a[1] + 6);
        ctx.setLineDash([]);
      }
    }

    if (scalePts.length) {
      ctx.strokeStyle = "#0096c7";
      ctx.lineWidth = 2.5;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      scalePts.forEach((p, i) => {
        const s = toScreen(p);
        if (i) ctx.lineTo(s[0], s[1]);
        else ctx.moveTo(s[0], s[1]);
      });
      ctx.stroke();
      ctx.setLineDash([]);
      for (const p of scalePts) dot(p, "#0096c7", step === "scale" ? 6 : 4);
      if (scalePts.length === 2 && ftPerPx) {
        const a = toScreen(scalePts[0]);
        const b = toScreen(scalePts[1]);
        label(formatFtIn(lenFt(scalePts[0], scalePts[1])), [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 14]);
      }
    }

    if (pts.length) {
      ctx.strokeStyle = "#e63946";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      pts.forEach((p, i) => {
        const s = toScreen(p);
        if (i) ctx.lineTo(s[0], s[1]);
        else ctx.moveTo(s[0], s[1]);
      });
      if (closed) {
        ctx.closePath();
        ctx.fillStyle = "rgba(230,57,70,0.16)";
        ctx.fill();
      }
      ctx.stroke();
      pts.forEach((p, i) => dot(p, i === 0 && !closed ? "#ffd166" : "#e63946"));
      if (ftPerPx) {
        const n = pts.length;
        const last = closed ? n : n - 1;
        for (let i = 0; i < last; i++) {
          const a = pts[i];
          const b = pts[(i + 1) % n];
          const sa = toScreen(a);
          const sb = toScreen(b);
          if (Math.hypot(sb[0] - sa[0], sb[1] - sa[1]) < 44) continue;
          label(formatFtIn(lenFt(a, b)), [(sa[0] + sb[0]) / 2, (sa[1] + sb[1]) / 2]);
        }
      }
    }
  }

  function sync() {
    evaluate();
    $("fp-step-scale").hidden = step !== "scale";
    $("fp-step-trace").hidden = step !== "trace";
    $("fp-pages").hidden = !pdf || pdf.numPages < 2;
    if (pdf) $("fp-page-label").textContent = `Page ${pageNo} of ${pdf.numPages}`;
    $<HTMLButtonElement>("fp-set-scale").disabled = scalePts.length < 2;
    $<HTMLButtonElement>("fp-undo").disabled = !pts.length;
    const waiting = scaleMode === "auto" && closed && dimsState === "reading";
    $<HTMLButtonElement>("fp-use").disabled = !closed || !ftPerPx || waiting;
    $<HTMLButtonElement>("fp-auto").hidden = !(dimsState === "done" && dims.length > 0) || scaleMode === "auto";
    $<HTMLButtonElement>("fp-rescale").textContent = scaleMode === "auto" ? "Set scale by hand" : "Redo scale";
    if (step === "scale") {
      const printed =
        dimsState === "reading"
          ? ` ${dimsNote}`
          : dims.length
            ? ` ${dimsNote} Or trace the outline first and let the printed dimensions set the scale.`
            : ` ${dimsNote}`;
      msg.textContent =
        scalePts.length < 2
          ? `Step 1 of 2 · Tap both ends of one wall whose length is printed on the drawing. Pinch or scroll to zoom in first.${printed}`
          : "Type that wall's length, then Set scale. Drag an end to fine-tune it.";
    } else if (!closed) {
      msg.textContent = pts.length
        ? pts.length < 3
          ? "Keep tapping corners in order around the outside."
          : "Tap the first corner (yellow) to close the outline."
        : scaleMode === "auto"
          ? `Step 1 of 1 · Tap each outside corner in order, around the outermost edge the county measures from (walls, decks, covered porches). The scale comes from the printed dimensions. ${dimsNote}`
          : "Step 2 of 2 · Tap each outside corner in order. Trace the outermost edge the county measures from: walls, plus decks and covered porches.";
    } else if (scaleMode === "auto") {
      if (waiting) msg.textContent = `Reading printed dimensions… ${dimsNote}`;
      else if (match) {
        msg.textContent = `${match.note}${match.confidence === "check" ? " " : " Drag a corner to adjust."}`;
      } else {
        // Nothing usable: fall back to the manual scale, keeping the outline.
        msg.textContent =
          "Could not match the printed dimensions to this outline (are the outermost dimensions on the sheet? is the outline the whole building?). Set the scale by hand.";
      }
    } else {
      msg.textContent = "Check the wall lengths against the drawing. Drag a corner to adjust, then Use this outline.";
    }
    if (ftPerPx && closed) {
      const b = ringBounds(pts);
      const [sx, sy] = axisScale();
      readout.textContent = `${formatFt1((b.maxX - b.minX) * sx)} × ${formatFt1((b.maxY - b.minY) * sy)} overall · ${Math.round(ringArea(pts) * sx * sy).toLocaleString()} sq ft`;
    } else if (ftPerPx) {
      readout.textContent = `Scale set · 1 ft = ${(1 / ftPerPx).toFixed(1)} px`;
    } else {
      readout.textContent = "";
    }
    draw();
  }

  // ----- pointer handling: tap to add, drag a corner to adjust, drag elsewhere to pan, pinch to zoom
  const pointers = new Map<number, XY>();
  let downAt: XY | null = null;
  let moved = false;
  let dragging: { list: XY[]; index: number } | null = null;
  let pinch: { d: number; mid: XY } | null = null;

  const local = (e: PointerEvent | WheelEvent): XY => {
    const rect = canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };

  const hitVertex = (at: XY) => {
    const lists = step === "scale" ? [scalePts] : [pts];
    for (const list of lists) {
      for (let i = 0; i < list.length; i++) {
        const s = toScreen(list[i]);
        if (Math.hypot(s[0] - at[0], s[1] - at[1]) <= HIT_PX) return { list, index: i };
      }
    }
    return null;
  };

  const zoomAt = (at: XY, factor: number) => {
    const before = toImage(at);
    view.k = Math.max(0.05, Math.min(40, view.k * factor));
    view.ox = at[0] - before[0] * view.k;
    view.oy = at[1] - before[1] * view.k;
  };

  const tap = (at: XY) => {
    const p = toImage(at);
    if (step === "scale") {
      if (scalePts.length >= 2) scalePts = [];
      scalePts.push(p);
      if (scalePts.length === 2) lenInput.focus();
      return;
    }
    if (closed) return;
    if (pts.length >= 3) {
      const first = toScreen(pts[0]);
      if (Math.hypot(first[0] - at[0], first[1] - at[1]) <= HIT_PX) {
        const ax = axis();
        if (square && ax) pts = squareClose(pts, ax);
        closed = true;
        return;
      }
    }
    const ax = axis();
    pts.push(square && ax && pts.length >= 2 ? snapSquare(pts[pts.length - 1], p, ax) : p);
  };

  const onDown = (e: PointerEvent) => {
    canvas.setPointerCapture(e.pointerId);
    const at = local(e);
    pointers.set(e.pointerId, at);
    if (pointers.size === 1) {
      downAt = at;
      moved = false;
      dragging = hitVertex(at);
      // The first corner doubles as the close target; a plain tap on it closes.
      if (dragging && step === "trace" && !closed && dragging.index === 0 && pts.length >= 3) dragging = null;
    } else if (pointers.size === 2) {
      dragging = null;
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(b[0] - a[0], b[1] - a[1]), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
      moved = true;
    }
  };
  const onMove = (e: PointerEvent) => {
    if (!pointers.has(e.pointerId)) return;
    const at = local(e);
    const prev = pointers.get(e.pointerId)!;
    pointers.set(e.pointerId, at);
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const mid: XY = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      if (pinch.d > 0) zoomAt(mid, d / pinch.d);
      view.ox += mid[0] - pinch.mid[0];
      view.oy += mid[1] - pinch.mid[1];
      pinch = { d, mid };
      draw();
      return;
    }
    if (!downAt) return;
    if (!moved && Math.hypot(at[0] - downAt[0], at[1] - downAt[1]) < TAP_SLOP_PX) return;
    moved = true;
    if (dragging) {
      dragging.list[dragging.index] = toImage(at);
      if (dragging.list === scalePts) ftPerPx = null;
      sync();
      return;
    }
    view.ox += at[0] - prev[0];
    view.oy += at[1] - prev[1];
    draw();
  };
  const onUp = (e: PointerEvent) => {
    const at = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) {
      if (at && downAt && !moved) tap(at);
      downAt = null;
      dragging = null;
      sync();
    }
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    zoomAt(local(e), Math.exp(-e.deltaY * 0.0015));
    draw();
  };

  const setScale = () => {
    if (scalePts.length < 2) return;
    const feet = parseFeet(lenInput.value);
    const px = dist(scalePts[0], scalePts[1]);
    if (!feet || px < 4) {
      msg.textContent = `Type the wall length like 40, 40.5, or 40' 6".`;
      return;
    }
    ftPerPx = feet / px;
    manualFeet = feet;
    scaleMode = "manual";
    step = "trace";
    sync();
  };

  const loadPage = async (n: number) => {
    if (!pdf) return;
    pageNo = Math.max(1, Math.min(pdf.numPages, n));
    msg.textContent = "Loading page…";
    pdfPage = await renderPdfPage(pdf, pageNo);
    src = pdfPage.canvas;
    scalePts = [];
    pts = [];
    closed = false;
    ftPerPx = null;
    scaleMode = "manual";
    step = "scale";
    fit();
    sync();
    void readDims();
  };

  return new Promise<TraceResult | null>((resolve) => {
    const ac = new AbortController();
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement | Window,
      type: K | string,
      fn: (e: never) => void,
      opts: AddEventListenerOptions = {},
    ) => el.addEventListener(type, fn as EventListener, { ...opts, signal: ac.signal });

    const close = (result: TraceResult | null) => {
      dimsToken++;
      ac.abort();
      modal.hidden = true;
      busy = false;
      void disposeOcr();
      resolve(result);
    };

    on(canvas, "pointerdown", onDown);
    on(canvas, "pointermove", onMove);
    on(canvas, "pointerup", onUp);
    on(canvas, "pointercancel", onUp);
    on(canvas, "wheel", onWheel, { passive: false });
    on(window, "resize", resize);
    on($("fp-close"), "click", () => close(null));
    on($("fp-set-scale"), "click", setScale);
    on(lenInput, "keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        setScale();
      }
    });
    on($("fp-rescale"), "click", () => {
      scaleMode = "manual";
      ftPerPx = null;
      match = null;
      scalePts = [];
      step = "scale";
      sync();
    });
    on($("fp-auto"), "click", () => {
      scaleMode = "auto";
      ftPerPx = null;
      scalePts = [];
      step = "trace";
      sync();
    });
    on($("fp-undo"), "click", () => {
      if (closed) closed = false;
      else pts.pop();
      sync();
    });
    on($("fp-square"), "change", (e: Event) => {
      square = (e.target as HTMLInputElement).checked;
    });
    on($("fp-fit"), "click", () => {
      fit();
      draw();
    });
    on($("fp-prev"), "click", () => void loadPage(pageNo - 1));
    on($("fp-next"), "click", () => void loadPage(pageNo + 1));
    on($("fp-use"), "click", async () => {
      if (!closed || !ftPerPx) return;
      const [sx, sy] = axisScale();
      const feet = traceToFeet(pts, sx, sy, src.width, src.height);
      try {
        const image = await toBlob(src);
        const basis =
          scaleMode === "auto" && match
            ? match.note
            : `Scale set by hand from a wall of ${formatFtIn(manualFeet)}.`;
        close({
          ...feet,
          image,
          areaSqFt: ringArea(feet.footprintFt),
          scaleBasis: basis,
        });
      } catch (err) {
        msg.textContent = err instanceof Error ? err.message : "Could not save the drawing";
      }
    });

    lenInput.value = "";
    $<HTMLInputElement>("fp-square").checked = true;
    modal.hidden = false;
    resize();
    fit();
    sync();
    void readDims();
  });
}

// ----- on-device image store (drawings can be several MB; plan docs stay small)

const IMG_DB = "bonner-floorplans";

function imgDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IMG_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("images")) req.result.createObjectStore("images");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function imgTx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await imgDb();
  return new Promise((resolve, reject) => {
    const req = run(db.transaction("images", mode).objectStore("images"));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveFloorImage(id: string, blob: Blob): Promise<void> {
  try {
    await imgTx("readwrite", (s) => s.put(blob, id));
  } catch {
    /* private mode: outline still works without the picture */
  }
}

export async function loadFloorImage(id: string): Promise<Blob | null> {
  try {
    return ((await imgTx("readonly", (s) => s.get(id))) as Blob | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function deleteFloorImage(id: string): Promise<void> {
  try {
    await imgTx("readwrite", (s) => s.delete(id));
  } catch {
    /* ignore */
  }
}
