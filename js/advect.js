(function (root) {
  const motion = typeof require === "function" ? require("./motion.js") : root.UpwindMotion;
  const COURANT = 0.5;

  function faceVelocities(u, v, width, height) {
    const across = new Float64Array((width + 1) * height);
    const down = new Float64Array(width * (height + 1));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x <= width; x++) {
        const left = u[y * width + Math.max(0, x - 1)];
        const right = u[y * width + Math.min(width - 1, x)];
        across[y * (width + 1) + x] = 0.5 * (left + right);
      }
    }
    for (let y = 0; y <= height; y++) {
      for (let x = 0; x < width; x++) {
        const above = v[Math.max(0, y - 1) * width + x];
        const below = v[Math.min(height - 1, y) * width + x];
        down[y * width + x] = 0.5 * (above + below);
      }
    }
    return { across, down };
  }

  function substepsFor(faces) {
    let fastest = 1e-9;
    for (const speed of faces.across) fastest = Math.max(fastest, Math.abs(speed));
    for (const speed of faces.down) fastest = Math.max(fastest, Math.abs(speed));
    return Math.max(1, Math.ceil(fastest / COURANT));
  }

  function donorCellStep(q, width, height, faces, fraction, next = new Float64Array(q.length)) {
    next.set(q);
    let outflow = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x <= width; x++) {
        const speed = faces.across[y * (width + 1) + x] * fraction;
        const donor = speed > 0 ? x - 1 : x;
        if (donor < 0 || donor >= width) continue;
        const flux = speed * q[y * width + donor];
        if (x > 0) next[y * width + x - 1] -= flux;
        else outflow -= flux;
        if (x < width) next[y * width + x] += flux;
        else outflow += flux;
      }
    }
    for (let y = 0; y <= height; y++) {
      for (let x = 0; x < width; x++) {
        const speed = faces.down[y * width + x] * fraction;
        const donor = speed > 0 ? y - 1 : y;
        if (donor < 0 || donor >= height) continue;
        const flux = speed * q[donor * width + x];
        if (y > 0) next[(y - 1) * width + x] -= flux;
        else outflow -= flux;
        if (y < height) next[y * width + x] += flux;
        else outflow += flux;
      }
    }
    return { next, outflow };
  }

  function vanLeer(ratio) {
    const size = Math.abs(ratio);
    return (ratio + size) / (1 + size);
  }

  function sweep(source, target, cells, faces, fraction) {
    const { start, stride, length } = cells;
    let outflow = 0;
    for (let k = 0; k < length; k++) target[start + k * stride] = source[start + k * stride];
    for (let f = 0; f <= length; f++) {
      const courant = faces.speeds[faces.start + f * faces.stride] * fraction;
      const up = courant > 0 ? f - 1 : f;
      if (courant === 0 || up < 0 || up >= length) continue;
      let flux = courant * source[start + up * stride];
      if (f > 0 && f < length) {
        const left = source[start + (f - 1) * stride];
        const right = source[start + f * stride];
        const jump = right - left;
        if (jump !== 0) {
          const behind = courant > 0 ? (f > 1 ? left - source[start + (f - 2) * stride] : left) : f + 1 < length ? source[start + (f + 1) * stride] - right : -right;
          flux += 0.5 * Math.abs(courant) * (1 - Math.abs(courant)) * vanLeer(behind / jump) * jump;
        }
      }
      if (f > 0) target[start + (f - 1) * stride] -= flux;
      else outflow -= flux;
      if (f < length) target[start + f * stride] += flux;
      else outflow += flux;
    }
    return outflow;
  }

  function limitedStep(q, width, height, faces, fraction, next, middle) {
    let outflow = 0;
    for (let y = 0; y < height; y++) {
      outflow += sweep(q, middle, { start: y * width, stride: 1, length: width }, { speeds: faces.across, start: y * (width + 1), stride: 1 }, fraction);
    }
    for (let x = 0; x < width; x++) {
      outflow += sweep(middle, next, { start: x, stride: width, length: height }, { speeds: faces.down, start: x, stride: width }, fraction);
    }
    return { next, outflow };
  }

  function finiteVolume(start, u, v, width, height, frames, perFrame, scheme = "upwind") {
    const faces = faceVelocities(u, v, width, height);
    const steps = Math.ceil(substepsFor(faces) / perFrame) * perFrame;
    const fraction = 1 / steps;
    const stepsPerOutput = steps / perFrame;
    let q = Float64Array.from(start);
    let spare = new Float64Array(start.length);
    const middle = new Float64Array(start.length);
    let outflow = 0;
    const snapshots = [];
    const outflows = [];
    for (let output = 0; output < frames * perFrame; output++) {
      for (let k = 0; k < stepsPerOutput; k++) {
        const result = scheme === "upwind" ? donorCellStep(q, width, height, faces, fraction, spare) : limitedStep(q, width, height, faces, fraction, spare, middle);
        spare = q;
        q = result.next;
        outflow += result.outflow;
      }
      snapshots.push(Float64Array.from(q));
      outflows.push(outflow);
    }
    return { snapshots, outflows, substepsPerFrame: steps };
  }

  function semiLagrangian(start, u, v, width, height, frames) {
    const snapshots = [];
    let q = Float64Array.from(start);
    for (let frame = 0; frame < frames; frame++) {
      q = motion.warp(q, width, height, u, v);
      snapshots.push(q);
    }
    return { snapshots };
  }

  function persistence(start, frames) {
    return { snapshots: Array.from({ length: frames }, () => Float64Array.from(start)) };
  }

  function total(values) {
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[i];
    return sum;
  }

  const api = { COURANT, faceVelocities, donorCellStep, finiteVolume, semiLagrangian, persistence, total };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.UpwindAdvect = api;
})(this);