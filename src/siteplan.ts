import type {
  ExpressionSpecification,
  GeoJSONSource,
  ImageSource,
  Map as MapLibreMap,
  MapMouseEvent,
  MapTouchEvent,
} from "maplibre-gl";
import type {
  Feature,
  FeatureCollection,
  Geometry,
  LineString,
  Point,
  Polygon,
  MultiPolygon,
  Position,
} from "geojson";
import { lineString, point } from "@turf/helpers";
import nearestPointOnLine from "@turf/nearest-point-on-line";
import type { FeatureKind, FeatureStatus, LineFix, PlanDoc, PlanFeature, UseAreaClass } from "@shared/plan";
import { PLAN_DOC_VERSION, toParcelSnapshot } from "@shared/plan";
import { flushClaimedSync, saveClaimedLocal, type StoredPlan } from "./plan-store";
import type { ParcelProps } from "./types";
import {
  compass,
  feetBetween,
  formatFeet,
  inwardSetback,
  minDistToEdgeFt,
  nearestOnPolygonFt,
  parcelBbox,
  parcelCentroid,
  parcelEdges,
  pointInParcel,
} from "./geo";
import {
  bearingXY,
  formatFt1,
  lotLines,
  makePlane,
  offsetRing,
  pointInRing,
  ringArea,
  ringBounds,
  ringToPathClosest,
  rotateCw,
  toLngLat,
  toXY,
  type XY,
} from "./plane";
import {
  applyLineFix,
  emptyLineFix,
  MAP_TAP_ACC_FT,
  parcelCorners,
  planeFor,
  type LineFixResult,
} from "./linefix";
import { deleteFloorImage, loadFloorImage, saveFloorImage, type TraceResult } from "./floorplan";
import { fetchZoningAt, ruleForZone, type SetbackRule } from "./setbacks";
import { cancelConstraintOverlays, type ConstraintClip } from "./constraints";
import { addConstraintLayers, addHatchPatterns, clearConstraintLayers, setDoubleClickZoom, USE_AREA_HATCH_IDS } from "./map";

export type PointKind = "structure" | "well" | "septic" | "front_door";
export type DrawKind = "driveway" | "leach" | "easement" | "use_area";
export type SiteKind = PointKind | DrawKind;
export type PlaceMode = null | SiteKind;
export type PlanView = "plan" | "packet";
export type { UseAreaClass };

export const USE_AREA_CLASSES: UseAreaClass[] = [
  "garden",
  "pasture",
  "timber",
  "shop_yard",
  "orchard",
  "other",
];

export const USE_AREA_LABELS: Record<UseAreaClass, string> = {
  garden: "Garden",
  pasture: "Pasture",
  timber: "Timber",
  shop_yard: "Shop yard",
  orchard: "Orchard",
  other: "Use area",
};

export function parseUseClass(value: string | undefined | null): UseAreaClass {
  return USE_AREA_CLASSES.includes(value as UseAreaClass) ? (value as UseAreaClass) : "other";
}

/** Panhandle Health commonly wants 100 ft well→septic. Advisory only. */
export const WELL_SEPTIC_ADVISORY_FT = 100;
/** Proposed driveway "meets" a road at this distance (PR 6 checklist). */
export const DRIVEWAY_MEETS_ROAD_FT = 30;

export const DEFAULT_EAVE_FT = 2;
export const DOOR_SNAP_FT = 12;
export const DOOR_REJECT_MSG = "Tap on the building edge (door must sit on the wall/eave).";

export interface SiteState {
  active: boolean;
  parcel: ParcelProps | null;
  /** Lot lines everything is measured to: county lines moved onto found pins, when there are any. */
  geom: Polygon | MultiPolygon | null;
  /** Lines exactly as the county publishes them. */
  countyGeom: Polygon | MultiPolygon | null;
  lineFix: LineFix;
  fix: LineFixResult | null;
  /** Tying a found monument to a lot corner: pick the corner, then say where it really is. */
  pinStep: null | "corner" | "actual";
  pinCornerIndex: number | null;
  zoning: string | null;
  rule: SetbackRule;
  lineFt: number;
  accessory: boolean;
  features: PlanFeature[];
  selectedId: string | null;
  placeMode: PlaceMode;
  /** In-progress vertex-draw ring/line. Not persisted until Finish. */
  drawVertices: Position[];
  status: FeatureStatus;
  widthFt: number;
  lengthFt: number;
  rotationDeg: number;
  eaveFt: number;
  use: string;
  notes: string;
  /** Plan = working map; Packet = BLP preview. Filters overlays only — not a second document. */
  view: PlanView;
  useClass: UseAreaClass;
  /** Frozen at startSitePlan; persist key. Not the inspector parcel. */
  draftPin: string | null;
  /** RAM-only GIS clips. Never written to localStorage. */
  constraints: ConstraintClip | null;
  planId: string | null;
  serverRev: number;
}

export interface SitePlanSession {
  pin: string;
  hadDraft: boolean;
  lineFtAtStart: number;
}

export const site: SiteState = {
  active: false,
  parcel: null,
  geom: null,
  countyGeom: null,
  lineFix: emptyLineFix(),
  fix: null,
  pinStep: null,
  pinCornerIndex: null,
  zoning: null,
  rule: ruleForZone(null),
  lineFt: 25,
  accessory: false,
  features: [],
  selectedId: null,
  placeMode: null,
  drawVertices: [],
  status: "proposed",
  widthFt: 40,
  lengthFt: 60,
  rotationDeg: 0,
  eaveFt: DEFAULT_EAVE_FT,
  use: "Single-family dwelling",
  notes: "",
  view: "plan",
  useClass: "garden",
  draftPin: null,
  constraints: null,
  planId: null,
  serverRev: 0,
};

const empty = (): FeatureCollection => ({ type: "FeatureCollection", features: [] });

const SITE_SOURCES = [
  "site-county",
  "site-parcel",
  "site-setback",
  "site-edges",
  "site-envelope",
  "site-structure",
  "site-points",
  "site-driveway",
  "site-leach",
  "site-easement",
  "site-use-area",
  "site-draw",
  "site-dims",
  "site-handle",
  "site-pins",
] as const;

const DOUBLE_TAP_MS = 450;
const DOUBLE_TAP_PX = 18;
/** Keep map zoom off until after the finishing dblclick / tap-zoom window. */
const DRAW_ZOOM_HOLD_MS = 450;

let lastTapAt = 0;
let lastTapPos: Position | null = null;
let zoomHoldTimer = 0;
let zoomHoldUntil = 0;

export function isDrawKind(kind: string | null | undefined): kind is DrawKind {
  return kind === "driveway" || kind === "leach" || kind === "easement" || kind === "use_area";
}

export function isPointKind(kind: string | null | undefined): kind is PointKind {
  return kind === "structure" || kind === "well" || kind === "septic" || kind === "front_door";
}

export function minDrawVertices(kind: DrawKind) {
  return kind === "driveway" ? 2 : 3;
}

export function canFinishDraw() {
  return isDrawKind(site.placeMode) && stripTailDuplicate(site.drawVertices).length >= minDrawVertices(site.placeMode);
}

export function shouldPreventDrawZoom() {
  return isDrawKind(site.placeMode) || performance.now() < zoomHoldUntil;
}

export function drawPrompt() {
  const kind = site.placeMode;
  if (!isDrawKind(kind)) return "";
  const n = site.drawVertices.length;
  const min = minDrawVertices(kind);
  const start =
    kind === "driveway"
      ? "Tap driveway vertices. May start off the lot."
      : kind === "leach"
        ? "Tap leach field vertices on the lot."
        : kind === "use_area"
          ? "Tap use-area vertices on the lot."
          : "Tap easement vertices.";
  if (n === 0) return `${start} Finish or double-tap to complete.`;
  if (n < min) return `${n} vertex${n === 1 ? "" : "es"} · need ${min} to finish`;
  return `${n} vertices · Finish or double-tap to complete`;
}

function draftKey(pin: string) {
  return `bonner-anon-draft:${pin}`;
}

function featureCenter(feature: PlanFeature): Position | null {
  return feature.geom.type === "Point" ? feature.geom.coordinates : null;
}

function defaultLabel(kind: FeatureKind, status: FeatureStatus, useClass?: string) {
  const existing = status === "existing";
  switch (kind) {
    case "structure":
      return existing ? "Existing structure" : "Proposed structure";
    case "well":
      return existing ? "Existing well" : "Well";
    case "septic":
      return existing ? "Existing septic" : "Septic";
    case "front_door":
      return "Front door";
    case "driveway":
      return existing ? "Existing driveway" : "Driveway";
    case "leach":
      return existing ? "Existing leach field" : "Leach field";
    case "easement":
      return existing ? "Existing easement" : "Easement";
    case "use_area": {
      const name = USE_AREA_LABELS[parseUseClass(useClass)];
      return existing ? `Existing ${name.toLowerCase()}` : name;
    }
    default:
      return kind;
  }
}

function minDistToLineFt(from: Position, coords: Position[]) {
  if (coords.length < 2) return Infinity;
  const snapped = nearestPointOnLine(lineString(coords), point(from), { units: "feet" });
  return snapped.properties.dist ?? Infinity;
}

function orient(a: Position, b: Position, c: Position) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsCross(a: Position, b: Position, c: Position, d: Position) {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

function segmentDistFt(a: Position, b: Position, c: Position, d: Position) {
  if (segmentsCross(a, b, c, d)) return 0;
  return Math.min(
    minDistToLineFt(a, [c, d]),
    minDistToLineFt(b, [c, d]),
    minDistToLineFt(c, [a, b]),
    minDistToLineFt(d, [a, b]),
  );
}

function drivewayCoords(
  driveway: Feature<LineString> | LineString | PlanFeature,
): Position[] | null {
  if ("geom" in driveway) {
    return driveway.geom.type === "LineString" ? driveway.geom.coordinates : null;
  }
  if (driveway.type === "Feature") {
    return driveway.geometry.type === "LineString" ? driveway.geometry.coordinates : null;
  }
  return driveway.coordinates;
}

function roadLineCoords(geom: Geometry | null | undefined): Position[][] {
  if (!geom) return [];
  if (geom.type === "LineString") return [geom.coordinates];
  if (geom.type === "MultiLineString") return geom.coordinates;
  return [];
}

/** True when any driveway segment is ≤ 30 ft from any road segment (including crossings). */
export function drivewayMeetsRoad(
  driveway: Feature<LineString> | LineString | PlanFeature,
  roadFeatures?: FeatureCollection | Feature[] | null,
): boolean {
  if (!roadFeatures) return false;
  const roads = Array.isArray(roadFeatures) ? roadFeatures : roadFeatures.features;
  if (!roads.length) return false;
  const coords = drivewayCoords(driveway);
  if (!coords || coords.length < 2) return false;
  for (const road of roads) {
    const geom = "geometry" in road ? road.geometry : null;
    for (const line of roadLineCoords(geom)) {
      if (line.length < 2) continue;
      for (let i = 0; i < coords.length - 1; i++) {
        for (let j = 0; j < line.length - 1; j++) {
          if (segmentDistFt(coords[i], coords[i + 1], line[j], line[j + 1]) <= DRIVEWAY_MEETS_ROAD_FT) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function wellSepticAdvisory(): string[] {
  const wells = site.features.filter((f) => f.kind === "well").map(featureCenter).filter(Boolean) as Position[];
  const septics = site.features.filter((f) => f.kind === "septic").map(featureCenter).filter(Boolean) as Position[];
  if (!wells.length || !septics.length) return [];
  let min = Infinity;
  for (const well of wells) {
    for (const septic of septics) {
      min = Math.min(min, feetBetween(well, septic));
    }
  }
  if (min >= WELL_SEPTIC_ADVISORY_FT) return [];
  return [`Well–septic ${formatFeet(min)} — Panhandle Health commonly wants ${WELL_SEPTIC_ADVISORY_FT} ft`];
}

/** Uses the clipped Transportation merge (layers 3/4/5/7). ≤30 ft of a proposed driveway. */
export function encroachmentAdvisory(roadFeatures?: FeatureCollection | Feature[] | null): string[] {
  const out: string[] = [];
  for (const feature of site.features) {
    if (feature.kind !== "driveway" || feature.status !== "proposed") continue;
    if (drivewayMeetsRoad(feature, roadFeatures)) {
      out.push("Proposed driveway is within 30 ft of a road — encroachment permit may be needed");
    }
  }
  return out;
}

/** Outline in feet east/north of the anchor at rotation 0: the traced footprint, or the typed rectangle. */
function structureLocalRing(feature: PlanFeature): XY[] | null {
  const traced = feature.props.footprintFt;
  if (traced && traced.length >= 3) return traced.map((p) => [p[0], p[1]] as XY);
  const width = feature.props.widthFt;
  const length = feature.props.lengthFt;
  if (!width || !length) return null;
  return [
    [-width / 2, -length / 2],
    [width / 2, -length / 2],
    [width / 2, length / 2],
    [-width / 2, length / 2],
  ];
}

function ringToPolygon(center: Position, local: XY[], rotationDeg: number): Feature<Polygon> {
  const plane = makePlane(center);
  const ring: Position[] = local.map((p) => toLngLat(plane, rotateCw(p, rotationDeg)));
  ring.push(ring[0]);
  return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } };
}

function structurePoly(feature: PlanFeature) {
  const center = featureCenter(feature);
  const local = structureLocalRing(feature);
  if (!center || !local) return null;
  return ringToPolygon(center, local, feature.props.rotationDeg ?? 0);
}

function structureEaveFt(feature: PlanFeature) {
  const n = feature.props.eaveFt;
  return n != null && Number.isFinite(n) && n >= 0 ? n : DEFAULT_EAVE_FT;
}

/** Greatest projection: the outline pushed out by the eave with square corners. */
function structureEnvelope(feature: PlanFeature) {
  const center = featureCenter(feature);
  const local = structureLocalRing(feature);
  if (!center || !local) return null;
  return ringToPolygon(center, offsetRing(local, structureEaveFt(feature)), feature.props.rotationDeg ?? 0);
}

export function hasFootprint(feature: PlanFeature | undefined | null) {
  return Boolean(feature?.props.footprintFt && feature.props.footprintFt.length >= 3);
}

function structureAreaSqFt(feature: PlanFeature) {
  const local = structureLocalRing(feature);
  return local ? ringArea(local) : 0;
}

function recomputeGeom() {
  if (!site.countyGeom) {
    site.geom = null;
    site.fix = null;
    return;
  }
  site.fix = applyLineFix(site.countyGeom, site.lineFix);
  site.geom = site.fix.geom;
}

function normalizeLineFix(value: unknown): LineFix {
  const raw = value as LineFix | null | undefined;
  if (!raw || !Array.isArray(raw.pins)) return emptyLineFix();
  return {
    pins: raw.pins.filter((p) => p && Array.isArray(p.corner) && Array.isArray(p.actual)),
    ...(typeof raw.assumedErrFt === "number" ? { assumedErrFt: raw.assumedErrFt } : {}),
  };
}

function isDraftFeature(value: unknown): value is PlanFeature {
  if (!value || typeof value !== "object") return false;
  const f = value as PlanFeature;
  return typeof f.id === "string" && typeof f.kind === "string" && !!f.geom;
}

function loadDraft(pin: string): PlanDoc | null {
  try {
    const raw = localStorage.getItem(draftKey(pin));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PlanDoc;
    if (!parsed || parsed.pin !== pin) return null;
    if (parsed.version != null && parsed.version !== PLAN_DOC_VERSION) return null;
    if (!Array.isArray(parsed.features)) parsed.features = [];
    parsed.features = parsed.features.filter(isDraftFeature).map((f) => {
      const props = { ...(f.props ?? {}) };
      if (f.kind === "use_area") props.useClass = parseUseClass(props.useClass);
      if (f.kind === "structure") props.eaveFt = props.eaveFt ?? DEFAULT_EAVE_FT;
      const status = f.status === "existing" ? "existing" : "proposed";
      return {
        ...f,
        status,
        label: f.kind === "front_door" ? "Front door" : f.label || defaultLabel(f.kind, status, props.useClass),
        onPacket: f.kind === "use_area" ? f.onPacket === true : f.onPacket !== false,
        props,
      };
    });
    return parsed;
  } catch {
    return null;
  }
}

let persistTimer = 0;
let sessionParcel: ParcelProps | null = null;

function snapshotDoc(): PlanDoc | null {
  const pin = site.draftPin;
  if (!pin || !site.geom || !site.countyGeom || !sessionParcel) return null;
  const now = new Date().toISOString();
  return {
    version: PLAN_DOC_VERSION,
    pin,
    title: site.use,
    use: site.use,
    notes: site.notes,
    lineFt: site.lineFt,
    accessory: site.accessory,
    parcel: {
      props: toParcelSnapshot(sessionParcel),
      geom: site.countyGeom,
      snapshotAt: now,
    },
    features: site.features,
    constraints: null, // clips stay in RAM; localStorage is quota-safe
    checklist: [],
    ...(site.lineFix.pins.length || site.lineFix.assumedErrFt != null ? { lineFix: site.lineFix } : {}),
    clientEditedAt: now,
  };
}

export async function persistDraft(): Promise<void> {
  window.clearTimeout(persistTimer);
  persistTimer = 0;
  const planId = site.planId;
  const doc = snapshotDoc();
  if (!doc) return;
  if (planId) {
    await saveClaimedLocal(planId, doc);
    return;
  }
  try {
    localStorage.setItem(draftKey(doc.pin), JSON.stringify(doc));
  } catch {
    // private mode / quota — keep working in memory
  }
}

export async function flushPersist(): Promise<void> {
  window.clearTimeout(persistTimer);
  persistTimer = 0;
  await persistDraft();
}

export function peekAnonDraft(pin: string): PlanDoc | null {
  if (site.draftPin === pin) {
    const live = snapshotDoc();
    if (live) return live;
  }
  return loadDraft(pin);
}

export function dropClaimed(id: string) {
  if (site.planId === id) {
    site.planId = null;
    site.serverRev = 0;
  }
}

export function clearAnonDraft(pin: string) {
  try {
    localStorage.removeItem(draftKey(pin));
  } catch {
    /* ignore */
  }
}

export function docForClaim(props: ParcelProps, geom: Polygon | MultiPolygon): PlanDoc {
  const pin = props.pin;
  const now = new Date().toISOString();
  const live = site.draftPin === pin ? snapshotDoc() : null;
  const draft = live ?? loadDraft(pin);
  return {
    version: PLAN_DOC_VERSION,
    pin,
    title: draft?.title || draft?.use || props.addr || props.o1 || pin,
    use: draft?.use || "Single-family dwelling",
    notes: draft?.notes ?? "",
    lineFt: typeof draft?.lineFt === "number" ? draft.lineFt : 25,
    accessory: Boolean(draft?.accessory),
    parcel: {
      props: toParcelSnapshot(props),
      geom,
      snapshotAt: now,
    },
    features: Array.isArray(draft?.features) ? draft.features.filter(isDraftFeature) : [],
    constraints: null,
    checklist: Array.isArray(draft?.checklist) ? draft.checklist : [],
    ...(draft?.lineFix ? { lineFix: normalizeLineFix(draft.lineFix) } : {}),
    clientEditedAt: now,
  };
}

export function applyClaimedPlan(plan: StoredPlan) {
  const doc = plan.doc;
  site.planId = plan.id;
  site.serverRev = plan.serverRev;
  site.use = typeof doc.use === "string" && doc.use ? doc.use : "Single-family dwelling";
  site.notes = typeof doc.notes === "string" ? doc.notes : "";
  site.lineFt = typeof doc.lineFt === "number" ? doc.lineFt : 25;
  site.accessory = Boolean(doc.accessory);
  site.features = Array.isArray(doc.features) ? doc.features.filter(isDraftFeature) : [];
  // Keep the live county shape when we have it: older saved snapshots could be a
  // tile-clipped piece of the lot. The snapshot is only a fallback.
  const haveLive = Boolean(site.countyGeom) && site.draftPin === doc.pin;
  if (!haveLive && doc.parcel?.geom) site.countyGeom = doc.parcel.geom as Polygon | MultiPolygon;
  site.lineFix = normalizeLineFix(doc.lineFix);
  recomputeGeom();
  const lastStruct = [...site.features].reverse().find((f) => f.kind === "structure");
  site.selectedId = lastStruct?.id ?? site.features.at(-1)?.id ?? null;
  const selected = site.features.find((f) => f.id === site.selectedId);
  if (selected) site.status = selected.status;
  if (selected?.kind === "structure") {
    site.widthFt = selected.props.widthFt ?? 40;
    site.lengthFt = selected.props.lengthFt ?? 60;
    site.rotationDeg = selected.props.rotationDeg ?? 0;
  }
}

export function ackServerRev(id: string, serverRev: number) {
  if (site.planId === id) site.serverRev = serverRev;
}

export function setClaimed(plan: StoredPlan) {
  site.planId = plan.id;
  site.serverRev = plan.serverRev;
}

export function schedulePersist() {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => persistDraft(), 400);
}

window.addEventListener("pagehide", () => {
  window.clearTimeout(persistTimer);
  persistTimer = 0;
  const planId = site.planId;
  const doc = snapshotDoc();
  if (planId && doc) {
    void flushClaimedSync({
      keepalive: true,
      snapshot: { id: planId, doc },
    });
    return;
  }
  if (doc) {
    try {
      localStorage.setItem(draftKey(doc.pin), JSON.stringify(doc));
    } catch {
      /* private mode / quota */
    }
  }
});

function setSrc(map: MapLibreMap, id: string, data: FeatureCollection) {
  const src = map.getSource(id) as GeoJSONSource | undefined;
  src?.setData(data);
}

export function addSiteLayers(map: MapLibreMap) {
  addHatchPatterns(map);
  for (const id of SITE_SOURCES) {
    if (map.getSource(id)) continue;
    map.addSource(id, { type: "geojson", data: empty() });
  }

  if (!map.getLayer("site-parcel-fill")) {
    map.addLayer({
      id: "site-parcel-fill",
      type: "fill",
      source: "site-parcel",
      paint: { "fill-color": "#f8f1d8", "fill-opacity": 0.12 },
    });
    map.addLayer({
      id: "site-parcel-line",
      type: "line",
      source: "site-parcel",
      paint: { "line-color": "#111", "line-width": 2.4 },
    });
    map.addLayer({
      id: "site-setback-fill",
      type: "fill",
      source: "site-setback",
      paint: { "fill-color": "#2d6a4f", "fill-opacity": 0.14 },
    });
    map.addLayer({
      id: "site-setback-line",
      type: "line",
      source: "site-setback",
      paint: { "line-color": "#2d6a4f", "line-width": 1.5, "line-dasharray": [2, 2] },
    });
    map.addLayer({
      id: "site-edges-line",
      type: "line",
      source: "site-edges",
      paint: { "line-color": "#333", "line-width": 1 },
    });
    map.addLayer({
      id: "site-edges-label",
      type: "symbol",
      source: "site-edges",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 12,
        "text-font": ["Noto Sans Regular"],
        "symbol-placement": "line",
        "text-offset": [0, 0.8],
      },
      paint: {
        "text-color": "#111",
        "text-halo-color": "#fff",
        "text-halo-width": 1.6,
      },
    });
    map.addLayer({
      id: "site-envelope-line",
      type: "line",
      source: "site-envelope",
      paint: {
        "line-color": ["match", ["get", "status"], "existing", "#6c757d", "#c1121f"],
        "line-width": ["case", ["boolean", ["get", "selected"], false], 2.2, 1.4],
        "line-dasharray": [3, 2],
      },
    });
    map.addLayer({
      id: "site-structure-fill",
      type: "fill",
      source: "site-structure",
      paint: {
        "fill-color": ["match", ["get", "status"], "existing", "#6c757d", "#c1121f"],
        "fill-opacity": ["case", ["boolean", ["get", "img"], false], 0.1, 0.35],
      },
    });
    map.addLayer({
      id: "site-structure-line",
      type: "line",
      source: "site-structure",
      paint: {
        "line-color": ["match", ["get", "status"], "existing", "#343a40", "#6a040f"],
        "line-width": ["case", ["boolean", ["get", "selected"], false], 3.2, 2],
      },
    });
    map.addLayer({
      id: "site-structure-label",
      type: "symbol",
      source: "site-structure",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 12,
        "text-font": ["Noto Sans Regular"],
      },
      paint: { "text-color": "#111", "text-halo-color": "#fff", "text-halo-width": 1.4 },
    });
    map.addLayer({
      id: "site-points",
      type: "circle",
      source: "site-points",
      paint: {
        "circle-radius": ["case", ["boolean", ["get", "selected"], false], 7.5, 6],
        "circle-color": [
          "match",
          ["get", "kind"],
          "well",
          "#0077b6",
          "septic",
          "#9c6644",
          "front_door",
          "#c9a227",
          "#333",
        ],
        "circle-stroke-color": "#fff",
        "circle-stroke-width": 2,
      },
    });
    map.addLayer({
      id: "site-points-label",
      type: "symbol",
      source: "site-points",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 11,
        "text-offset": [0, 1.2],
        "text-font": ["Noto Sans Regular"],
      },
      paint: { "text-color": "#111", "text-halo-color": "#fff", "text-halo-width": 1.3 },
    });
  }

  if (!map.getLayer("site-driveway-line")) {
    map.addLayer({
      id: "site-driveway-line",
      type: "line",
      source: "site-driveway",
      paint: {
        "line-color": ["match", ["get", "status"], "existing", "#8d6e63", "#e09f3e"],
        "line-width": ["case", ["boolean", ["get", "selected"], false], 5, 3.2],
      },
    });
    map.addLayer({
      id: "site-driveway-label",
      type: "symbol",
      source: "site-driveway",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 11,
        "text-font": ["Noto Sans Regular"],
        "symbol-placement": "line",
      },
      paint: { "text-color": "#111", "text-halo-color": "#fff", "text-halo-width": 1.3 },
    });
  }

  if (!map.getLayer("site-leach-fill")) {
    map.addLayer({
      id: "site-leach-fill",
      type: "fill",
      source: "site-leach",
      paint: {
        "fill-color": ["match", ["get", "status"], "existing", "#a98467", "#c9a227"],
        "fill-opacity": 0.32,
      },
    });
    map.addLayer({
      id: "site-leach-line",
      type: "line",
      source: "site-leach",
      paint: {
        "line-color": ["match", ["get", "status"], "existing", "#6f4e37", "#9c6644"],
        "line-width": ["case", ["boolean", ["get", "selected"], false], 2.8, 1.6],
        "line-dasharray": [2, 1],
      },
    });
    map.addLayer({
      id: "site-leach-label",
      type: "symbol",
      source: "site-leach",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 11,
        "text-font": ["Noto Sans Regular"],
      },
      paint: { "text-color": "#111", "text-halo-color": "#fff", "text-halo-width": 1.3 },
    });
  }

  if (!map.getLayer("site-easement-fill")) {
    map.addLayer({
      id: "site-easement-fill",
      type: "fill",
      source: "site-easement",
      paint: {
        "fill-color": "#7b2cbf",
        "fill-opacity": 0.16,
      },
    });
    map.addLayer({
      id: "site-easement-line",
      type: "line",
      source: "site-easement",
      paint: {
        "line-color": ["case", ["boolean", ["get", "selected"], false], "#5a189a", "#7b2cbf"],
        "line-width": ["case", ["boolean", ["get", "selected"], false], 2.8, 1.6],
        "line-dasharray": [4, 2],
      },
    });
    map.addLayer({
      id: "site-easement-label",
      type: "symbol",
      source: "site-easement",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 11,
        "text-font": ["Noto Sans Regular"],
      },
      paint: { "text-color": "#111", "text-halo-color": "#fff", "text-halo-width": 1.3 },
    });
  }

  if (!map.getLayer("site-use-area-fill")) {
    const under = map.getLayer("site-structure-fill") ? "site-structure-fill" : undefined;
    map.addLayer(
      {
        id: "site-use-area-fill",
        type: "fill",
        source: "site-use-area",
        paint: {
          "fill-color": [
            "match",
            ["get", "useClass"],
            "garden",
            "#52b788",
            "pasture",
            "#a7c957",
            "timber",
            "#2d6a4f",
            "shop_yard",
            "#8d6e63",
            "orchard",
            "#e76f51",
            "#d4b46a",
          ],
          "fill-opacity": 0.22,
        },
      },
      under,
    );
    map.addLayer(
      {
        id: "site-use-area-hatch",
        type: "fill",
        source: "site-use-area",
        paint: {
          "fill-pattern": [
            "match",
            ["get", "useClass"],
            "garden",
            USE_AREA_HATCH_IDS.garden,
            "pasture",
            USE_AREA_HATCH_IDS.pasture,
            "timber",
            USE_AREA_HATCH_IDS.timber,
            "shop_yard",
            USE_AREA_HATCH_IDS.shop_yard,
            "orchard",
            USE_AREA_HATCH_IDS.orchard,
            USE_AREA_HATCH_IDS.other,
          ],
        },
      },
      under,
    );
    map.addLayer(
      {
        id: "site-use-area-line",
        type: "line",
        source: "site-use-area",
        paint: {
          "line-color": [
            "match",
            ["get", "useClass"],
            "garden",
            "#2d6a4f",
            "pasture",
            "#6a994e",
            "timber",
            "#1b4332",
            "shop_yard",
            "#6c584c",
            "orchard",
            "#bc4749",
            "#b08968",
          ],
          "line-width": ["case", ["boolean", ["get", "selected"], false], 2.8, 1.6],
        },
      },
      under,
    );
    map.addLayer({
      id: "site-use-area-label",
      type: "symbol",
      source: "site-use-area",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 12,
        "text-font": ["Noto Sans Regular"],
      },
      paint: { "text-color": "#111", "text-halo-color": "#fff", "text-halo-width": 1.4 },
    });
  }

  if (!map.getLayer("site-draw-fill")) {
    map.addLayer({
      id: "site-draw-fill",
      type: "fill",
      source: "site-draw",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": "#ffd166", "fill-opacity": 0.14 },
    });
    map.addLayer({
      id: "site-draw-line",
      type: "line",
      source: "site-draw",
      filter: [
        "any",
        ["==", ["geometry-type"], "LineString"],
        ["==", ["geometry-type"], "Polygon"],
      ],
      paint: { "line-color": "#ffd166", "line-width": 2.2, "line-dasharray": [2, 1] },
    });
    map.addLayer({
      id: "site-draw-vertices",
      type: "circle",
      source: "site-draw",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": 5,
        "circle-color": "#ffd166",
        "circle-stroke-color": "#111",
        "circle-stroke-width": 1.2,
      },
    });
  }

  if (!map.getLayer("site-dims-line")) {
    map.addLayer(
      {
        id: "site-county-line",
        type: "line",
        source: "site-county",
        paint: { "line-color": "#8d99ae", "line-width": 1.4, "line-dasharray": [1, 2] },
      },
      map.getLayer("site-parcel-line") ? "site-parcel-line" : undefined,
    );
    const dimColor: ExpressionSpecification = [
      "match",
      ["get", "status"],
      "ok",
      "#1b4332",
      "tight",
      "#b45309",
      "#b00020",
    ];
    map.addLayer({
      id: "site-dims-line",
      type: "line",
      source: "site-dims",
      paint: { "line-color": dimColor, "line-width": 1.8 },
    });
    map.addLayer({
      id: "site-dims-label",
      type: "symbol",
      source: "site-dims",
      layout: {
        "text-field": ["get", "label"],
        "text-size": 13,
        "text-font": ["Noto Sans Regular"],
        "symbol-placement": "line-center",
        "text-allow-overlap": true,
        "text-ignore-placement": true,
      },
      paint: { "text-color": dimColor, "text-halo-color": "#fff", "text-halo-width": 2.2 },
    });
    map.addLayer({
      id: "site-handle-line",
      type: "line",
      source: "site-handle",
      filter: ["==", ["geometry-type"], "LineString"],
      paint: { "line-color": "#111", "line-width": 1.2 },
    });
    map.addLayer({
      id: "site-handle",
      type: "circle",
      source: "site-handle",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": 9,
        "circle-color": "#fff",
        "circle-stroke-color": "#111",
        "circle-stroke-width": 2.5,
      },
    });
    map.addLayer({
      id: "site-pins",
      type: "circle",
      source: "site-pins",
      paint: {
        "circle-radius": ["match", ["get", "kind"], "corner", 8, 7],
        "circle-color": ["match", ["get", "kind"], "pin", "#2a9d8f", "pending", "#ffd166", "rgba(255,209,102,0.25)"],
        "circle-stroke-color": ["match", ["get", "kind"], "pin", "#fff", "#111"],
        "circle-stroke-width": 2,
      },
    });
    map.addLayer({
      id: "site-pins-label",
      type: "symbol",
      source: "site-pins",
      filter: ["==", ["get", "kind"], "pin"],
      layout: {
        "text-field": ["get", "label"],
        "text-size": 11,
        "text-offset": [0, 1.3],
        "text-font": ["Noto Sans Regular"],
      },
      paint: { "text-color": "#111", "text-halo-color": "#fff", "text-halo-width": 1.4 },
    });
  }
}

export function clearSiteLayers(map: MapLibreMap) {
  for (const id of SITE_SOURCES) setSrc(map, id, empty());
}

export function fitParcel(map: MapLibreMap, geom: Polygon | MultiPolygon) {
  const [w, s, e, n] = parcelBbox(geom);
  map.fitBounds(
    [
      [w, s],
      [e, n],
    ],
    { padding: 72, duration: 600, maxZoom: 19 },
  );
}

function resetFormDefaults() {
  site.use = "Single-family dwelling";
  site.notes = "";
  site.accessory = false;
  site.lineFt = 25;
  site.widthFt = 40;
  site.lengthFt = 60;
  site.rotationDeg = 0;
  site.eaveFt = DEFAULT_EAVE_FT;
  site.status = "proposed";
  site.useClass = "garden";
  site.zoning = null;
  site.rule = ruleForZone(null);
}

export function startSitePlan(
  map: MapLibreMap,
  parcel: ParcelProps,
  geom: Polygon | MultiPolygon,
  claimed?: StoredPlan | null,
): SitePlanSession {
  persistDraft();

  site.active = true;
  site.draftPin = parcel.pin;
  sessionParcel = parcel;
  site.parcel = parcel;
  site.countyGeom = geom;
  site.lineFix = emptyLineFix();
  site.pinStep = null;
  site.pinCornerIndex = null;
  site.selectedId = null;
  site.placeMode = null;
  site.drawVertices = [];
  lastTapAt = 0;
  lastTapPos = null;
  clearZoomHold();
  setDoubleClickZoom(map, true);
  site.status = "proposed";
  site.view = "plan";
  site.useClass = "garden";
  site.zoning = null;
  site.rule = ruleForZone(null);
  site.constraints = null;
  cancelConstraintOverlays();
  site.planId = claimed?.id ?? null;
  site.serverRev = claimed?.serverRev ?? 0;

  const draft = claimed?.doc ?? (parcel.pin ? loadDraft(parcel.pin) : null);
  if (draft) {
    site.use = typeof draft.use === "string" && draft.use ? draft.use : "Single-family dwelling";
    site.notes = typeof draft.notes === "string" ? draft.notes : "";
    site.lineFt = typeof draft.lineFt === "number" ? draft.lineFt : 25;
    site.accessory = Boolean(draft.accessory);
    site.features = draft.features;
    site.lineFix = normalizeLineFix(draft.lineFix);
    const lastStruct = [...site.features].reverse().find((f) => f.kind === "structure");
    site.selectedId = lastStruct?.id ?? site.features.at(-1)?.id ?? null;
    const selected = site.features.find((f) => f.id === site.selectedId);
    if (selected) site.status = selected.status;
    if (selected?.kind === "structure") {
      site.widthFt = selected.props.widthFt ?? 40;
      site.lengthFt = selected.props.lengthFt ?? 60;
      site.rotationDeg = selected.props.rotationDeg ?? 0;
      site.eaveFt = selected.props.eaveFt ?? DEFAULT_EAVE_FT;
    } else {
      site.widthFt = 40;
      site.lengthFt = 60;
      site.rotationDeg = 0;
      site.eaveFt = DEFAULT_EAVE_FT;
    }
    if (selected?.kind === "use_area") site.useClass = parseUseClass(selected.props.useClass);
  } else {
    site.features = [];
    resetFormDefaults();
  }
  recomputeGeom();

  addSiteLayers(map);
  addConstraintLayers(map);
  clearConstraintLayers(map);
  for (const id of ["parcels-line", "parcels-fill-private", "parcels-fill-public", "parcels-label", "county-outline"]) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "none");
  }
  fitParcel(map, geom);
  refreshOverlays(map);
  return {
    pin: parcel.pin,
    hadDraft: Boolean(draft),
    lineFtAtStart: site.lineFt,
  };
}

export async function refreshSiteZoning(map: MapLibreMap, session: SitePlanSession) {
  if (!site.geom || site.draftPin !== session.pin) return;
  const [lng, lat] = parcelCentroid(site.geom);
  let zoning: string | null = null;
  try {
    zoning = await fetchZoningAt(lng, lat);
  } catch {
    zoning = null;
  }
  if (!site.active || site.draftPin !== session.pin) return;
  site.zoning = zoning;
  site.rule = ruleForZone(site.zoning);
  if (site.constraints) {
    site.constraints.zoning = { zonedesc: zoning, fetchedAt: new Date().toISOString() };
  }
  if (!session.hadDraft && !site.accessory && site.lineFt === session.lineFtAtStart) {
    site.lineFt = site.rule.lineFt;
  }
  refreshOverlays(map);
}

export function exitSitePlan(map: MapLibreMap) {
  persistDraft();
  cancelConstraintOverlays();
  site.active = false;
  site.draftPin = null;
  site.planId = null;
  site.serverRev = 0;
  sessionParcel = null;
  site.parcel = null;
  site.geom = null;
  site.countyGeom = null;
  site.lineFix = emptyLineFix();
  site.fix = null;
  site.pinStep = null;
  site.pinCornerIndex = null;
  dragState = null;
  site.placeMode = null;
  site.drawVertices = [];
  site.view = "plan";
  lastTapAt = 0;
  lastTapPos = null;
  clearZoomHold();
  setDoubleClickZoom(map, true);
  site.features = [];
  site.selectedId = null;
  site.constraints = null;
  resetFormDefaults();
  clearConstraintLayers(map);
  clearSiteLayers(map);
  syncFloorImages(map);
  for (const id of ["parcels-line", "parcels-fill-private", "parcels-fill-public", "parcels-label", "county-outline"]) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "visible");
  }
}

export function setLineSetback(map: MapLibreMap, feet: number) {
  site.lineFt = Math.max(0, feet);
  schedulePersist();
  refreshOverlays(map);
}

export function selectedFeature(): PlanFeature | undefined {
  return site.features.find((f) => f.id === site.selectedId);
}

export function addFeature(kind: PointKind, center: Position, extras: Partial<PlanFeature> = {}) {
  if (!site.geom) return null;
  if (kind !== "front_door" && !pointInParcel(center, site.geom)) return null;
  const status = extras.status ?? site.status;
  const id = extras.id ?? `${kind}-${Date.now()}`;
  const feature: PlanFeature = {
    id,
    kind,
    status,
    label: extras.label ?? defaultLabel(kind, status),
    geom: { type: "Point", coordinates: center },
    onPacket: extras.onPacket ?? true,
    props: {
      ...(kind === "structure"
        ? {
            widthFt: site.widthFt,
            lengthFt: site.lengthFt,
            rotationDeg: site.rotationDeg,
            eaveFt: site.eaveFt,
          }
        : {}),
      source: "user",
      ...extras.props,
    },
  };
  site.features.push(feature);
  site.selectedId = id;
  schedulePersist();
  return feature;
}

export function updateSelected(
  partial: Partial<PlanFeature["props"]> & { status?: FeatureStatus; label?: string; onPacket?: boolean },
) {
  const feature = selectedFeature();
  if (!feature) return;
  if (partial.widthFt != null) feature.props.widthFt = partial.widthFt;
  if (partial.lengthFt != null) feature.props.lengthFt = partial.lengthFt;
  if (partial.rotationDeg != null) feature.props.rotationDeg = partial.rotationDeg;
  if (partial.eaveFt != null) feature.props.eaveFt = partial.eaveFt;
  if (partial.useClass != null) {
    feature.props.useClass = parseUseClass(partial.useClass);
    if (feature.kind === "use_area" && !partial.label) {
      feature.label = defaultLabel(feature.kind, feature.status, feature.props.useClass);
    }
  }
  if (partial.source != null) feature.props.source = partial.source;
  if (partial.notes != null) feature.props.notes = partial.notes;
  if (partial.onPacket != null) feature.onPacket = partial.onPacket;
  if (partial.status) {
    feature.status = partial.status;
    feature.label = defaultLabel(feature.kind, feature.status, feature.props.useClass);
  }
  if (partial.label) feature.label = partial.label;
  schedulePersist();
}

export function setView(map: MapLibreMap, view: PlanView) {
  if (site.placeMode === "use_area" && view === "packet") return;
  site.view = view;
  refreshOverlays(map);
}

function featureVisible(feature: PlanFeature) {
  if (site.view === "packet" && feature.kind === "use_area" && !feature.onPacket) return false;
  return true;
}

export function removeSelected() {
  const gone = selectedFeature();
  if (gone?.props.imgQuadFt) void deleteFloorImage(gone.id);
  site.features = site.features.filter((f) => f.id !== site.selectedId);
  site.selectedId = site.features.at(-1)?.id ?? null;
  schedulePersist();
}

function pixelsApart(map: MapLibreMap, a: Position, b: Position) {
  const pa = map.project(a as [number, number]);
  const pb = map.project(b as [number, number]);
  return Math.hypot(pa.x - pb.x, pa.y - pb.y);
}

function noteTap(lngLat: Position) {
  lastTapAt = performance.now();
  lastTapPos = lngLat;
}

function isDoubleTap(map: MapLibreMap, lngLat: Position) {
  if (!lastTapPos || performance.now() - lastTapAt > DOUBLE_TAP_MS) return false;
  return pixelsApart(map, lastTapPos, lngLat) <= DOUBLE_TAP_PX;
}

function clearZoomHold() {
  window.clearTimeout(zoomHoldTimer);
  zoomHoldTimer = 0;
  zoomHoldUntil = 0;
}

function holdDrawZoom(map: MapLibreMap) {
  setDoubleClickZoom(map, false);
  zoomHoldUntil = performance.now() + DRAW_ZOOM_HOLD_MS;
  window.clearTimeout(zoomHoldTimer);
  zoomHoldTimer = window.setTimeout(() => {
    zoomHoldTimer = 0;
    zoomHoldUntil = 0;
    if (!isDrawKind(site.placeMode)) setDoubleClickZoom(map, true);
  }, DRAW_ZOOM_HOLD_MS);
}

function closedRing(verts: Position[]): Position[] {
  const ring = verts.map((v) => [v[0], v[1]] as Position);
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (!first || !last) return ring;
  if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
  return ring;
}

function stripTailDuplicate(verts: Position[]) {
  if (verts.length < 2) return verts;
  const a = verts[verts.length - 2];
  const b = verts[verts.length - 1];
  if (feetBetween(a, b) < 2) return verts.slice(0, -1);
  return verts;
}

export function setPlaceMode(map: MapLibreMap, mode: PlaceMode) {
  site.placeMode = mode;
  site.drawVertices = [];
  lastTapAt = 0;
  lastTapPos = null;
  if (isDrawKind(mode)) setDoubleClickZoom(map, false);
  else if (performance.now() >= zoomHoldUntil) setDoubleClickZoom(map, true);
  refreshDrawPreview(map);
}

export function finishDrawing(map: MapLibreMap): PlanFeature | null {
  const kind = site.placeMode;
  if (!isDrawKind(kind)) return null;
  const verts = stripTailDuplicate(site.drawVertices);
  if (verts.length < minDrawVertices(kind)) return null;

  const status = site.status;
  const geom: Geometry =
    kind === "driveway"
      ? { type: "LineString", coordinates: verts }
      : { type: "Polygon", coordinates: [closedRing(verts)] };

  const useClass = kind === "use_area" ? site.useClass : undefined;
  const feature: PlanFeature = {
    id: `${kind}-${Date.now()}`,
    kind,
    status,
    label: defaultLabel(kind, status, useClass),
    geom,
    onPacket: kind !== "use_area",
    props: { source: "user", ...(useClass ? { useClass } : {}) },
  };
  site.features.push(feature);
  site.selectedId = feature.id;
  site.placeMode = null;
  site.drawVertices = [];
  lastTapAt = 0;
  lastTapPos = null;
  holdDrawZoom(map);
  schedulePersist();
  refreshOverlays(map);
  return feature;
}

export function addDrawVertex(map: MapLibreMap, lngLat: Position): "vertex" | "finished" | "rejected" {
  const kind = site.placeMode;
  if (!isDrawKind(kind)) return "rejected";
  const min = minDrawVertices(kind);
  const doubled = isDoubleTap(map, lngLat);
  const last = site.drawVertices.at(-1);
  const closeToLast = last != null && pixelsApart(map, last, lngLat) <= DOUBLE_TAP_PX;

  if (doubled) {
    // First click of the pair already committed a vertex; drop it if we already had enough.
    if (last && lastTapPos && pixelsApart(map, last, lastTapPos) <= DOUBLE_TAP_PX && site.drawVertices.length - 1 >= min) {
      site.drawVertices.pop();
    }
    lastTapAt = 0;
    lastTapPos = null;
    if (stripTailDuplicate(site.drawVertices).length >= min) {
      return finishDrawing(map) ? "finished" : "vertex";
    }
    refreshDrawPreview(map);
    return "vertex";
  }

  if (closeToLast) {
    if (stripTailDuplicate(site.drawVertices).length >= min) {
      return finishDrawing(map) ? "finished" : "vertex";
    }
    noteTap(lngLat);
    refreshDrawPreview(map);
    return "vertex";
  }

  const allowOffParcel = kind === "driveway" || kind === "easement";
  if (!allowOffParcel && site.geom && !pointInParcel(lngLat, site.geom)) return "rejected";

  site.drawVertices.push([lngLat[0], lngLat[1]]);
  noteTap(lngLat);
  setDoubleClickZoom(map, false);
  refreshDrawPreview(map);
  return "vertex";
}

function mapProps(feature: PlanFeature) {
  return {
    id: feature.id,
    kind: feature.kind,
    status: feature.status,
    selected: feature.id === site.selectedId,
    label: feature.label,
    useClass: parseUseClass(feature.props.useClass),
  };
}

function refreshDrawPreview(map: MapLibreMap) {
  const verts = site.drawVertices;
  const kind = site.placeMode;
  const features: Feature[] = [];
  if (verts.length >= 2) {
    if (isDrawKind(kind) && kind !== "driveway" && verts.length >= 3) {
      features.push({
        type: "Feature",
        properties: { kind: "fill" },
        geometry: { type: "Polygon", coordinates: [closedRing(verts)] },
      });
    } else {
      features.push({
        type: "Feature",
        properties: { kind: "line" },
        geometry: { type: "LineString", coordinates: verts },
      });
    }
  }
  for (const v of verts) {
    features.push({
      type: "Feature",
      properties: { kind: "vertex" },
      geometry: { type: "Point", coordinates: v },
    });
  }
  setSrc(map, "site-draw", { type: "FeatureCollection", features });
}

interface SiteLine {
  path: XY[];
  lengthFt: number;
  side: string;
  mid: XY;
}

/** Property lines of the (corrected) lot, in the parcel plane. */
function siteLines(): { plane: ReturnType<typeof planeFor>; lines: SiteLine[]; rings: XY[][] } | null {
  if (!site.geom) return null;
  const plane = planeFor(site.geom);
  const outer = site.geom.type === "Polygon" ? [site.geom.coordinates[0]] : site.geom.coordinates.map((p) => p[0]);
  const rings = outer.map((ring) => ring.slice(0, -1).map((p) => toXY(plane, p)));
  const lines: SiteLine[] = [];
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const cx = ring.reduce((sum, p) => sum + p[0], 0) / ring.length;
    const cy = ring.reduce((sum, p) => sum + p[1], 0) / ring.length;
    for (const line of lotLines(ring)) {
      if (line.lengthFt < 2) continue;
      lines.push({
        path: line.path,
        lengthFt: line.lengthFt,
        mid: line.mid,
        side: compass(bearingXY([cx, cy], line.mid)),
      });
    }
  }
  return { plane, lines, rings };
}

function handlePosition(feature: PlanFeature): Position | null {
  const center = featureCenter(feature);
  const local = structureLocalRing(feature);
  if (!center || !local) return null;
  const b = ringBounds(local);
  const pad = Math.max(8, 0.2 * Math.max(b.maxX - b.minX, b.maxY - b.minY));
  return toLngLat(makePlane(center), rotateCw([0, b.maxY + pad], feature.props.rotationDeg ?? 0));
}

const floorUrls = new Map<string, string>();
/** Where each drawing is shown on the lot: cropped to the building, in local feet. */
const floorQuads = new Map<string, XY[]>();

/** Feet of drawing kept around the traced walls when the eave is unknown. */
const FLOOR_CROP_PAD_FT = DEFAULT_EAVE_FT;

/**
 * Crop a floor-plan picture to its traced building. The full sheet (margins, title
 * block, dimension strings) drawn at true scale reads as a building far bigger than
 * the outline, so only the part around the footprint goes on the map.
 */
async function cropFloorImage(
  blob: Blob,
  quadFt: number[][],
  footprintFt: number[][] | undefined,
  padFt = FLOOR_CROP_PAD_FT,
): Promise<{ blob: Blob; quad: XY[] }> {
  const full: XY[] = quadFt.map((p) => [p[0], p[1]] as XY);
  if (!footprintFt || footprintFt.length < 3 || typeof createImageBitmap !== "function") {
    return { blob, quad: full };
  }
  // quad is TL, TR, BR, BL, square to the outline: x grows east, y grows north.
  const qx0 = full[0][0], qx1 = full[1][0], qyTop = full[0][1], qyBot = full[3][1];
  const xs = footprintFt.map((p) => p[0]);
  const ys = footprintFt.map((p) => p[1]);
  const bx0 = Math.max(qx0, Math.min(...xs) - padFt);
  const bx1 = Math.min(qx1, Math.max(...xs) + padFt);
  const byTop = Math.min(qyTop, Math.max(...ys) + padFt);
  const byBot = Math.max(qyBot, Math.min(...ys) - padFt);
  if (!(bx1 > bx0 && byTop > byBot && qx1 > qx0 && qyTop > qyBot)) return { blob, quad: full };
  try {
    const bmp = await createImageBitmap(blob);
    const imgW = bmp.width, imgH = bmp.height;
    const fx = (x: number) => ((x - qx0) / (qx1 - qx0)) * imgW;
    const fy = (y: number) => ((qyTop - y) / (qyTop - qyBot)) * imgH;
    const sx = Math.floor(fx(bx0)), sy = Math.floor(fy(byTop));
    const sw = Math.max(1, Math.ceil(fx(bx1)) - sx), sh = Math.max(1, Math.ceil(fy(byBot)) - sy);
    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    canvas.getContext("2d")?.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
    bmp.close();
    const out = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
    if (!out) return { blob, quad: full };
    // Map the whole-pixel crop back to feet so the picture stays exactly under the outline.
    const ftX = (px: number) => qx0 + (px / imgW) * (qx1 - qx0);
    const ftY = (py: number) => qyTop - (py / imgH) * (qyTop - qyBot);
    const x0 = ftX(sx), x1 = ftX(sx + sw), yT = ftY(sy), yB = ftY(sy + sh);
    if (![x0, x1, yT, yB].every(Number.isFinite)) return { blob, quad: full };
    return { blob: out, quad: [[x0, yT], [x1, yT], [x1, yB], [x0, yB]] };
  } catch {
    return { blob, quad: full };
  }
}

async function showFloorImage(id: string, blob: Blob, feature: PlanFeature | undefined) {
  const quad = feature?.props.imgQuadFt;
  if (!quad) return;
  // Keep the drawing inside the eave line: nothing on the map reads bigger than the building.
  const cropped = await cropFloorImage(blob, quad, feature?.props.footprintFt, feature ? structureEaveFt(feature) : undefined);
  const old = floorUrls.get(id);
  floorUrls.set(id, URL.createObjectURL(cropped.blob));
  floorQuads.set(id, cropped.quad);
  if (old) URL.revokeObjectURL(old);
}
const floorPending = new Set<string>();
const floorOnMap = new Set<string>();

function floorSourceId(id: string) {
  return `site-fpimg-${id}`;
}

/** Keep each traced drawing pinned under its footprint as it is moved and turned. */
export function syncFloorImages(map: MapLibreMap) {
  const want = new Map<string, [number, number][]>();
  if (site.active && site.view === "plan") {
    for (const feature of site.features) {
      const quad = floorQuads.get(feature.id) ?? feature.props.imgQuadFt;
      const center = featureCenter(feature);
      if (feature.kind !== "structure" || !quad || quad.length !== 4 || !center) continue;
      const plane = makePlane(center);
      want.set(
        feature.id,
        quad.map((p) => toLngLat(plane, rotateCw([p[0], p[1]], feature.props.rotationDeg ?? 0))),
      );
    }
  }
  for (const id of [...floorOnMap]) {
    if (want.has(id)) continue;
    const sid = floorSourceId(id);
    if (map.getLayer(sid)) map.removeLayer(sid);
    if (map.getSource(sid)) map.removeSource(sid);
    floorOnMap.delete(id);
  }
  for (const [id, coords] of want) {
    const url = floorUrls.get(id);
    if (!url) {
      if (floorPending.has(id)) continue;
      floorPending.add(id);
      void loadFloorImage(id).then((blob) => {
        // Leave the id in `floorPending` when there is no picture so it is not re-read every frame.
        if (!blob) return;
        void showFloorImage(id, blob, site.features.find((f) => f.id === id)).then(() => {
          floorPending.delete(id);
          syncFloorImages(map);
        });
      });
      continue;
    }
    const sid = floorSourceId(id);
    const quad = coords as [[number, number], [number, number], [number, number], [number, number]];
    const src = map.getSource(sid) as ImageSource | undefined;
    if (src) {
      src.setCoordinates(quad);
      continue;
    }
    map.addSource(sid, { type: "image", url, coordinates: quad });
    map.addLayer(
      { id: sid, type: "raster", source: sid, paint: { "raster-opacity": 0.82, "raster-fade-duration": 0 } },
      map.getLayer("site-envelope-line") ? "site-envelope-line" : undefined,
    );
    floorOnMap.add(id);
  }
}

export function refreshOverlays(map: MapLibreMap) {
  if (!site.geom) return;
  setSrc(map, "site-parcel", {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: {}, geometry: site.geom }],
  });
  setSrc(map, "site-county", {
    type: "FeatureCollection",
    features:
      site.fix?.corrected && site.countyGeom
        ? [{ type: "Feature", properties: {}, geometry: site.countyGeom }]
        : [],
  });
  const setback = inwardSetback(site.geom, site.lineFt);
  setSrc(map, "site-setback", {
    type: "FeatureCollection",
    features: setback ? [setback] : [],
  });

  const structures = site.features.filter((f) => f.kind === "structure");
  const measured =
    structures.find((f) => f.id === site.selectedId) ?? structures[0];

  const ctx = siteLines();
  setSrc(map, "site-edges", {
    type: "FeatureCollection",
    features: (ctx?.lines ?? []).map((line) => ({
      type: "Feature" as const,
      properties: { label: `${formatFt1(line.lengthFt)} ${line.side}` },
      geometry: {
        type: "LineString" as const,
        coordinates: line.path.map((p) => toLngLat(ctx!.plane, p)),
      },
    })),
  });

  const dimRows = measured ? distanceSummary({ structureId: measured.id }) : [];
  const shownDims = dimRows.length > 8 ? dimRows.slice(0, 6) : dimRows;
  setSrc(map, "site-dims", {
    type: "FeatureCollection",
    features: shownDims
      .filter((row) => row.toBldgFt > 0.05)
      .map((row) => ({
        type: "Feature" as const,
        properties: { label: formatFt1(row.toBldgFt), status: row.status },
        geometry: { type: "LineString" as const, coordinates: [row.from, row.to] },
      })),
  });

  const selected = selectedFeature();
  const handle =
    selected?.kind === "structure" && site.view === "plan" && !site.placeMode && !site.pinStep
      ? handlePosition(selected)
      : null;
  const handleFrom = selected ? featureCenter(selected) : null;
  setSrc(map, "site-handle", {
    type: "FeatureCollection",
    features:
      handle && handleFrom
        ? [
            { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [handleFrom, handle] } },
            { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: handle } },
          ]
        : [],
  });

  const pinFeatures: Feature<Point>[] = site.lineFix.pins.map((pin) => ({
    type: "Feature",
    properties: { kind: "pin", label: `Pin ±${formatFt1(pin.accFt)}` },
    geometry: { type: "Point", coordinates: pin.actual },
  }));
  if (site.pinStep) {
    const corners = parcelCorners(site.geom);
    corners.forEach((corner, index) => {
      if (site.pinStep === "actual" && index !== site.pinCornerIndex) return;
      pinFeatures.push({
        type: "Feature",
        properties: { kind: site.pinStep === "actual" ? "pending" : "corner" },
        geometry: { type: "Point", coordinates: corner },
      });
    });
  }
  setSrc(map, "site-pins", { type: "FeatureCollection", features: pinFeatures });

  setSrc(map, "site-envelope", {
    type: "FeatureCollection",
    features: structures.flatMap((feature) => {
      if (structureEaveFt(feature) <= 0) return [];
      const env = structureEnvelope(feature);
      if (!env) return [];
      return [
        {
          ...env,
          properties: {
            id: feature.id,
            status: feature.status,
            selected: feature.id === site.selectedId,
          },
        },
      ];
    }),
  });

  setSrc(map, "site-structure", {
    type: "FeatureCollection",
    features: structures.flatMap((feature) => {
      const poly = structurePoly(feature);
      if (!poly) return [];
      const size = hasFootprint(feature)
        ? `${Math.round(structureAreaSqFt(feature)).toLocaleString()} sq ft`
        : `${feature.props.widthFt}×${feature.props.lengthFt} ft`;
      return [
        {
          ...poly,
          properties: {
            id: feature.id,
            status: feature.status,
            selected: feature.id === site.selectedId,
            img: Boolean(feature.props.imgQuadFt) && floorUrls.has(feature.id) && site.view === "plan",
            label: `${feature.label} ${size}`,
          },
        },
      ];
    }),
  });
  syncFloorImages(map);

  setSrc(map, "site-points", {
    type: "FeatureCollection",
    features: site.features
      .filter((f) => f.kind === "well" || f.kind === "septic" || f.kind === "front_door")
      .flatMap((f): Feature<Point>[] => {
        const center = featureCenter(f);
        if (!center) return [];
        return [
          {
            type: "Feature",
            properties: mapProps(f),
            geometry: { type: "Point", coordinates: center },
          },
        ];
      }),
  });

  setSrc(map, "site-driveway", {
    type: "FeatureCollection",
    features: site.features.flatMap((f): Feature<LineString>[] => {
      if (f.kind !== "driveway" || f.geom.type !== "LineString") return [];
      return [{ type: "Feature", properties: mapProps(f), geometry: f.geom }];
    }),
  });

  setSrc(map, "site-leach", {
    type: "FeatureCollection",
    features: site.features.flatMap((f): Feature<Polygon>[] => {
      if (f.kind !== "leach" || f.geom.type !== "Polygon") return [];
      return [{ type: "Feature", properties: mapProps(f), geometry: f.geom }];
    }),
  });

  setSrc(map, "site-easement", {
    type: "FeatureCollection",
    features: site.features.flatMap((f): Feature<Polygon | LineString>[] => {
      if (f.kind !== "easement") return [];
      if (f.geom.type === "Polygon" || f.geom.type === "LineString") {
        return [{ type: "Feature", properties: mapProps(f), geometry: f.geom }];
      }
      return [];
    }),
  });

  setSrc(map, "site-use-area", {
    type: "FeatureCollection",
    features: site.features.flatMap((f): Feature<Polygon>[] => {
      if (f.kind !== "use_area" || f.geom.type !== "Polygon" || !featureVisible(f)) return [];
      return [{ type: "Feature", properties: mapProps(f), geometry: f.geom }];
    }),
  });

  refreshDrawPreview(map);
}

function pickFeatureAt(lngLat: Position): PlanFeature | null {
  let bestPoint: PlanFeature | null = null;
  let bestFt = Infinity;
  for (const feature of site.features) {
    if (feature.geom.type !== "Point") continue;
    const dist = feetBetween(feature.geom.coordinates, lngLat);
    if (dist < bestFt) {
      bestFt = dist;
      bestPoint = feature;
    }
  }
  if (bestPoint && bestFt <= DOOR_SNAP_FT) return bestPoint;

  for (let i = site.features.length - 1; i >= 0; i--) {
    const feature = site.features[i];
    if (feature.kind === "structure") {
      const poly = structurePoly(feature);
      if (poly && pointInParcel(lngLat, poly.geometry)) return feature;
    }
    if (
      (feature.kind === "leach" || feature.kind === "easement") &&
      feature.geom.type === "Polygon" &&
      pointInParcel(lngLat, feature.geom)
    ) {
      return feature;
    }
  }
  let best: PlanFeature | null = null;
  let bestLine = 25;
  for (const feature of site.features) {
    if (feature.kind === "structure") continue;
    if (feature.geom.type === "Polygon") continue;
    if (feature.geom.type === "Point") {
      const dist = feetBetween(feature.geom.coordinates, lngLat);
      if (dist < bestLine) {
        bestLine = dist;
        best = feature;
      }
    } else if (feature.geom.type === "LineString") {
      const dist = minDistToLineFt(lngLat, feature.geom.coordinates);
      if (dist < bestLine) {
        bestLine = dist;
        best = feature;
      }
    }
  }
  if (best) return best;
  for (let i = site.features.length - 1; i >= 0; i--) {
    const feature = site.features[i];
    if (feature.kind !== "use_area" || feature.geom.type !== "Polygon") continue;
    if (!featureVisible(feature)) continue;
    if (pointInParcel(lngLat, feature.geom)) return feature;
  }
  return null;
}

function placeFrontDoor(lngLat: Position) {
  const structures = site.features.filter((f) => f.kind === "structure");
  const target = structures.find((f) => f.id === site.selectedId) ?? structures[0];
  const envelope = target ? structureEnvelope(target) : null;
  if (!envelope) return null;
  const snap = nearestOnPolygonFt(lngLat, envelope);
  if (!Number.isFinite(snap.distFt) || snap.distFt > DOOR_SNAP_FT) return null;
  return addFeature("front_door", snap.point, { label: "Front door" });
}

export type SiteClickResult =
  | false
  | "vertex"
  | "finished"
  | "rejected"
  | "placed"
  | "selected"
  | "pin-corner"
  | "pin-set";

export function handleSiteClick(map: MapLibreMap, lngLat: Position): SiteClickResult {
  if (!site.active) return false;
  if (site.pinStep === "corner" && site.geom) {
    const corners = parcelCorners(site.geom);
    let best = -1;
    let bestFt = Infinity;
    corners.forEach((corner, index) => {
      const d = feetBetween(corner, lngLat);
      if (d < bestFt) {
        bestFt = d;
        best = index;
      }
    });
    if (best < 0) return "rejected";
    site.pinCornerIndex = best;
    site.pinStep = "actual";
    refreshOverlays(map);
    return "pin-corner";
  }
  if (site.pinStep === "actual") {
    return addLinePin(map, lngLat, "map", MAP_TAP_ACC_FT) ? "pin-set" : "rejected";
  }
  if (isDrawKind(site.placeMode)) return addDrawVertex(map, lngLat);
  if (site.placeMode === "front_door") {
    const feature = placeFrontDoor(lngLat);
    if (!feature) {
      const el = document.getElementById("status");
      if (el) el.textContent = DOOR_REJECT_MSG;
      return "rejected";
    }
    site.placeMode = null;
    refreshOverlays(map);
    return "placed";
  }
  if (isPointKind(site.placeMode)) {
    const feature = addFeature(site.placeMode, lngLat);
    site.placeMode = null;
    if (feature) refreshOverlays(map);
    return "placed";
  }
  const hit = pickFeatureAt(lngLat);
  if (!hit) return false;
  site.selectedId = hit.id;
  site.status = hit.status;
  if (hit.kind === "use_area") site.useClass = parseUseClass(hit.props.useClass);
  refreshOverlays(map);
  return "selected";
}

export type DistanceStatus = "ok" | "tight" | "short" | "over";

export interface DistanceRow {
  structureId: string;
  structureLabel: string;
  eaveFt: number;
  side: string;
  lotFt: number;
  /** Greatest projection to this lot line, feet. 0 when it touches or crosses. */
  toBldgFt: number;
  /** ± band from how well the lot lines are known. */
  errFt: number;
  /** ok: clear of the setback even at the edge of the band. tight: clear, but inside the band. */
  status: DistanceStatus;
  /** Closest point on the projection, and on the lot line. */
  from: Position;
  to: Position;
}

/**
 * Greatest projection → every property line, exact in the local plane.
 * Packet uses `{ all: true }`; the inspector uses the selected structure.
 */
export function distanceSummary(opts?: { structureId?: string; all?: boolean }): DistanceRow[] {
  const ctx = siteLines();
  if (!ctx) return [];
  const structures = site.features.filter((f) => f.kind === "structure");
  const wantedId = opts?.structureId ?? site.selectedId;
  const selectedStruct = structures.find((f) => f.id === wantedId);
  const targets = opts?.all ? structures : selectedStruct ? [selectedStruct] : structures.slice(0, 1);
  const errFt = site.fix?.errFt ?? 0;
  const rows: DistanceRow[] = [];
  for (const structure of targets) {
    const envelope = structureEnvelope(structure);
    if (!envelope) continue;
    const ring = envelope.geometry.coordinates[0].slice(0, -1).map((p) => toXY(ctx.plane, p));
    const outside = ring.some((p) => !ctx.rings.some((lot) => pointInRing(p, lot)));
    const chunk = ctx.lines
      .map((line): DistanceRow => {
        const hit = ringToPathClosest(ring, line.path);
        const toBldgFt = hit.dist;
        let status: DistanceStatus = "ok";
        if (toBldgFt < 0.05) status = "over";
        else if (toBldgFt + 0.05 < site.lineFt) status = "short";
        else if (toBldgFt - errFt < site.lineFt) status = "tight";
        return {
          structureId: structure.id,
          structureLabel: structure.label,
          eaveFt: structureEaveFt(structure),
          side: line.side,
          lotFt: line.lengthFt,
          toBldgFt,
          errFt,
          status,
          from: toLngLat(ctx.plane, hit.from),
          to: toLngLat(ctx.plane, hit.to),
        };
      })
      .sort((a, b) => a.toBldgFt - b.toBldgFt);
    if (outside && chunk[0] && chunk[0].status !== "over") chunk[0].status = "over";
    rows.push(...chunk);
  }
  return rows;
}

// ----- floor-plan footprints

/** Drop a traced drawing on the lot as a structure. Lands mid-lot; drag it into place. */
export function addFloorPlanStructure(map: MapLibreMap, trace: TraceResult): PlanFeature | null {
  if (!site.geom) return null;
  const view = map.getCenter();
  const viewCenter: Position = [view.lng, view.lat];
  const center = pointInParcel(viewCenter, site.geom) ? viewCenter : parcelCentroid(site.geom);
  const status = site.status;
  const id = `structure-${Date.now()}`;
  const round = (n: number) => Math.round(n * 100) / 100;
  const feature: PlanFeature = {
    id,
    kind: "structure",
    status,
    label: defaultLabel("structure", status),
    geom: { type: "Point", coordinates: center },
    onPacket: true,
    props: {
      widthFt: round(trace.widthFt),
      lengthFt: round(trace.lengthFt),
      rotationDeg: 0,
      eaveFt: site.eaveFt,
      footprintFt: trace.footprintFt.map((p) => [round(p[0]), round(p[1])]),
      imgQuadFt: trace.imgQuadFt.map((p) => [round(p[0]), round(p[1])]),
      scaleBasis: trace.scaleBasis,
      source: "user",
    },
  };
  void saveFloorImage(id, trace.image);
  site.features.push(feature);
  site.selectedId = id;
  site.rotationDeg = 0;
  site.placeMode = null;
  schedulePersist();
  refreshOverlays(map);
  void showFloorImage(id, trace.image, feature).then(() => refreshOverlays(map));
  return feature;
}

/** Headings (0–90) that put a wall parallel to one of the lot lines. */
function squareAngles(): number[] {
  const ctx = siteLines();
  if (!ctx) return [];
  return ctx.lines.map((line) => bearingXY(line.path[0], line.path[line.path.length - 1]) % 90);
}

function snapRotation(deg: number, withinDeg: number): number {
  let best = deg;
  let bestDiff = withinDeg;
  for (const base of squareAngles()) {
    for (let k = -1; k <= 4; k++) {
      const cand = base + k * 90;
      const diff = Math.abs(cand - deg);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = cand;
      }
    }
  }
  return ((Math.round(best * 10) / 10) % 360 + 360) % 360;
}

/** Turn the selected structure the least amount that makes it square to the nearest lot line. */
export function squareSelectedToLot(map: MapLibreMap): boolean {
  const feature = selectedFeature();
  const ctx = siteLines();
  const center = feature ? featureCenter(feature) : null;
  if (!feature || feature.kind !== "structure" || !ctx || !center) return false;
  const at = toXY(ctx.plane, center);
  let nearest: SiteLine | null = null;
  let nearestFt = Infinity;
  for (const line of ctx.lines) {
    const d = ringToPathClosest([at, at, at], line.path).dist;
    if (d < nearestFt) {
      nearestFt = d;
      nearest = line;
    }
  }
  if (!nearest) return false;
  const base = bearingXY(nearest.path[0], nearest.path[nearest.path.length - 1]) % 90;
  const current = feature.props.rotationDeg ?? 0;
  let best = base;
  for (let k = -4; k <= 8; k++) {
    const cand = base + k * 90;
    if (Math.abs(cand - current) < Math.abs(best - current)) best = cand;
  }
  feature.props.rotationDeg = ((Math.round(best * 10) / 10) % 360 + 360) % 360;
  site.rotationDeg = feature.props.rotationDeg;
  schedulePersist();
  refreshOverlays(map);
  return true;
}

/** Slide the selected structure by feet east / north. */
export function nudgeSelected(map: MapLibreMap, eastFt: number, northFt: number): boolean {
  const feature = selectedFeature();
  const center = feature ? featureCenter(feature) : null;
  if (!feature || feature.kind !== "structure" || !center) return false;
  feature.geom = { type: "Point", coordinates: toLngLat(makePlane(center), [eastFt, northFt]) };
  schedulePersist();
  refreshOverlays(map);
  return true;
}

let dragState: null | { mode: "move" | "rotate"; id: string; start: Position; center: Position } = null;

/** Drag a selected structure to move it; drag its round handle to turn it. */
export function bindStructureDrag(map: MapLibreMap, onEdit: () => void) {
  let frame = 0;
  const redraw = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      refreshOverlays(map);
      onEdit();
    });
  };
  const begin = (event: MapMouseEvent | MapTouchEvent) => {
    if (!site.active || site.placeMode || site.pinStep || site.view !== "plan") return;
    if ("points" in event && event.points.length !== 1) return;
    const feature = selectedFeature();
    const center = feature ? featureCenter(feature) : null;
    if (!feature || feature.kind !== "structure" || !center) return;
    const at: Position = [event.lngLat.lng, event.lngLat.lat];
    const handle = handlePosition(feature);
    const poly = structurePoly(feature);
    let mode: "move" | "rotate";
    if (handle && pixelsApart(map, handle, at) <= 24) mode = "rotate";
    else if (poly && pointInParcel(at, poly.geometry)) mode = "move";
    else return;
    event.preventDefault();
    map.dragPan.disable();
    dragState = { mode, id: feature.id, start: at, center };
  };
  const move = (event: MapMouseEvent | MapTouchEvent) => {
    if (!dragState) return;
    const feature = site.features.find((f) => f.id === dragState!.id);
    if (!feature) return;
    const at: Position = [event.lngLat.lng, event.lngLat.lat];
    if (dragState.mode === "move") {
      feature.geom = {
        type: "Point",
        coordinates: [
          dragState.center[0] + (at[0] - dragState.start[0]),
          dragState.center[1] + (at[1] - dragState.start[1]),
        ],
      };
    } else {
      const raw = bearingXY([0, 0], toXY(makePlane(dragState.center), at));
      feature.props.rotationDeg = snapRotation(Math.round(raw * 2) / 2, 2);
      site.rotationDeg = feature.props.rotationDeg;
    }
    redraw();
  };
  const end = () => {
    if (!dragState) return;
    dragState = null;
    map.dragPan.enable();
    schedulePersist();
    refreshOverlays(map);
    onEdit();
  };
  map.on("mousedown", begin);
  map.on("touchstart", begin);
  map.on("mousemove", move);
  map.on("touchmove", move);
  map.on("mouseup", end);
  map.on("touchend", end);
  map.on("touchcancel", end);
  window.addEventListener("mouseup", end);
}

// ----- property-line correction

export function startPinning(map: MapLibreMap) {
  site.placeMode = null;
  site.drawVertices = [];
  site.pinStep = "corner";
  site.pinCornerIndex = null;
  refreshOverlays(map);
}

export function cancelPinning(map: MapLibreMap) {
  site.pinStep = null;
  site.pinCornerIndex = null;
  refreshOverlays(map);
}

/** Tie the chosen lot corner to where its monument really is. */
export function addLinePin(
  map: MapLibreMap,
  actual: Position,
  source: "gps" | "map",
  accFt: number,
): boolean {
  if (!site.countyGeom || site.pinCornerIndex == null) return false;
  const corner = parcelCorners(site.countyGeom)[site.pinCornerIndex];
  if (!corner) return false;
  const same = (p: Position) => feetBetween(p, corner) < 0.5;
  site.lineFix = {
    ...site.lineFix,
    pins: [
      ...site.lineFix.pins.filter((pin) => !same(pin.corner)),
      {
        id: `pin-${Date.now()}`,
        corner: [corner[0], corner[1]],
        actual: [actual[0], actual[1]],
        source,
        accFt: Math.round(Math.max(accFt, 0.1) * 10) / 10,
      },
    ],
  };
  site.pinStep = null;
  site.pinCornerIndex = null;
  recomputeGeom();
  schedulePersist();
  refreshOverlays(map);
  return true;
}

export function removeLinePin(map: MapLibreMap, id: string) {
  site.lineFix = { ...site.lineFix, pins: site.lineFix.pins.filter((pin) => pin.id !== id) };
  recomputeGeom();
  schedulePersist();
  refreshOverlays(map);
}

export function setAssumedErr(map: MapLibreMap, feet: number) {
  site.lineFix = { ...site.lineFix, assumedErrFt: Math.max(0, feet) };
  recomputeGeom();
  schedulePersist();
  refreshOverlays(map);
}
