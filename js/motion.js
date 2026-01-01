(function (root) {
  const LEVELS = 4;
  const FINEST_LEVEL = 1;
  const ITERATIONS = 3;
  const WINDOW = 6;
  const RIDGE = 1e-2;
  const SMOOTH = 12;
  const BRIGHTNESS_MAX = 60;
  const KERNEL_REACH = 3;

  function gaussianKernel(sigma) {
    const radius = Math.max(1, Math.ceil(KERNEL_REACH * sigma));
    const weights = new Float64Array(2 * radius + 1);
    let total = 0;
    for (let k = -radius; k <= radius; k++) {
      weights[k + radius] = Math.exp((-k * k) / (2 * sigma * sigma));
      total += weights[k + radius];
    }
    for (let k = 0; k < weights.length; k++) weights[k] /= total;
    return { radius, weights };
  }

  function blurLine(source, target, start, stride, length, kernel) {
    const { radius, weights } = kernel;
    for (let i = 0; i < length; i++) {
      let sum = 0;
      if (i >= radius && i < length - radius) {
        let index = start + (i - radius) * stride;
        for (let k = 0; k < weights.length; k++, index += stride) sum += weights[k] * source[index];
      } else {
        for (let k = -radius; k <= radius; k++) {
          const j = Math.min(length - 1, Math.max(0, i + k));
          sum += weights[k + radius] * source[start + j * stride];
        }
      }
      target[start + i * stride] = sum;
    }
  }

  function blur(values, width, height, sigma) {
    const kernel = gaussianKernel(sigma);
    const across = new Float64Array(values.length);
    const out = new Float64Array(values.length);
    for (let y = 0; y < height; y++) blurLine(values, across, y * width, 1, width, kernel);
    for (let x = 0; x < width; x++) blurLine(across, out, x, width, height, kernel);
    return out;
  }

  function gradients(values, width, height) {
    const gx = new Float64Array(values.length);
    const gy = new Float64Array(values.length);
    for (let y = 0; y < height; y++) {
      const up = Math.max(0, y - 1) * width;
      const row = y * width;
      const down = Math.min(height - 1, y + 1) * width;
      for (let x = 0; x < width; x++) {
        const left = Math.max(0, x - 1);
        const right = Math.min(width - 1, x + 1);
        gx[row + x] = (values[up + right] + 2 * values[row + right] + values[down + right] - values[up + left] - 2 * values[row + left] - values[down + left]) / 8;
        gy[row + x] = (values[down + left] + 2 * values[down + x] + values[down + right] - values[up + left] - 2 * values[up + x] - values[up + right]) / 8;
      }
    }
    return { gx, gy };
  }

  function sample(values, width, height, x, y) {
    const cx = Math.min(width - 1, Math.max(0, x));
    const cy = Math.min(height - 1, Math.max(0, y));
    const x0 = Math.min(width - 2, Math.floor(cx));
    const y0 = Math.min(height - 2, Math.floor(cy));
    const fx = cx - x0;
    const fy = cy - y0;
    const i = y0 * width + x0;
    return (
      values[i] * (1 - fx) * (1 - fy) +
      values[i + 1] * fx * (1 - fy) +
      values[i + width] * (1 - fx) * fy +
      values[i + width + 1] * fx * fy
    );
  }

  function warp(values, width, height, u, v) {
    const out = new Float64Array(values.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        out[i] = sample(values, width, height, x - u[i], y - v[i]);
      }
    }
    return out;
  }

  function halve(values, width, height) {
    const w = Math.ceil(width / 2);
    const h = Math.ceil(height / 2);
    const out = new Float64Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let count = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const sx = 2 * x + dx;
            const sy = 2 * y + dy;
            if (sx < width && sy < height) {
              sum += values[sy * width + sx];
              count++;
            }
          }
        }
        out[y * w + x] = sum / count;
      }
    }
    return { values: out, width: w, height: h };
  }

  function enlarge(values, width, height, targetWidth, targetHeight, factor) {
    const out = new Float64Array(targetWidth * targetHeight);
    for (let y = 0; y < targetHeight; y++) {
      for (let x = 0; x < targetWidth; x++) {
        out[y * targetWidth + x] = factor * sample(values, width, height, (x + 0.5) / 2 - 0.5, (y + 0.5) / 2 - 0.5);
      }
    }
    return out;
  }

  function brightness(dbz) {
    const out = new Float64Array(dbz.length);
    for (let i = 0; i < dbz.length; i++) out[i] = Math.min(BRIGHTNESS_MAX, Math.max(0, dbz[i] || 0));
    return out;
  }

  function normalEquations(before, after, width, height, u, v, withResidual) {
    const moved = warp(before, width, height, u, v);
    const { gx, gy } = gradients(after, width, height);
    const n = after.length;
    const xx = new Float64Array(n);
    const xy = new Float64Array(n);
    const yy = new Float64Array(n);
    const xt = new Float64Array(n);
    const yt = new Float64Array(n);
    const tt = withResidual ? new Float64Array(n) : null;
    for (let i = 0; i < n; i++) {
      const gt = after[i] - moved[i];
      xx[i] = gx[i] * gx[i];
      xy[i] = gx[i] * gy[i];
      yy[i] = gy[i] * gy[i];
      xt[i] = gx[i] * gt;
      yt[i] = gy[i] * gt;
      if (tt) tt[i] = gt * gt;
    }
    return {
      a: blur(xx, width, height, WINDOW),
      b: blur(xy, width, height, WINDOW),
      c: blur(yy, width, height, WINDOW),
      p: blur(xt, width, height, WINDOW),
      q: blur(yt, width, height, WINDOW),
      residual: tt ? blur(tt, width, height, WINDOW) : null,
    };
  }

  function flowStep(before, after, width, height, u, v) {
    const { a, b, c, p, q } = normalEquations(before, after, width, height, u, v, false);
    const nextU = new Float64Array(u.length);
    const nextV = new Float64Array(v.length);
    for (let i = 0; i < u.length; i++) {
      const aa = a[i] + RIDGE;
      const cc = c[i] + RIDGE;
      const det = aa * cc - b[i] * b[i];
      nextU[i] = u[i] - (cc * p[i] - b[i] * q[i]) / det;
      nextV[i] = v[i] - (aa * q[i] - b[i] * p[i]) / det;
    }
    return { u: nextU, v: nextV };
  }

  function covariance(before, after, width, height, u, v) {
    const { a, b, c, residual } = normalEquations(before, after, width, height, u, v, true);
    const samples = 4 * Math.PI * WINDOW * WINDOW;
    const uu = new Float64Array(u.length);
    const uv = new Float64Array(u.length);
    const vv = new Float64Array(u.length);
    for (let i = 0; i < u.length; i++) {
      const aa = a[i] + RIDGE;
      const cc = c[i] + RIDGE;
      const det = aa * cc - b[i] * b[i];
      const scale = residual[i] / samples / det;
      uu[i] = cc * scale;
      uv[i] = -b[i] * scale;
      vv[i] = aa * scale;
    }
    return { uu, uv, vv };
  }

  function capSpeed(u, v, limit) {
    for (let i = 0; i < u.length; i++) {
      const speed = Math.hypot(u[i], v[i]);
      if (speed > limit) {
        u[i] *= limit / speed;
        v[i] *= limit / speed;
      }
    }
  }

  function opticalFlow(beforeDbz, afterDbz, width, height, maxShift = Infinity) {
    const pyramid = [{ before: brightness(beforeDbz), after: brightness(afterDbz), width, height }];
    for (let level = 1; level < LEVELS; level++) {
      const top = pyramid[pyramid.length - 1];
      const before = halve(top.before, top.width, top.height);
      const after = halve(top.after, top.width, top.height);
      pyramid.push({ before: before.values, after: after.values, width: before.width, height: before.height });
    }
    const coarsest = pyramid[pyramid.length - 1];
    let u = new Float64Array(coarsest.width * coarsest.height);
    let v = new Float64Array(coarsest.width * coarsest.height);
    let current = coarsest;
    for (let level = pyramid.length - 1; level >= FINEST_LEVEL; level--) {
      const layer = pyramid[level];
      if (layer !== current) {
        u = enlarge(u, current.width, current.height, layer.width, layer.height, 2);
        v = enlarge(v, current.width, current.height, layer.width, layer.height, 2);
        current = layer;
      }
      for (let k = 0; k < ITERATIONS; k++) ({ u, v } = flowStep(layer.before, layer.after, layer.width, layer.height, u, v));
    }
    const spread = covariance(current.before, current.after, current.width, current.height, u, v);
    const coarseSmooth = SMOOTH / 2 ** FINEST_LEVEL;
    let field = {
      u: blur(u, current.width, current.height, coarseSmooth),
      v: blur(v, current.width, current.height, coarseSmooth),
      uu: spread.uu,
      uv: spread.uv,
      vv: spread.vv,
    };
    for (let level = FINEST_LEVEL - 1; level >= 0; level--) {
      const layer = pyramid[level];
      const grow = (values, factor) => enlarge(values, current.width, current.height, layer.width, layer.height, factor);
      field = { u: grow(field.u, 2), v: grow(field.v, 2), uu: grow(field.uu, 4), uv: grow(field.uv, 4), vv: grow(field.vv, 4) };
      current = layer;
    }
    capSpeed(field.u, field.v, maxShift);
    return { u: field.u, v: field.v, spread: { uu: field.uu, uv: field.uv, vv: field.vv } };
  }

  function meanFlow(flows) {
    const n = flows[0].u.length;
    const u = new Float64Array(n);
    const v = new Float64Array(n);
    for (const flow of flows) {
      for (let i = 0; i < n; i++) {
        u[i] += flow.u[i] / flows.length;
        v[i] += flow.v[i] / flows.length;
      }
    }
    return { u, v, spread: flows[flows.length - 1].spread };
  }

  const api = { blur, sample, warp, gradients, opticalFlow, meanFlow };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.UpwindMotion = api;
})(this);