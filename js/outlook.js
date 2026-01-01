(function (root) {
  const motion = typeof require === "function" ? require("./motion.js") : root.UpwindMotion;

  const WET = 0.5;
  const MINUTES_PER_FRAME = 10;
  const MEMBERS = 200;
  const MOTION_NOISE = 16;
  const GROWTH_NOISE = 1.5;
  const ARRIVAL_NOISE = 36;
  const CROP_PAD = 12;
  const REACH_MARGIN = 1.5;
  const SPEED_QUANTILE = 0.9;
  const SPEED_SAMPLE_STRIDE = 7;
  const SEARCH_STEP = 0.5;
  const PIXEL_DOUBT = 0.5;
  const SEED = 1005;

  function seededRandom(seed) {
    let state = seed >>> 0;
    return function () {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function gaussian(random) {
    const a = Math.max(random(), 1e-12);
    return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * random());
  }

  function seriesAt(start, snapshots, width, height, x, y) {
    return [start, ...snapshots].map((field) => motion.sample(field, width, height, x, y));
  }

  function arrival(series, minutesPerStep, threshold) {
    if (series[0] >= threshold) return 0;
    for (let k = 1; k < series.length; k++) {
      if (series[k] >= threshold) {
        const part = (threshold - series[k - 1]) / (series[k] - series[k - 1]);
        return (k - 1 + part) * minutesPerStep;
      }
    }
    return null;
  }

  function amount(series, minutesPerStep) {
    let millimetres = 0;
    for (let k = 1; k < series.length; k++) millimetres += ((series[k - 1] + series[k]) / 2) * (minutesPerStep / 60);
    return millimetres;
  }

  function quantile(values, share) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const position = share * (sorted.length - 1);
    const low = Math.floor(position);
    const high = Math.min(sorted.length - 1, low + 1);
    return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
  }

  function localSpread(start, flow, width, height, x, y, radius) {
    let weight = 0;
    const sum = { uu: 0, uv: 0, vv: 0 };
    for (let yy = Math.max(0, Math.floor(y - radius)); yy <= Math.min(height - 1, Math.ceil(y + radius)); yy++) {
      for (let xx = Math.max(0, Math.floor(x - radius)); xx <= Math.min(width - 1, Math.ceil(x + radius)); xx++) {
        const i = yy * width + xx;
        if ((xx - x) ** 2 + (yy - y) ** 2 > radius * radius || !(start[i] > 0)) continue;
        weight += start[i];
        sum.uu += start[i] * flow.spread.uu[i];
        sum.uv += start[i] * flow.spread.uv[i];
        sum.vv += start[i] * flow.spread.vv[i];
      }
    }
    if (weight === 0) {
      const i = Math.round(y) * width + Math.round(x);
      return { uu: flow.spread.uu[i], uv: flow.spread.uv[i], vv: flow.spread.vv[i] };
    }
    return { uu: sum.uu / weight, uv: sum.uv / weight, vv: sum.vv / weight };
  }

  function rainSpeed(start, flow) {
    const speeds = [];
    for (let i = 0; i < start.length; i += SPEED_SAMPLE_STRIDE) if (start[i] >= WET) speeds.push(Math.hypot(flow.u[i], flow.v[i]));
    return quantile(speeds, SPEED_QUANTILE) || 0;
  }

  function reach(start, flow, width, height, x, y, frames) {
    const i = Math.round(y) * width + Math.round(x);
    const speed = Math.max(Math.hypot(flow.u[i], flow.v[i]), rainSpeed(start, flow));
    return Math.ceil(frames * speed * REACH_MARGIN + CROP_PAD);
  }

  function cholesky(c) {
    const a = Math.sqrt(Math.max(c.uu, 0));
    const b = a > 0 ? c.uv / a : 0;
    const d = Math.sqrt(Math.max(c.vv - b * b, 0));
    return { a, b, d };
  }

  function memberRuns(start, snapshots, flow, width, height, x, y, options = {}) {
    const settings = Object.assign({ perFrame: 2, members: MEMBERS, motionNoise: MOTION_NOISE, seed: SEED }, options);
    const frames = snapshots.length / settings.perFrame;
    const factor = cholesky(localSpread(start, flow, width, height, x, y, reach(start, flow, width, height, x, y, frames)));
    const random = seededRandom(settings.seed);
    const now = motion.sample(start, width, height, x, y);
    const members = [];
    for (let m = 0; m < settings.members; m++) {
      const z1 = gaussian(random);
      const z2 = gaussian(random);
      const draw = gaussian(random);
      const du = settings.motionNoise * factor.a * z1;
      const dv = settings.motionNoise * (factor.b * z1 + factor.d * z2);
      const series = [now];
      snapshots.forEach((field, k) => {
        const elapsed = (k + 1) / settings.perFrame;
        series.push(motion.sample(field, width, height, x - du * elapsed, y - dv * elapsed));
      });
      members.push({ series, draw });
    }
    return { minutesPerStep: MINUTES_PER_FRAME / settings.perFrame, members };
  }

  function summarize(runs, growthNoise, wet) {
    const step = runs.minutesPerStep;
    const members = runs.members.map(({ series, draw }) => series.map((rate, k) => rate * Math.exp((growthNoise * draw * k * step) / 60)));
    const chance = members[0].map((_, k) => members.filter((s) => s[k] >= wet).length / members.length);
    const wetMembers = members.filter((s) => s.some((rate) => rate >= wet));
    const arrivals = wetMembers.map((s) => arrival(s, step, wet));
    const amounts = members.map((s) => amount(s, step));
    return {
      minutesPerStep: step,
      chance,
      chanceWithinHour: wetMembers.length / members.length,
      arrival: { low: quantile(arrivals, 0.1), middle: quantile(arrivals, 0.5), high: quantile(arrivals, 0.9) },
      amount: { low: quantile(amounts, 0.1), middle: quantile(amounts, 0.5), high: quantile(amounts, 0.9) },
    };
  }

  function ensemble(start, snapshots, flow, width, height, x, y, options = {}) {
    const runs = memberRuns(start, snapshots, flow, width, height, x, y, options);
    return summarize(runs, options.growthNoise ?? GROWTH_NOISE, options.wet ?? WET);
  }

  function upstreamDistance(start, flow, width, height, x, y, frames, threshold) {
    const i = Math.round(y) * width + Math.round(x);
    const speed = Math.hypot(flow.u[i], flow.v[i]);
    if (speed < 1e-6) return null;
    const ex = flow.u[i] / speed;
    const ey = flow.v[i] / speed;
    const limit = frames * speed * REACH_MARGIN + CROP_PAD;
    for (let d = 0; d <= limit; d += SEARCH_STEP) {
      const sx = x - ex * d;
      const sy = y - ey * d;
      if (sx < 0 || sy < 0 || sx > width - 1 || sy > height - 1) return null;
      if (motion.sample(start, width, height, sx, sy) >= threshold) return { distance: d, speed, ex, ey };
    }
    return null;
  }

  function propagatedArrival(start, flow, width, height, x, y, options) {
    const settings = Object.assign({ frames: 6, arrivalNoise: ARRIVAL_NOISE, wet: WET }, options);
    const found = upstreamDistance(start, flow, width, height, x, y, settings.frames, settings.wet);
    if (!found) return null;
    const spread = localSpread(start, flow, width, height, x, y, reach(start, flow, width, height, x, y, settings.frames));
    const along = found.ex * found.ex * spread.uu + 2 * found.ex * found.ey * spread.uv + found.ey * found.ey * spread.vv;
    const speedDoubt = settings.arrivalNoise * Math.sqrt(Math.max(along, 0));
    const frames = found.distance / found.speed;
    const doubtFrames = Math.hypot(PIXEL_DOUBT / found.speed, (found.distance * speedDoubt) / (found.speed * found.speed));
    return { minutes: frames * MINUTES_PER_FRAME, plusMinus: doubtFrames * MINUTES_PER_FRAME };
  }

  const api = {
    WET,
    MOTION_NOISE,
    GROWTH_NOISE,
    ARRIVAL_NOISE,
    MINUTES_PER_FRAME,
    seededRandom,
    gaussian,
    seriesAt,
    arrival,
    amount,
    quantile,
    memberRuns,
    summarize,
    ensemble,
    propagatedArrival,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.UpwindOutlook = api;
})(this);