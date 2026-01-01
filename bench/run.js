const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const radar = require("../js/radar.js");
const motion = require("../js/motion.js");
const advect = require("../js/advect.js");
const outlook = require("../js/outlook.js");

const CACHE = path.join(__dirname, "cache");
const WIDTH = 700;
const HEIGHT = 765;
const OUTSIDE_PV = 255;
const ORIGIN_INDEX = 3;
const LEADS = 6;
const THRESHOLDS = [1, 5];
const MARGIN = 64;
const POINTS_PER_EVENT = 200;
const BACKGROUND_SEED = 2026;
const NEW_RAIN_FLOOR = 0.1;
const PEAK_SHARE = 0.99;
const CALIBRATION_POINTS = 200;
const MOTION_GRID = [8, 12, 16, 20, 24, 32];
const GROWTH_GRID = [0.5, 1, 1.5, 2];
const ARRIVAL_GRID = [24, 32, 36, 40, 48];
const BINS = 5;
const FASTEST_KMH = 150;
const PIXEL_KM = 1;
const MAX_SHIFT = (FASTEST_KMH * outlook.MINUTES_PER_FRAME) / 60 / PIXEL_KM;
const SCHEME = "upwind";
const PEAK_METHODS = ["semiLagrangian", "upwind", "limited", "knmi"];

function readCube(file) {
  const bytes = zlib.gunzipSync(fs.readFileSync(path.join(CACHE, file)));
  const frame = WIDTH * HEIGHT;
  return Array.from({ length: bytes.length / frame }, (_, k) => bytes.subarray(k * frame, (k + 1) * frame));
}

function toDbz(frame) {
  const dbz = new Float32Array(frame.length);
  for (let i = 0; i < frame.length; i++) dbz[i] = frame[i] === OUTSIDE_PV ? radar.NO_ECHO_DBZ : 0.5 * frame[i] - 32;
  return dbz;
}

function distanceToOutside(frames) {
  const far = 1e9;
  const d = new Float64Array(WIDTH * HEIGHT).fill(far);
  for (let i = 0; i < d.length; i++) if (frames.some((f) => f[i] === OUTSIDE_PV)) d[i] = 0;
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const i = y * WIDTH + x;
      if (x === 0 || y === 0 || x === WIDTH - 1 || y === HEIGHT - 1) d[i] = Math.min(d[i], 0);
      if (x > 0) d[i] = Math.min(d[i], d[i - 1] + 1);
      if (y > 0) d[i] = Math.min(d[i], d[i - WIDTH] + 1);
      if (x > 0 && y > 0) d[i] = Math.min(d[i], d[i - WIDTH - 1] + Math.SQRT2);
      if (x < WIDTH - 1 && y > 0) d[i] = Math.min(d[i], d[i - WIDTH + 1] + Math.SQRT2);
    }
  }
  for (let y = HEIGHT - 1; y >= 0; y--) {
    for (let x = WIDTH - 1; x >= 0; x--) {
      const i = y * WIDTH + x;
      if (x < WIDTH - 1) d[i] = Math.min(d[i], d[i + 1] + 1);
      if (y < HEIGHT - 1) d[i] = Math.min(d[i], d[i + WIDTH] + 1);
      if (x < WIDTH - 1 && y < HEIGHT - 1) d[i] = Math.min(d[i], d[i + WIDTH + 1] + Math.SQRT2);
      if (x > 0 && y < HEIGHT - 1) d[i] = Math.min(d[i], d[i + WIDTH - 1] + Math.SQRT2);
    }
  }
  return d;
}

function contingency(guess, truth, inside, threshold) {
  let hits = 0;
  let misses = 0;
  let falseAlarms = 0;
  for (let i = 0; i < truth.length; i++) {
    if (!inside[i]) continue;
    const f = guess[i] >= threshold;
    const t = truth[i] >= threshold;
    if (f && t) hits++;
    else if (f) falseAlarms++;
    else if (t) misses++;
  }
  return { hits, misses, falseAlarms };
}

function quantileOf(values, share) {
  return outlook.quantile(values, share) ?? 0;
}

function wetValues(field, inside, threshold) {
  const out = [];
  for (let i = 0; i < field.length; i++) if (inside[i] && field[i] >= threshold) out.push(field[i]);
  return out;
}

function pickPoints(inside, count, seed) {
  const random = outlook.seededRandom(seed);
  const points = [];
  for (let tries = 0; points.length < count && tries < 100000; tries++) {
    const x = Math.floor(random() * WIDTH);
    const y = Math.floor(random() * HEIGHT);
    if (inside[y * WIDTH + x]) points.push({ x, y });
  }
  return points;
}

function loadEvent(event) {
  const observed = readCube(`${event.id}.observed.u8.gz`);
  const knmi = readCube(`${event.id}.knmi.u8.gz`);
  const dbz = observed.map(toDbz);
  const rates = dbz.map((d) => radar.rainField(d));
  const distance = distanceToOutside(observed);
  const inside = distance.map((d) => d >= MARGIN);
  const knmiRates = knmi.map((frame) => radar.rainField(toDbz(frame)));
  return { dbz, rates, inside, knmiRates };
}

function forecasts(data) {
  const pairs = [ORIGIN_INDEX - 1, ORIGIN_INDEX].map((k) => motion.opticalFlow(data.dbz[k - 1], data.dbz[k], WIDTH, HEIGHT, MAX_SHIFT));
  const flow = motion.meanFlow(pairs);
  const start = data.rates[ORIGIN_INDEX];
  return {
    flow,
    start,
    methods: {
      persistence: advect.persistence(start, LEADS).snapshots,
      semiLagrangian: advect.semiLagrangian(start, flow.u, flow.v, WIDTH, HEIGHT, LEADS).snapshots,
      upwind: advect.finiteVolume(start, flow.u, flow.v, WIDTH, HEIGHT, LEADS, 1, "upwind").snapshots,
      limited: advect.finiteVolume(start, flow.u, flow.v, WIDTH, HEIGHT, LEADS, 1, "limited").snapshots,
      knmi: data.knmiRates,
    },
  };
}

function scoreMaps(data, made) {
  const out = {};
  for (const [method, snapshots] of Object.entries(made.methods)) {
    out[method] = {};
    for (const threshold of THRESHOLDS) {
      out[method][threshold] = snapshots.map((guess, k) => contingency(guess, data.rates[ORIGIN_INDEX + 1 + k], data.inside, threshold));
    }
  }
  return out;
}

function newRainShare(data, made) {
  const truth = data.rates[ORIGIN_INDEX + LEADS];
  const carried = made.methods.semiLagrangian[LEADS - 1];
  let wet = 0;
  let unexplained = 0;
  for (let i = 0; i < truth.length; i++) {
    if (!data.inside[i] || truth[i] < THRESHOLDS[0]) continue;
    wet++;
    if (carried[i] < NEW_RAIN_FLOOR) unexplained++;
  }
  return { wet, unexplained };
}

function peaks(data, made) {
  const truth = wetValues(data.rates[ORIGIN_INDEX + LEADS], data.inside, THRESHOLDS[0]);
  const out = { observed: quantileOf(truth, PEAK_SHARE) };
  for (const method of PEAK_METHODS) {
    out[method] = quantileOf(wetValues(made.methods[method][LEADS - 1], data.inside, THRESHOLDS[0]), PEAK_SHARE);
  }
  return out;
}

function pointRuns(data, made, points, options) {
  const scheme = options.scheme || SCHEME;
  return points.map(({ x, y }) => ({
    truth: data.rates.slice(ORIGIN_INDEX).map((field) => field[y * WIDTH + x]),
    deterministic: outlook.seriesAt(made.start, made.methods[scheme], WIDTH, HEIGHT, x, y),
    runs: outlook.memberRuns(made.start, made.methods[scheme], made.flow, WIDTH, HEIGHT, x, y, Object.assign({ perFrame: 1 }, options)),
    propagated: outlook.propagatedArrival(made.start, made.flow, WIDTH, HEIGHT, x, y, options),
  }));
}

function recordsFrom(runs, growthNoise) {
  const minutes = outlook.MINUTES_PER_FRAME;
  return runs.map((point) => {
    const group = outlook.summarize(point.runs, growthNoise, outlook.WET);
    return {
      dryNow: point.truth[0] < outlook.WET,
      wetWithinHour: point.truth.some((r) => r >= outlook.WET),
      chance: group.chanceWithinHour,
      truthArrival: outlook.arrival(point.truth, minutes, outlook.WET),
      deterministicArrival: outlook.arrival(point.deterministic, minutes, outlook.WET),
      ensembleArrival: group.arrival,
      propagated: point.propagated,
      truthAmount: outlook.amount(point.truth, minutes),
      forecastAmount: group.amount,
    };
  });
}

function brier(records) {
  if (!records.length) return null;
  return records.reduce((s, r) => s + (r.chance - (r.wetWithinHour ? 1 : 0)) ** 2, 0) / records.length;
}

function events(split) {
  const log = JSON.parse(fs.readFileSync(path.join(CACHE, "events.json"), "utf8"));
  return log.events.filter((e) => e.split === split);
}

function evaluate(split) {
  const list = events(split);
  const results = [];
  const started = Date.now();
  list.forEach((event, n) => {
    const data = loadEvent(event);
    const made = forecasts(data);
    const points = pickPoints(data.inside, POINTS_PER_EVENT, BACKGROUND_SEED + n);
    results.push({
      id: event.id,
      season: event.season,
      maps: scoreMaps(data, made),
      newRain: newRainShare(data, made),
      peaks: peaks(data, made),
      points: recordsFrom(pointRuns(data, made, points, {}), outlook.GROWTH_NOISE),
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    console.log(`${String(n + 1).padStart(3)}/${list.length}  ${event.id.padEnd(32)} ${seconds.padStart(5)} s`);
  });
  fs.writeFileSync(path.join(CACHE, `results-${split}.json`), JSON.stringify(results));
  return results;
}

function coverage(records) {
  const arriving = records.filter((r) => r.dryNow && r.truthArrival !== null);
  const band = arriving.filter((r) => r.ensembleArrival.low !== null && r.truthArrival >= r.ensembleArrival.low && r.truthArrival <= r.ensembleArrival.high).length;
  const withSigma = arriving.filter((r) => r.propagated);
  const sigma = withSigma.filter((r) => Math.abs(r.propagated.minutes - r.truthArrival) <= r.propagated.plusMinus).length;
  const needed = outlook.quantile(withSigma.map((r) => Math.abs(r.propagated.minutes - r.truthArrival) / Math.max(r.propagated.plusMinus, 1e-9)), 0.68);
  return `band ${band}/${arriving.length}  sigma ${sigma}/${withSigma.length}  sigma scale needed ${needed.toFixed(2)}`;
}

function calibrate() {
  const prepared = events("train").map((event, n) => {
    const data = loadEvent(event);
    return { data, made: forecasts(data), points: pickPoints(data.inside, CALIBRATION_POINTS, BACKGROUND_SEED + 500 + n) };
  });
  const rows = [];
  for (const motionNoise of MOTION_GRID) {
    const options = { motionNoise };
    const runs = prepared.flatMap(({ data, made, points }) => pointRuns(data, made, points, options));
    for (const growthNoise of GROWTH_GRID) {
      const records = recordsFrom(runs, growthNoise);
      const dry = brier(records.filter((r) => r.dryNow));
      rows.push({ motionNoise, growthNoise, brierDryNow: dry, brierAll: brier(records) });
      console.log(`motion ${String(motionNoise).padEnd(4)} growth ${String(growthNoise).padEnd(4)} brier dry-now ${dry.toFixed(4)}  all ${brier(records).toFixed(4)}  ${coverage(records)}`);
    }
  }
  for (const arrivalNoise of ARRIVAL_GRID) {
    const found = prepared.flatMap(({ data, made, points }) => points.map(({ x, y }) => ({
      truth: outlook.arrival(data.rates.slice(ORIGIN_INDEX).map((field) => field[y * WIDTH + x]), outlook.MINUTES_PER_FRAME, outlook.WET),
      dryNow: data.rates[ORIGIN_INDEX][y * WIDTH + x] < outlook.WET,
      propagated: outlook.propagatedArrival(made.start, made.flow, WIDTH, HEIGHT, x, y, { arrivalNoise }),
    }))).filter((r) => r.dryNow && r.truth !== null && r.propagated);
    const inside = found.filter((r) => Math.abs(r.propagated.minutes - r.truth) <= r.propagated.plusMinus).length;
    rows.push({ arrivalNoise, inside, of: found.length });
    console.log(`arrival ${String(arrivalNoise).padEnd(4)} inside +- ${inside}/${found.length}  ${(inside / found.length).toFixed(2)}`);
  }
  fs.writeFileSync(path.join(CACHE, "calibration.json"), JSON.stringify(rows, null, 1));
}

function sumCounts(list) {
  return list.reduce((s, c) => ({ hits: s.hits + c.hits, misses: s.misses + c.misses, falseAlarms: s.falseAlarms + c.falseAlarms }), { hits: 0, misses: 0, falseAlarms: 0 });
}

function csi(c) {
  return c.hits / Math.max(1, c.hits + c.misses + c.falseAlarms);
}

function report(split) {
  const results = JSON.parse(fs.readFileSync(path.join(CACHE, `results-${split}.json`), "utf8"));
  const methods = Object.keys(results[0].maps);
  for (const season of ["all", "summer", "winter"]) {
    const chosen = results.filter((r) => season === "all" || r.season === season);
    console.log(`\n${split} ${season}: ${chosen.length} events, CSI pooled over events, leads 10..60 min`);
    for (const threshold of THRESHOLDS) {
      for (const method of methods) {
        const row = Array.from({ length: LEADS }, (_, k) => csi(sumCounts(chosen.map((r) => r.maps[method][threshold][k]))).toFixed(3));
        console.log(`  ${String(threshold).padStart(2)} mm/h  ${method.padEnd(15)} ${row.join("  ")}`);
      }
    }
    const fresh = chosen.reduce((s, r) => ({ wet: s.wet + r.newRain.wet, unexplained: s.unexplained + r.newRain.unexplained }), { wet: 0, unexplained: 0 });
    console.log(`  rain at 60 min with no rain upstream at 0: ${(fresh.unexplained / Math.max(1, fresh.wet)).toFixed(3)}`);
    const p = chosen.map((r) => r.peaks);
    console.log(`  99th percentile rate at 60 min (mm/h): observed ${mean(p.map((x) => x.observed)).toFixed(1)}  ${PEAK_METHODS.map((m) => `${m} ${mean(p.map((x) => x[m])).toFixed(1)}`).join("  ")}`);
    pointSummary(chosen.flatMap((r) => r.points));
  }
}

function mean(values) {
  return values.length ? values.reduce((s, x) => s + x, 0) / values.length : 0;
}

function pointSummary(points) {
  const dry = points.filter((p) => p.dryNow);
  const arriving = dry.filter((p) => p.truthArrival !== null);
  console.log(`  points ${points.length}, dry at start ${dry.length}, rain arrives within the hour ${arriving.length}`);
  console.log(`  brier all ${brier(points).toFixed(4)}  dry-now ${brier(dry).toFixed(4)}  climatology dry-now ${climatology(dry).toFixed(4)}`);
  const edges = Array.from({ length: BINS + 1 }, (_, k) => k / BINS);
  const rows = [];
  for (let b = 0; b < BINS; b++) {
    const inBin = points.filter((p) => p.chance >= edges[b] && (p.chance < edges[b + 1] || (b === BINS - 1 && p.chance <= 1)));
    if (inBin.length) rows.push(`${edges[b].toFixed(1)}-${edges[b + 1].toFixed(1)}: said ${mean(inBin.map((p) => p.chance)).toFixed(2)} got ${mean(inBin.map((p) => (p.wetWithinHour ? 1 : 0))).toFixed(2)} n ${inBin.length}`);
  }
  console.log(`  reliability  ${rows.join("   ")}`);
  const errors = arriving.filter((p) => p.deterministicArrival !== null).map((p) => Math.abs(p.deterministicArrival - p.truthArrival));
  const caught = arriving.filter((p) => p.deterministicArrival !== null).length;
  const inside = arriving.filter((p) => p.ensembleArrival.low !== null && p.truthArrival >= p.ensembleArrival.low && p.truthArrival <= p.ensembleArrival.high).length;
  const withBand = arriving.filter((p) => p.propagated);
  const inBand = withBand.filter((p) => Math.abs(p.propagated.minutes - p.truthArrival) <= p.propagated.plusMinus).length;
  console.log(`  arrival: caught ${caught}/${arriving.length}, median error ${outlook.quantile(errors, 0.5)?.toFixed(1)} min, truth inside 10-90% band ${inside}/${arriving.length}, inside propagated +- ${inBand}/${withBand.length}`);
}

function climatology(points) {
  if (!points.length) return 0;
  const base = mean(points.map((p) => (p.wetWithinHour ? 1 : 0)));
  return mean(points.map((p) => (base - (p.wetWithinHour ? 1 : 0)) ** 2));
}

const job = process.argv[2];
if (job === "calibrate") calibrate();
else if (job === "report") report(process.argv[3] || "test");
else evaluate(job || "test");