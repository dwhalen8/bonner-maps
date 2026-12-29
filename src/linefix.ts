/**
 * Property-line correction.
 *
 * County assessor lines keep a lot's shape fairly well but can sit several
 * feet from where the corners really are. When the owner finds survey
 * monuments (pins) on the ground, each one ties a county-map corner to its
 * true position. One pin shifts the lot; two or more also rotate it. The lot
 * is never stretched.
 */
import type { MultiPolygon, Polygon, Position } from "geojson";
import type { LineFix, LinePin } from "@shared/plan";
import { applyRigid, fitRigid, makePlane, toLngLat, toXY, type Plane, type RigidFit, type XY } from "./plane";

/** Band shown on distances while the county lines are uncorrected. */
export const DEFAULT_ASSUMED_ERR_FT = 10;
/** Picking a monument off aerial imagery: imagery itself is only good to several feet. */
export const MAP_TAP_ACC_FT = 8;
export const MIN_ERR_FT = 0.5;
/** A fit that turns the lot more than this is almost certainly a mis-tied pin. */
export const SUSPECT_ROTATION_DEG = 3;
export const SUSPECT_SHIFT_FT = 60;

export interface LineFixResult {
  geom: Polygon | MultiPolygon;
  corrected: boolean;
  /** ± band to carry on every distance to a lot line, feet. */
  errFt: number;
  shiftFt: number;
  rotationDeg: number;
  rmsFt: number;
  /** Leftover miss per pin id after the fit. */
  residualFt: Record<string, number>;
  suspect: boolean;
}

export function emptyLineFix(): LineFix {
  return { pins: [] };
}

export function planeFor(geom: Polygon | MultiPolygon): Plane {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const ring of rings(geom)) {
    for (const p of ring) {
      minX = Math.min(minX, p[0]);
      maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]);
      maxY = Math.max(maxY, p[1]);
    }
  }
  return makePlane([(minX + maxX) / 2, (minY + maxY) / 2]);
}

function rings(geom: Polygon | MultiPolygon): Position[][] {
  return geom.type === "Polygon" ? geom.coordinates : geom.coordinates.flat();
}

function mapCoords(geom: Polygon | MultiPolygon, fn: (p: Position) => Position): Polygon | MultiPolygon {
  if (geom.type === "Polygon") {
    return { type: "Polygon", coordinates: geom.coordinates.map((ring) => ring.map(fn)) };
  }
  return {
    type: "MultiPolygon",
    coordinates: geom.coordinates.map((poly) => poly.map((ring) => ring.map(fn))),
  };
}

function validPins(fix: LineFix | null | undefined): LinePin[] {
  return (fix?.pins ?? []).filter(
    (pin) =>
      Array.isArray(pin.corner) &&
      Array.isArray(pin.actual) &&
      pin.corner.every(Number.isFinite) &&
      pin.actual.every(Number.isFinite),
  );
}

export function applyLineFix(county: Polygon | MultiPolygon, fix: LineFix | null | undefined): LineFixResult {
  const pins = validPins(fix);
  const assumed =
    fix?.assumedErrFt != null && Number.isFinite(fix.assumedErrFt) && fix.assumedErrFt >= 0
      ? fix.assumedErrFt
      : DEFAULT_ASSUMED_ERR_FT;
  if (!pins.length) {
    return {
      geom: county,
      corrected: false,
      errFt: assumed,
      shiftFt: 0,
      rotationDeg: 0,
      rmsFt: 0,
      residualFt: {},
      suspect: false,
    };
  }
  const plane = planeFor(county);
  const from: XY[] = pins.map((pin) => toXY(plane, pin.corner));
  const to: XY[] = pins.map((pin) => toXY(plane, pin.actual));
  const fit: RigidFit = fitRigid(from, to);
  const geom = mapCoords(county, (p) => toLngLat(plane, applyRigid(fit, toXY(plane, p))));
  const pinAcc = Math.sqrt(pins.reduce((s, pin) => s + (pin.accFt || 0) ** 2, 0) / pins.length);
  const residualFt: Record<string, number> = {};
  pins.forEach((pin, i) => {
    residualFt[pin.id] = fit.residuals[i] ?? 0;
  });
  // How far the lot's middle moved: the plane origin is the parcel's bbox centre.
  const centre = applyRigid(fit, [0, 0]);
  const shiftFt = Math.hypot(centre[0], centre[1]);
  const rotationDeg = (fit.theta * 180) / Math.PI;
  return {
    geom,
    corrected: true,
    errFt: Math.max(MIN_ERR_FT, pinAcc, fit.rmsFt),
    shiftFt,
    rotationDeg,
    rmsFt: fit.rmsFt,
    residualFt,
    suspect: Math.abs(rotationDeg) > SUSPECT_ROTATION_DEG || shiftFt > SUSPECT_SHIFT_FT,
  };
}

/** Outer-ring vertices where the boundary actually turns (not mid-line digitizing points). */
export function parcelCorners(geom: Polygon | MultiPolygon, minTurnDeg = 3): Position[] {
  const plane = planeFor(geom);
  const out: Position[] = [];
  const outer = geom.type === "Polygon" ? [geom.coordinates[0]] : geom.coordinates.map((poly) => poly[0]);
  for (const ringIn of outer) {
    const ring = ringIn.slice(0, -1);
    const n = ring.length;
    if (n < 3) continue;
    for (let i = 0; i < n; i++) {
      const a = toXY(plane, ring[(i - 1 + n) % n]);
      const b = toXY(plane, ring[i]);
      const c = toXY(plane, ring[(i + 1) % n]);
      const h1 = Math.atan2(b[0] - a[0], b[1] - a[1]);
      const h2 = Math.atan2(c[0] - b[0], c[1] - b[1]);
      let turn = Math.abs(((h2 - h1) * 180) / Math.PI) % 360;
      if (turn > 180) turn = 360 - turn;
      if (turn >= minTurnDeg) out.push(ring[i]);
    }
  }
  return out;
}

export function nearestCorner(
  geom: Polygon | MultiPolygon,
  lngLat: Position,
): { corner: Position; distFt: number } | null {
  const plane = planeFor(geom);
  const target = toXY(plane, lngLat);
  let best: { corner: Position; distFt: number } | null = null;
  for (const corner of parcelCorners(geom)) {
    const p = toXY(plane, corner);
    const d = Math.hypot(p[0] - target[0], p[1] - target[1]);
    if (!best || d < best.distFt) best = { corner, distFt: d };
  }
  return best;
}

export interface GpsFix {
  position: Position;
  accFt: number;
  samples: number;
}

/**
 * Stand on the monument and average GPS for a few seconds. A phone is
 * typically good to 10–16 ft; an external RTK receiver feeding the browser
 * reports well under a foot. The reported accuracy is carried through as the
 * error band, never assumed better than the device says.
 */
export function averageGps(seconds: number, onProgress?: (n: number, accFt: number) => void): Promise<GpsFix> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("This browser has no GPS."));
      return;
    }
    const samples: { lng: number; lat: number; acc: number }[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      navigator.geolocation.clearWatch(watch);
      if (!samples.length) {
        reject(new Error("No GPS fix. Move into the open and try again."));
        return;
      }
      // Keep the better half, then weight by 1/accuracy².
      const sorted = [...samples].sort((a, b) => a.acc - b.acc);
      const kept = sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 2)));
      let wSum = 0;
      let lng = 0;
      let lat = 0;
      for (const s of kept) {
        const w = 1 / Math.max(s.acc, 0.01) ** 2;
        wSum += w;
        lng += s.lng * w;
        lat += s.lat * w;
      }
      const median = kept[Math.floor(kept.length / 2)].acc;
      resolve({ position: [lng / wSum, lat / wSum], accFt: median / 0.3048, samples: samples.length });
    };
    const watch = navigator.geolocation.watchPosition(
      (pos) => {
        samples.push({ lng: pos.coords.longitude, lat: pos.coords.latitude, acc: pos.coords.accuracy });
        onProgress?.(samples.length, pos.coords.accuracy / 0.3048);
      },
      (err) => {
        if (!samples.length) {
          done = true;
          navigator.geolocation.clearWatch(watch);
          reject(new Error(err.message || "GPS unavailable"));
        }
      },
      { enableHighAccuracy: true, maximumAge: 0 },
    );
    window.setTimeout(finish, seconds * 1000);
  });
}
