// Run: node --experimental-strip-types scripts/test-dimmatch.mjs
import assert from "node:assert/strict";
import { parseDimension, collectDimensions, matchScale, canonicalDim } from "../src/dimmatch.ts";

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

near(parseDimension(`48'-0"`), 48, 1e-9, "48'-0\"");
near(parseDimension(`48' - 6"`), 48.5, 1e-9, "spaced");
near(parseDimension(`48’-6”`), 48.5, 1e-9, "curly marks");
near(parseDimension(`48'-6''`), 48.5, 1e-9, "double-apostrophe inches");
near(parseDimension(`36'`), 36, 1e-9, "feet only");
near(parseDimension(`12'-6 1/2"`), 12 + 6.5 / 12, 1e-9, "fraction");
near(parseDimension(`48-0`), 48, 1e-9, "bare");
near(parseDimension(`48-0"`), 48, 1e-9, "bare with inch mark (OCR drops the foot mark)");
assert.equal(parseDimension("BEDROOM"), null);
assert.equal(parseDimension("48"), null, "bare number is not a dimension");
assert.equal(parseDimension(`3'-0"`), null, "door-width dims are below the floor");
assert.equal(parseDimension(`10'-14"`), null, "inches ≥ 12");
assert.equal(parseDimension(`1/4" = 1'-0"`), null, "scale note");

assert.equal(canonicalDim(48), `48'-0"`);
assert.equal(canonicalDim(48.5), `48'-6"`);
assert.equal(canonicalDim(12 + 6.5 / 12), `12'-6 1/2"`);
assert.equal(canonicalDim(30 + 3.25 / 12), `30'-3 1/4"`);
// split runs merge: `48'` + `-0"`
{
  const dims = collectDimensions([
    { text: "48'", x: 300, y: 600, w: 30, h: 12, orient: "h", conf: 1 },
    { text: `-0"`, x: 330, y: 600, w: 24, h: 12, orient: "h", conf: 1 },
  ]);
  assert.equal(dims.length, 1);
  near(dims[0].feet, 48, 1e-9, "merged");
}
// vertical text reading bottom-to-top: `36'` is lower on the page than `-0"`
{
  const dims = collectDimensions([
    { text: `-0"`, x: 70, y: 245, w: 24, h: 12, orient: "v", rev: true, conf: 1 },
    { text: "36'", x: 70, y: 275, w: 30, h: 12, orient: "v", rev: true, conf: 1 },
  ]);
  assert.equal(dims.length, 1);
  near(dims[0].feet, 36, 1e-9, "merged rev");
  near(dims[0].y, 261.5, 1e-9, "rev centre");
}
// two separate dims on one line stay separate
{
  const dims = collectDimensions([
    { text: `20'-0"`, x: 100, y: 50, w: 50, h: 12, orient: "h", conf: 1 },
    { text: `28'-0"`, x: 400, y: 50, w: 50, h: 12, orient: "h", conf: 1 },
  ]);
  assert.equal(dims.length, 2);
}

// 48 × 36 building outline at 10 px/ft, drawn at (100,80). Overall dims outside it, room labels inside.
const box = { minX: 100, minY: 80, maxX: 580, maxY: 440 };
const D = (text, feet, orient, x, y) => ({ text, feet, orient, x, y, size: 12, length: 50, conf: 1 });
const overallH = D(`48'-0"`, 48, "h", 340, 470);
const overallV = D(`36'-0"`, 36, "v", 70, 260);
const roomH = D(`14'-0"`, 14, "h", 200, 200);
const roomV = D(`12'-0"`, 12, "v", 300, 300);

{
  const m = matchScale(box, [roomH, overallH, roomV, overallV]);
  near(m.ftPerPx, 0.1, 1e-9, "scale");
  assert.equal(m.confidence, "high");
  assert.equal(m.h.text, `48'-0"`);
  assert.equal(m.v.text, `36'-0"`);
}
// sloppy trace (1% off) still agrees
{
  const m = matchScale({ ...box, maxX: 585, maxY: 437 }, [overallH, overallV]);
  assert.ok(m); near(m.ftPerPx, 0.1, 0.002, "sloppy scale");
}
// agreeing overall dims pin each axis, so the overall size is exactly what is printed
{
  const sloppy = { ...box, maxX: 584, maxY: 438 };
  const m = matchScale(sloppy, [overallH, overallV]);
  near((sloppy.maxX - sloppy.minX) * m.sx, 48, 1e-9, "pinned width");
  near((sloppy.maxY - sloppy.minY) * m.sy, 36, 1e-9, "pinned height");
}
// a wrong pair never wins: only a window-width dimension on one axis, and it is inside → no pair, no outside lone
{
  const m = matchScale(box, [roomH]);
  assert.equal(m, null);
}
// one axis found only → single dimension, flagged check
{
  const m = matchScale(box, [overallH]);
  assert.equal(m.confidence, "check");
  near(m.ftPerPx, 0.1, 1e-9, "lone scale");
  assert.equal(m.v, null);
}
// OCR text must not set the scale from one axis alone
assert.equal(matchScale(box, [overallH], { allowLone: false }), null);
// axes disagree by 20% (trace is wrong or drawing not to scale) → refuse the pair, fall back to a lone dim
{
  const m = matchScale(box, [overallH, D(`30'-0"`, 30, "v", 70, 260)]);
  assert.equal(m.confidence, "check");
  assert.ok(m.v === null || m.h === null);
}
// ambiguity is flagged: two different pairs both fit
{
  const m = matchScale(box, [overallH, overallV, D(`24'-0"`, 24, "h", 340, 40), D(`18'-0"`, 18, "v", 620, 260)]);
  assert.equal(m.confidence, "check");
}
console.log("dimmatch tests passed");
