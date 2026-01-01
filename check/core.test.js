const test = require("node:test");
const assert = require("node:assert");
const radar = require("../js/radar.js");
const motion = require("../js/motion.js");
const advect = require("../js/advect.js");
const outlook = require("../js/outlook.js");

const SIZE = 160;
const SHIFT = { u: 2.5, v: -1.5 };
const DRIFT = { u: 0.8, v: 0.3 };

function blobs(offsetX, offsetY) {
  const values = new Float64Array(SIZE * SIZE);
  const centres = [[60, 70, 9], [95, 60, 6], [80, 105, 12]];
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let dbz = 0;
      for (const [cx, cy, r] of centres) {
        const d2 = (x - cx - offsetX) ** 2 + (y - cy - offsetY) ** 2;
        dbz += 45 * Math.exp(-d2 / (2 * r * r));
      }
      values[y * SIZE + x] = dbz;
    }
  }
  return values;
}

function median(values) {
  const sorted = Array.from(values).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function spreadAlongX(values) {
  const c = centroid(values);
  let mass = 0;
  let second = 0;
  for (let i = 0; i < values.length; i++) {
    mass += values[i];
    second += values[i] * ((i % SIZE) - c.x) ** 2;
  }
  return second / mass;
}

function centroid(values) {
  let mass = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < values.length; i++) {
    mass += values[i];
    x += values[i] * (i % SIZE);
    y += values[i] * Math.floor(i / SIZE);
  }
  return { x: x / mass, y: y / mass };
}

test("optical flow finds a known shift", () => {
  const before = blobs(0, 0);
  const after = blobs(SHIFT.u, SHIFT.v);
  const flow = motion.opticalFlow(before, after, SIZE, SIZE);
  const inside = [];
  const insideV = [];
  for (let i = 0; i < before.length; i++) {
    if (before[i] > 20) {
      inside.push(flow.u[i]);
      insideV.push(flow.v[i]);
    }
  }
  assert.ok(Math.abs(median(inside) - SHIFT.u) < 0.15, `u ${median(inside)}`);
  assert.ok(Math.abs(median(insideV) - SHIFT.v) < 0.15, `v ${median(insideV)}`);
});

test("finite volume keeps every drop: inside plus outflow equals start", () => {
  const start = blobs(55, 0).map((dbz) => radar.rainRate(dbz));
  const u = new Float64Array(start.length).fill(6.3);
  const v = new Float64Array(start.length).fill(-2.1);
  const run = advect.finiteVolume(start, u, v, SIZE, SIZE, 6, 2);
  const before = advect.total(start);
  const last = run.snapshots[run.snapshots.length - 1];
  const after = advect.total(last) + run.outflows[run.outflows.length - 1];
  assert.ok(run.outflows[run.outflows.length - 1] > 0);
  assert.ok(Math.abs(after - before) / before < 1e-9, `${before} ${after}`);
});

test("finite volume moves the centre of mass by u times t", () => {
  const start = blobs(0, 0).map((dbz) => radar.rainRate(dbz));
  const u = new Float64Array(start.length).fill(DRIFT.u);
  const v = new Float64Array(start.length).fill(DRIFT.v);
  const frames = 6;
  const run = advect.finiteVolume(start, u, v, SIZE, SIZE, frames, 1, "upwind");
  const a = centroid(start);
  const b = centroid(run.snapshots[frames - 1]);
  assert.ok(Math.abs(b.x - a.x - DRIFT.u * frames) < 1e-9, `${b.x - a.x}`);
  assert.ok(Math.abs(b.y - a.y - DRIFT.v * frames) < 1e-9, `${b.y - a.y}`);
});

test("upwind smearing matches the Taylor prediction u t (1 - c)", () => {
  const start = blobs(0, 0).map((dbz) => radar.rainRate(dbz));
  const u = new Float64Array(start.length).fill(DRIFT.u);
  const v = new Float64Array(start.length);
  const frames = 6;
  const run = advect.finiteVolume(start, u, v, SIZE, SIZE, frames, 1, "upwind");
  const courant = DRIFT.u / run.substepsPerFrame;
  const grown = spreadAlongX(run.snapshots[frames - 1]) - spreadAlongX(start);
  assert.ok(Math.abs(grown - DRIFT.u * frames * (1 - courant)) < 1e-9, `${grown}`);
});

test("the flux limiter keeps every drop, never goes negative and smears less", () => {
  const start = blobs(30, 0).map((dbz) => radar.rainRate(dbz));
  const u = new Float64Array(start.length).fill(3.7);
  const v = new Float64Array(start.length).fill(1.9);
  const frames = 6;
  const limited = advect.finiteVolume(start, u, v, SIZE, SIZE, frames, 2, "limited");
  const upwind = advect.finiteVolume(start, u, v, SIZE, SIZE, frames, 2, "upwind");
  const last = limited.snapshots[limited.snapshots.length - 1];
  const before = advect.total(start);
  const after = advect.total(last) + limited.outflows[limited.outflows.length - 1];
  assert.ok(Math.abs(after - before) / before < 1e-9);
  assert.ok(Math.min(...last) >= 0);
  assert.ok(Math.max(...last) > Math.max(...upwind.snapshots[upwind.snapshots.length - 1]));
});

test("a member with a nudged wind is close to the main forecast shifted by the nudge", () => {
  const start = blobs(-30, 10).map((dbz) => radar.rainRate(dbz));
  const u = new Float64Array(start.length);
  const v = new Float64Array(start.length);
  for (let i = 0; i < start.length; i++) {
    u[i] = 3 + 0.01 * Math.floor(i / SIZE);
    v[i] = 0.5 - 0.005 * (i % SIZE);
  }
  const nudge = { u: 0.6, v: -0.4 };
  const frames = 6;
  const main = advect.finiteVolume(start, u, v, SIZE, SIZE, frames, 1);
  const member = advect.finiteVolume(start, u.map((x) => x + nudge.u), v.map((x) => x + nudge.v), SIZE, SIZE, frames, 1);
  const peak = Math.max(...main.snapshots[frames - 1]);
  let worst = 0;
  for (let y = 20; y < SIZE - 20; y += 3) {
    for (let x = 20; x < SIZE - 20; x += 3) {
      const shifted = motion.sample(main.snapshots[frames - 1], SIZE, SIZE, x - nudge.u * frames, y - nudge.v * frames);
      worst = Math.max(worst, Math.abs(shifted - member.snapshots[frames - 1][y * SIZE + x]));
    }
  }
  assert.ok(worst < 0.1 * peak, `${worst} of ${peak}`);
});

test("every palette colour decodes to its own dBZ", () => {
  const unique = radar.swatches.filter((s, i, all) => all.findIndex((t) => t.rgba.join() === s.rgba.join()) === i);
  const pixels = new Uint8ClampedArray(unique.flatMap((s) => s.rgba));
  const decoded = radar.decodePixels(pixels);
  unique.forEach((s, i) => assert.strictEqual(decoded[i], s.dbz));
});

test("canvas rounding of faint colours still decodes to the right dBZ", () => {
  const faint = radar.swatches.filter((s) => s.rgba[3] < 255);
  const rounded = faint.flatMap((s) => {
    const a = s.rgba[3] / 255;
    return [0, 1, 2].map((k) => Math.round(Math.round(s.rgba[k] * a) / a)).concat(s.rgba[3]);
  });
  const decoded = radar.decodePixels(new Uint8ClampedArray(rounded));
  faint.forEach((s, i) => assert.strictEqual(decoded[i], s.dbz));
});

test("23 dBZ is about 1 mm/h and weak echoes are dry", () => {
  assert.ok(Math.abs(radar.rainRate(23) - 1) < 0.01);
  assert.strictEqual(radar.rainRate(9), 0);
  assert.strictEqual(radar.rainRate(NaN), 0);
});

test("tile maths goes there and back", () => {
  const spot = radar.tilePosition(10.77, 106.7, 7);
  const back = radar.latLonOf(spot.x, spot.y, 7);
  assert.ok(Math.abs(back.lat - 10.77) < 1e-9 && Math.abs(back.lon - 106.7) < 1e-9);
});