// Run: node --experimental-strip-types scripts/test-plane.mjs
import assert from "node:assert/strict";
import {
  makePlane, toXY, toLngLat, feetBetweenLngLat, segSegClosest, ringToPathClosest,
  offsetRing, lotLines, fitRigid, applyRigid, parseFeet, formatFt1, formatFtIn,
  rotateCw, pointInRing, ringArea,
} from "../src/plane.ts";

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

// Reference lengths at 48.28°N on WGS84: 1° lat = 111,203.6 m, 1° lng = 74,236.1 m... check
// against the closed-form series rather than trusting the same formula twice.
{
  const lat = 48.28, phi = (lat * Math.PI) / 180;
  const mPerDegLat = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi) - 0.0023 * Math.cos(6 * phi);
  const mPerDegLng = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi) + 0.118 * Math.cos(5 * phi);
  const plane = makePlane([-116.55, lat]);
  near(plane.ftPerDegLat, mPerDegLat / 0.3048, 0.5, "ft per deg lat");
  near(plane.ftPerDegLng, mPerDegLng / 0.3048, 0.5, "ft per deg lng");
  const p = toLngLat(plane, [1320, -660]);
  const back = toXY(plane, p);
  near(back[0], 1320, 1e-6, "round trip x");
  near(back[1], -660, 1e-6, "round trip y");
  near(feetBetweenLngLat([-116.55, lat], p), Math.hypot(1320, 660), 0.05, "feetBetween");
}

// segment distance
near(segSegClosest([0, 0], [10, 0], [0, 5], [10, 5]).dist, 5, 1e-9, "parallel");
near(segSegClosest([0, 0], [10, 0], [5, -5], [5, 5]).dist, 0, 1e-9, "crossing");
near(segSegClosest([0, 0], [10, 0], [13, 4], [20, 4]).dist, 5, 1e-9, "endpoint");

// A lot corner poking toward a wall: vertex-only checks from the building miss this.
{
  const wall = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const hit = ringToPathClosest(wall, [[-50, 60], [20, 37], [90, 60]]);
  near(hit.dist, 7, 1e-9, "lot corner to wall");
}

// eave offset: square 10×10 with 2 ft eaves → 14×14
{
  const sq = offsetRing([[0, 0], [10, 0], [10, 10], [0, 10]], 2);
  near(ringArea(sq), 196, 1e-9, "offset ccw area");
  const cw = offsetRing([[0, 0], [0, 10], [10, 10], [10, 0]], 2);
  near(ringArea(cw), 196, 1e-9, "offset cw area");
  // L shape: area + perimeter*e + convex corners*e² − reflex corner*e²
  const L = [[0, 0], [20, 0], [20, 10], [10, 10], [10, 20], [0, 20]];
  near(ringArea(offsetRing(L, 1)), 300 + 80 + 5 - 1, 1e-9, "offset L area");
}

// lot lines merge a straight boundary digitized as several edges
{
  const ring = [[0, 0], [50, 0.2], [100, 0], [100, 80], [0, 80], [0, 0]];
  const lines = lotLines(ring);
  assert.equal(lines.length, 4, "four lot lines");
  near(lines.reduce((s, l) => s + l.lengthFt, 0), 360, 0.01, "perimeter");
}
// seam in the middle of a straight run
{
  const ring = [[50, 0], [100, 0], [100, 80], [0, 80], [0, 0]];
  assert.equal(lotLines(ring).length, 4, "seam merge");
}

// rigid fit recovers a known shift + rotation
{
  const truth = { theta: 0.02, tx: 7, ty: -4 };
  const from = [[0, 0], [200, 0], [200, 300], [0, 300]];
  const to = from.map((p) => applyRigid(truth, p));
  const fit = fitRigid(from, to);
  near(fit.theta, 0.02, 1e-9, "theta");
  near(fit.tx, 7, 1e-6, "tx");
  near(fit.rmsFt, 0, 1e-6, "rms");
  const one = fitRigid([[5, 5]], [[8, 1]]);
  near(one.tx, 3, 1e-9, "single pin shift x");
  near(one.theta, 0, 1e-12, "single pin no rotation");
}

// plan dimensions
near(parseFeet("40"), 40, 1e-9, "40");
near(parseFeet("40.5"), 40.5, 1e-9, "40.5");
near(parseFeet("40' 6\""), 40.5, 1e-9, "40' 6\"");
near(parseFeet("40'-6\""), 40.5, 1e-9, "40'-6\"");
near(parseFeet("40-6"), 40.5, 1e-9, "40-6");
near(parseFeet("40 6 1/2"), 40 + 6.5 / 12, 1e-9, "40 6 1/2");
near(parseFeet("40ft 6in"), 40.5, 1e-9, "40ft 6in");
near(parseFeet("12'"), 12, 1e-9, "12'");
assert.equal(parseFeet("abc"), null);
assert.equal(parseFeet(""), null);
assert.equal(formatFt1(32.44), "32.4 ft");
assert.equal(formatFtIn(40.5), "40' 6\"");
assert.equal(formatFtIn(11.999), "12'");

// rotation convention: 90° turns north into east
{
  const [x, y] = rotateCw([0, 1], 90);
  near(x, 1, 1e-12, "rot x"); near(y, 0, 1e-12, "rot y");
}
assert.ok(pointInRing([5, 5], [[0, 0], [10, 0], [10, 10], [0, 10]]));
assert.ok(!pointInRing([15, 5], [[0, 0], [10, 0], [10, 10], [0, 10]]));

console.log("plane tests passed");
