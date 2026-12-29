/**
 * Local tangent-plane math in feet on the WGS84 ellipsoid.
 *
 * Site-plan distances are short (hundreds of feet), so everything is measured
 * in a flat east/north plane anchored near the parcel. Using the ellipsoid's
 * own radii at this latitude keeps the plane within a few hundredths of a foot
 * per 1,000 ft, where a mean-radius sphere is off by about 3 ft per 1,000 ft
 * east–west at Bonner County's latitude.
 */

export type XY = [number, number];
type LngLat = number[];

const WGS84_A = 6378137;
const WGS84_E2 = 0.00669437999014;
const FT_PER_M = 1 / 0.3048;

export interface Plane {
  lng0: number;
  lat0: number;
  ftPerDegLng: number;
  ftPerDegLat: number;
}

export function makePlane(origin: LngLat): Plane {
  const lat = (origin[1] * Math.PI) / 180;
  const s2 = Math.sin(lat) ** 2;
  const w = Math.sqrt(1 - WGS84_E2 * s2);
  const meridional = (WGS84_A * (1 - WGS84_E2)) / (w * w * w);
  const primeVertical = WGS84_A / w;
  const rad = Math.PI / 180;
  return {
    lng0: origin[0],
    lat0: origin[1],
    ftPerDegLng: primeVertical * Math.cos(lat) * rad * FT_PER_M,
    ftPerDegLat: meridional * rad * FT_PER_M,
  };
}

export function toXY(plane: Plane, p: LngLat): XY {
  return [(p[0] - plane.lng0) * plane.ftPerDegLng, (p[1] - plane.lat0) * plane.ftPerDegLat];
}

export function toLngLat(plane: Plane, p: XY): [number, number] {
  return [plane.lng0 + p[0] / plane.ftPerDegLng, plane.lat0 + p[1] / plane.ftPerDegLat];
}

/** Ellipsoidal ground distance in feet between two nearby lng/lat points. */
export function feetBetweenLngLat(a: LngLat, b: LngLat): number {
  const plane = makePlane([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  const [ax, ay] = toXY(plane, a);
  const [bx, by] = toXY(plane, b);
  return Math.hypot(bx - ax, by - ay);
}

export function dist(a: XY, b: XY) {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Rotate clockwise from north by `deg`, matching compass bearings. */
export function rotateCw(p: XY, deg: number): XY {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  return [p[0] * c + p[1] * s, -p[0] * s + p[1] * c];
}

/** Compass bearing (0 = north, 90 = east) of the vector a→b. */
export function bearingXY(a: XY, b: XY) {
  return ((Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI + 360) % 360;
}

export function signedArea(ring: XY[]) {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

/** Drop a duplicated closing vertex so rings are stored open. */
export function openRing(ring: XY[]): XY[] {
  if (ring.length > 1 && dist(ring[0], ring[ring.length - 1]) < 1e-6) return ring.slice(0, -1);
  return ring;
}

export function closestOnSegment(p: XY, a: XY, b: XY): XY {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return a;
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return [a[0] + t * dx, a[1] + t * dy];
}

function cross(o: XY, a: XY, b: XY) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

export function segmentsIntersect(a: XY, b: XY, c: XY, d: XY) {
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

export interface Closest {
  dist: number;
  /** Point on the first segment / ring. */
  from: XY;
  /** Point on the second segment / line. */
  to: XY;
}

/** Exact minimum distance between two segments, with the closest pair. */
export function segSegClosest(a: XY, b: XY, c: XY, d: XY): Closest {
  if (segmentsIntersect(a, b, c, d)) {
    const r: XY = [b[0] - a[0], b[1] - a[1]];
    const s: XY = [d[0] - c[0], d[1] - c[1]];
    const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / (r[0] * s[1] - r[1] * s[0]);
    const hit: XY = [a[0] + t * r[0], a[1] + t * r[1]];
    return { dist: 0, from: hit, to: hit };
  }
  const cands: Closest[] = [];
  for (const p of [a, b]) {
    const q = closestOnSegment(p, c, d);
    cands.push({ dist: dist(p, q), from: p, to: q });
  }
  for (const q of [c, d]) {
    const p = closestOnSegment(q, a, b);
    cands.push({ dist: dist(p, q), from: p, to: q });
  }
  let best = cands[0];
  for (const cand of cands) if (cand.dist < best.dist) best = cand;
  return best;
}

/** Minimum distance from an open ring's boundary to a polyline. */
export function ringToPathClosest(ring: XY[], path: XY[]): Closest {
  let best: Closest = { dist: Infinity, from: ring[0], to: path[0] };
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    for (let j = 0; j < path.length - 1; j++) {
      const hit = segSegClosest(a, b, path[j], path[j + 1]);
      if (hit.dist < best.dist) best = hit;
    }
  }
  return best;
}

export function pointInRing(p: XY, ring: XY[]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Offset an open ring outward by `feet` with square (mitred) corners, the way
 * an eave line runs around a roof. A square corner reaches farther toward a
 * lot line than a rounded buffer, so this is the conservative projection.
 * Very sharp corners are capped at 4× the offset.
 */
export function offsetRing(ringIn: XY[], feet: number): XY[] {
  const ring = openRing(ringIn);
  if (!(feet > 0) || ring.length < 3) return ring;
  const ccw = signedArea(ring) > 0;
  const n = ring.length;
  const out: XY[] = [];
  const normal = (a: XY, b: XY): XY => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return ccw ? [dy / len, -dx / len] : [-dy / len, dx / len];
  };
  for (let i = 0; i < n; i++) {
    const prev = ring[(i - 1 + n) % n];
    const cur = ring[i];
    const next = ring[(i + 1) % n];
    const n1 = normal(prev, cur);
    const n2 = normal(cur, next);
    const bx = n1[0] + n2[0];
    const by = n1[1] + n2[1];
    const blen = Math.hypot(bx, by);
    if (blen < 1e-9) {
      out.push([cur[0] + n1[0] * feet, cur[1] + n1[1] * feet]);
      continue;
    }
    const ux = bx / blen;
    const uy = by / blen;
    const cosHalf = ux * n1[0] + uy * n1[1];
    const reach = Math.min(feet / Math.max(cosHalf, 1e-6), feet * 4);
    out.push([cur[0] + ux * reach, cur[1] + uy * reach]);
  }
  return out;
}

export function ringArea(ring: XY[]) {
  return Math.abs(signedArea(openRing(ring)));
}

export function ringBounds(ring: XY[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of ring) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

export interface LotLine {
  /** Polyline of the merged run of near-straight parcel edges. */
  path: XY[];
  lengthFt: number;
  bearing: number;
  mid: XY;
}

function turnDeg(a: number, b: number) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Split a parcel ring into lot lines. The county digitizes a straight
 * boundary as several short edges; consecutive edges that keep the same
 * heading (within `toleranceDeg`) are one property line.
 */
export function lotLines(ringIn: XY[], toleranceDeg = 3): LotLine[] {
  const ring = openRing(ringIn).filter((p, i, arr) => dist(p, arr[(i + 1) % arr.length]) > 0.05);
  const n = ring.length;
  if (n < 3) return [];
  const heading = (i: number) => bearingXY(ring[i], ring[(i + 1) % n]);
  // Start at a real corner so a straight run is not split across the seam.
  let start = 0;
  for (let i = 0; i < n; i++) {
    if (turnDeg(heading((i - 1 + n) % n), heading(i)) > toleranceDeg) {
      start = i;
      break;
    }
  }
  const lines: LotLine[] = [];
  let path: XY[] = [ring[start]];
  let runHeading = heading(start);
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    const h = heading(i);
    if (path.length > 1 && turnDeg(runHeading, h) > toleranceDeg) {
      lines.push(finishLine(path));
      path = [ring[i]];
      runHeading = h;
    }
    path.push(ring[(i + 1) % n]);
  }
  lines.push(finishLine(path));
  return lines;
}

function finishLine(path: XY[]): LotLine {
  let lengthFt = 0;
  for (let i = 0; i < path.length - 1; i++) lengthFt += dist(path[i], path[i + 1]);
  // Midpoint along the run, not the chord, so labels sit on the line.
  let walked = 0;
  let mid = path[0];
  for (let i = 0; i < path.length - 1; i++) {
    const seg = dist(path[i], path[i + 1]);
    if (walked + seg >= lengthFt / 2) {
      const t = seg ? (lengthFt / 2 - walked) / seg : 0;
      mid = [path[i][0] + (path[i + 1][0] - path[i][0]) * t, path[i][1] + (path[i + 1][1] - path[i][1]) * t];
      break;
    }
    walked += seg;
  }
  return { path, lengthFt, bearing: bearingXY(path[0], path[path.length - 1]), mid };
}

export interface RigidFit {
  /** Counter-clockwise rotation in radians about the origin, then translate. */
  theta: number;
  tx: number;
  ty: number;
  /** Per-pair leftover miss after the fit, feet. */
  residuals: number[];
  rmsFt: number;
}

/**
 * Best rigid move (shift, plus rotation when there are two or more pairs)
 * taking `from[i]` onto `to[i]`. No scaling: the lot keeps its recorded shape.
 */
export function fitRigid(from: XY[], to: XY[]): RigidFit {
  const n = Math.min(from.length, to.length);
  if (n === 0) return { theta: 0, tx: 0, ty: 0, residuals: [], rmsFt: 0 };
  const mean = (pts: XY[]): XY => [
    pts.slice(0, n).reduce((s, p) => s + p[0], 0) / n,
    pts.slice(0, n).reduce((s, p) => s + p[1], 0) / n,
  ];
  const cf = mean(from);
  const ct = mean(to);
  let theta = 0;
  if (n >= 2) {
    let sin = 0;
    let cos = 0;
    for (let i = 0; i < n; i++) {
      const ax = from[i][0] - cf[0];
      const ay = from[i][1] - cf[1];
      const bx = to[i][0] - ct[0];
      const by = to[i][1] - ct[1];
      sin += ax * by - ay * bx;
      cos += ax * bx + ay * by;
    }
    theta = Math.atan2(sin, cos);
  }
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const tx = ct[0] - (cf[0] * c - cf[1] * s);
  const ty = ct[1] - (cf[0] * s + cf[1] * c);
  const fit: RigidFit = { theta, tx, ty, residuals: [], rmsFt: 0 };
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const moved = applyRigid(fit, from[i]);
    const miss = dist(moved, to[i]);
    fit.residuals.push(miss);
    sum += miss * miss;
  }
  fit.rmsFt = Math.sqrt(sum / n);
  return fit;
}

export function applyRigid(fit: Pick<RigidFit, "theta" | "tx" | "ty">, p: XY): XY {
  const c = Math.cos(fit.theta);
  const s = Math.sin(fit.theta);
  return [p[0] * c - p[1] * s + fit.tx, p[0] * s + p[1] * c + fit.ty];
}

/**
 * Parse a length typed the way plans are dimensioned: `40`, `40.5`, `40' 6"`,
 * `40-6`, `40 6 1/2`, `40ft 6in`. Returns feet, or null when it cannot be read.
 */
export function parseFeet(input: string): number | null {
  const text = input.trim().toLowerCase().replace(/feet|foot|ft/g, "'").replace(/inches|inch|in/g, '"');
  if (!text) return null;
  const frac = (s: string) => {
    const m = s.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (m) return Number(m[2]) ? Number(m[1]) / Number(m[2]) : NaN;
    return Number(s);
  };
  const m = text.match(
    /^(\d+(?:\.\d+)?)[\s'-]*(?:(\d+(?:\.\d+)?)(?:\s+(\d+\s*\/\s*\d+))?|(\d+\s*\/\s*\d+))?\s*"?$/,
  );
  if (!m) return null;
  const feet = Number(m[1]);
  let inches = 0;
  if (m[2]) inches += Number(m[2]);
  if (m[3]) inches += frac(m[3]);
  if (m[4]) inches += frac(m[4]);
  const total = feet + inches / 12;
  return Number.isFinite(total) && total > 0 ? total : null;
}

/** 32.4 → `32.4 ft`. Tenths of a foot is what a site plan dimension carries. */
export function formatFt1(value: number) {
  if (!Number.isFinite(value)) return "—";
  return `${(Math.round(value * 10) / 10).toFixed(1)} ft`;
}

/** 40.5 → `40' 6"`, to the nearest inch. */
export function formatFtIn(value: number) {
  if (!Number.isFinite(value)) return "—";
  const totalIn = Math.round(value * 12);
  const ft = Math.floor(totalIn / 12);
  const inch = totalIn % 12;
  return inch ? `${ft}' ${inch}"` : `${ft}'`;
}
