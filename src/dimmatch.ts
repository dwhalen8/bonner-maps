/**
 * Turn dimension text found on a drawing into a scale.
 *
 * Reading the text is the easy half. Telling an overall building dimension
 * from a room label or a window width is the hard half, so the trace does the
 * disambiguating: once the outline is drawn we know its width and height in
 * pixels, and the overall dimensions are the printed lengths that (a) sit
 * outside that outline and (b) give the same feet-per-pixel on both axes.
 */
export interface DimText {
  /** Text as read, e.g. `48'-0"`. */
  text: string;
  feet: number;
  /** h: reads left to right. v: reads bottom to top or top to bottom. */
  orient: "h" | "v";
  /** Centre of the text in drawing pixels. */
  x: number;
  y: number;
  /** Text height in pixels (its font size), used to judge how far apart words are. */
  size: number;
  /** Extent along the reading direction in pixels. */
  length: number;
  /** 0..1, how sure the reader is of the characters. PDF text layers are 1. */
  conf: number;
}

/** Normalise the marks OCR and CAD fonts use for feet and inches. */
export function normalizeDim(raw: string): string {
  return raw
    .replace(/[’‘′´`ʼ]/g, "'")
    .replace(/[”“″˝]/g, '"')
    .replace(/''/g, '"')
    .replace(/[–—−‐‑]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

// 48'  48'-0"  48' 6"  48'-6 1/2"  48'-0
const DIM_RE = /^(\d{1,3})\s*'\s*(?:-?\s*(\d{1,2})(?:\s+(\d{1,2})\s*\/\s*(\d{1,2}))?\s*"?)?$/;
// 48-0  48-6 1/2  (architectural shorthand with no marks)
const BARE_RE = /^(\d{1,3})\s*-\s*(\d{1,2})(?:\s+(\d{1,2})\s*\/\s*(\d{1,2}))?\s*"?$/;

export const MIN_DIM_FT = 5;
export const MAX_DIM_FT = 400;

/** Feet for a dimension string, or null when it is not one. Bare numbers are never dimensions. */
export function parseDimension(raw: string): number | null {
  const text = normalizeDim(raw);
  if (!text) return null;
  const m = text.match(DIM_RE) ?? text.match(BARE_RE);
  if (!m) return null;
  const feet = Number(m[1]);
  const inches = m[2] != null ? Number(m[2]) : 0;
  if (inches >= 12) return null;
  let frac = 0;
  if (m[3] != null && m[4] != null) {
    if (!Number(m[4]) || Number(m[3]) >= Number(m[4])) return null;
    frac = Number(m[3]) / Number(m[4]);
  }
  const total = feet + (inches + frac) / 12;
  if (total < MIN_DIM_FT || total > MAX_DIM_FT) return null;
  return total;
}

/** 48.5 → `48'-6"`: one way to show a dimension however the source spelled it. */
export function canonicalDim(feet: number): string {
  const eighths = Math.round(feet * 12 * 8);
  const ft = Math.floor(eighths / 96);
  const rem = (eighths - ft * 96) / 8;
  const whole = Math.floor(rem);
  const frac = Math.round((rem - whole) * 8);
  const fracText = frac ? ` ${frac % 2 ? frac : frac % 4 ? frac / 2 : frac / 4}/${frac % 2 ? 8 : frac % 4 ? 4 : 2}` : "";
  return `${ft}'-${whole}${fracText}"`;
}

export interface Rawish {
  text: string;
  x: number;
  y: number;
  /** Width along the reading direction, pixels. */
  w: number;
  /** Text height, pixels. */
  h: number;
  orient: "h" | "v";
  /** Vertical text that reads bottom to top: its first character has the larger y. */
  rev?: boolean;
  conf: number;
}

/**
 * Join text runs that belong to one dimension (`48'` + `-0"`) and keep the ones that parse.
 * Runs are grouped by orientation and baseline, then merged when they nearly touch.
 */
export function collectDimensions(runs: Rawish[]): DimText[] {
  const out: DimText[] = [];
  const emit = (text: string, x: number, y: number, w: number, h: number, orient: "h" | "v", conf: number) => {
    const feet = parseDimension(text);
    if (feet == null) return;
    out.push({ text: canonicalDim(feet), feet, orient, x, y, size: h, length: w, conf });
  };
  for (const [orient, rev] of [["h", false], ["v", false], ["v", true]] as const) {
    const mine = runs.filter((r) => r.orient === orient && Boolean(r.rev) === rev && r.text.trim());
    // Position along the reading direction (increasing as you read) and across it.
    const sign = rev ? -1 : 1;
    const along = (r: Rawish) => sign * (orient === "h" ? r.x : r.y);
    const across = (r: Rawish) => (orient === "h" ? r.y : r.x);
    const lines: Rawish[][] = [];
    for (const run of [...mine].sort((a, b) => across(a) - across(b))) {
      const line = lines.find((l) => Math.abs(across(l[0]) - across(run)) <= Math.max(run.h, l[0].h) * 0.6);
      if (line) line.push(run);
      else lines.push([run]);
    }
    for (const line of lines) {
      line.sort((a, b) => along(a) - along(b));
      // Every run alone, then every run of consecutive neighbours: `48'` `-0"` → `48'-0"`.
      for (let i = 0; i < line.length; i++) {
        let text = line[i].text;
        let lo = along(line[i]) - line[i].w / 2;
        let hi = along(line[i]) + line[i].w / 2;
        let conf = line[i].conf;
        const h = line[i].h;
        const cx = line[i].x;
        const cy = line[i].y;
        emit(text, cx, cy, hi - lo, h, orient, conf);
        for (let j = i + 1; j < line.length && j < i + 4; j++) {
          const gap = along(line[j]) - line[j].w / 2 - hi;
          if (gap > Math.max(h, line[j].h) * 0.9) break;
          text += (gap > h * 0.25 ? " " : "") + line[j].text;
          hi = along(line[j]) + line[j].w / 2;
          conf = Math.min(conf, line[j].conf);
          const mid = sign * ((lo + hi) / 2);
          emit(text, orient === "h" ? mid : cx, orient === "h" ? cy : mid, hi - lo, h, orient, conf);
        }
      }
    }
  }
  // Longest reading wins when a run and its merged form both parse (`48'` vs `48'-6"`).
  const keep: DimText[] = [];
  for (const d of out.sort((a, b) => b.length - a.length)) {
    const dup = keep.find(
      (k) => k.orient === d.orient && Math.hypot(k.x - d.x, k.y - d.y) < Math.max(k.size, d.size) * 2.5,
    );
    if (!dup) keep.push(d);
  }
  return keep;
}

export interface OutlineBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ScaleMatch {
  /** Feet per drawing pixel, from both overall dimensions (or the one found). */
  ftPerPx: number;
  /**
   * Feet per pixel along each axis. Equal to `ftPerPx` unless both overall dimensions were found and
   * agree within `AXIS_AGREE_HIGH`; then each axis is pinned so the outline's overall size equals the
   * printed dimensions exactly, absorbing the few pixels of error in where the corners were tapped.
   */
  sx: number;
  sy: number;
  h: DimText | null;
  v: DimText | null;
  /** Relative disagreement between the two axes, 0 when only one axis was available. */
  axisErr: number;
  /** high: both axes agree within 1.5% and sit outside the outline. check: anything weaker. */
  confidence: "high" | "check";
  /** Plain words for the person looking at it. */
  note: string;
}

export const AXIS_AGREE = 0.03;
export const AXIS_AGREE_HIGH = 0.015;

function outside(d: DimText, box: OutlineBox) {
  const pad = d.size * 0.5;
  return d.x < box.minX - pad || d.x > box.maxX + pad || d.y < box.minY - pad || d.y > box.maxY + pad;
}

/** Is `d` flush with the side of the outline it should measure (above/below for h, left/right for v)? */
function beside(d: DimText, box: OutlineBox) {
  if (d.orient === "h") return d.x >= box.minX - d.length && d.x <= box.maxX + d.length;
  return d.y >= box.minY - d.length && d.y <= box.maxY + d.length;
}

export interface MatchOptions {
  /**
   * Accept a single printed dimension when no two axes agree. Fine for text read straight out of a
   * PDF; not for OCR, where one misread digit would silently set the wrong scale.
   */
  allowLone?: boolean;
}

export function matchScale(box: OutlineBox, dims: DimText[], opts: MatchOptions = {}): ScaleMatch | null {
  const W = box.maxX - box.minX;
  const H = box.maxY - box.minY;
  if (W < 8 || H < 8 || !dims.length) return null;
  const hs = dims.filter((d) => d.orient === "h");
  const vs = dims.filter((d) => d.orient === "v");

  const preferred = (d: DimText) => outside(d, box) && beside(d, box);
  const pairs: { h: DimText; v: DimText; err: number; sx: number; sy: number; score: number }[] = [];
  for (const h of hs) {
    for (const v of vs) {
      const sx = h.feet / W;
      const sy = v.feet / H;
      const err = Math.abs(sx - sy) / ((sx + sy) / 2);
      if (err > AXIS_AGREE) continue;
      // Overall dimensions are the big ones, printed outside, and read cleanly.
      const score =
        (preferred(h) ? 2 : 0) +
        (preferred(v) ? 2 : 0) +
        (h.feet + v.feet) / 400 +
        (h.conf + v.conf) / 4 -
        err * 20;
      pairs.push({ h, v, err, sx, sy, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const best = pairs[0];
  if (best) {
    const ftPerPx = Math.sqrt(best.sx * best.sy);
    // A second, different pair that also fits means the picks are a guess, not a reading.
    const rival = pairs.find((p) => p !== best && Math.abs(Math.sqrt(p.sx * p.sy) / ftPerPx - 1) > 0.05);
    const pinned = best.err <= AXIS_AGREE_HIGH;
    const clean = preferred(best.h) && preferred(best.v) && best.err <= AXIS_AGREE_HIGH && !rival;
    return {
      ftPerPx,
      sx: pinned ? best.sx : ftPerPx,
      sy: pinned ? best.sy : ftPerPx,
      h: best.h,
      v: best.v,
      axisErr: best.err,
      confidence: clean ? "high" : "check",
      note: clean
        ? `Scale read from the printed ${best.h.text} × ${best.v.text}; the two axes agree within ${(best.err * 100).toFixed(1)}%, so the outline's overall size is set to them.`
        : rival
          ? `Scale read from ${best.h.text} × ${best.v.text}, but other printed dimensions would also fit. Check the wall lengths.`
          : `Scale read from ${best.h.text} × ${best.v.text} (axes within ${(best.err * 100).toFixed(1)}%). Check the wall lengths.`,
    };
  }

  // No pair agrees: fall back to the single best overall dimension, flagged as unchecked.
  if (opts.allowLone === false) return null;
  const lone = [...hs.filter(preferred), ...vs.filter(preferred)].sort((a, b) => b.feet - a.feet)[0];
  if (lone) {
    const px = lone.orient === "h" ? W : H;
    return {
      ftPerPx: lone.feet / px,
      sx: lone.feet / px,
      sy: lone.feet / px,
      h: lone.orient === "h" ? lone : null,
      v: lone.orient === "v" ? lone : null,
      axisErr: 0,
      confidence: "check",
      note: `Scale read from one printed dimension, ${lone.text}. Nothing on the other axis confirmed it, so check a second wall.`,
    };
  }
  return null;
}
