(function (root) {
  const LOWEST_DBZ = -10;
  const PALETTE = (
    "63615914 66635a19 69665c1e 6c685d24 6f6b5f29 726e612e 75706234 78736439 7c75653e 7f786744 " +
    "827b6949 857d6a4e 88806c54 8b826d59 8e856f5e 92887164 9e93756e aa9e7978 b6a97e82 c2b4828c " +
    "cec08796 d2c48ba0 d6c88faa dacc93b4 ded097be 88ddeeff 6cd1ebff 51c5e8ff 36bae5ff 1baee2ff " +
    "00a3e0ff 009ad5ff 0091caff 0088bfff 007fb4ff 0077aaff 0070a3ff 00699cff 006295ff 005b8eff " +
    "005588ff 005180ff 004e78ff 004a70ff 004768ff ffee00ff ffe000ff ffd200ff ffc500ff ffb700ff " +
    "ffaa00ff ff9f00ff ff9500ff ff8b00ff ff8100ff ff4400ff f23600ff e62800ff d91b00ff cd0d00ff " +
    "c10000ff a80000ff 8f0000ff 760000ff 5d0000ff ffaaffff ff9fffff ff95ffff ff8bffff ff81ffff " +
    "ff77ffff ff6cffff ff62ffff ff58ffff ff4effff ffffffff"
  ).split(" ");
  const SATURATED = { dbz: 75, rgba: "00ff00ff" };
  const NO_ECHO_DBZ = -32;
  const RAIN_FLOOR_DBZ = 10;
  const MARSHALL_PALMER_A = 200;
  const MARSHALL_PALMER_B = 1.6;
  const EARTH_CIRCUMFERENCE_KM = 40075.016686;
  const TILE_SIZE = 256;
  const COLOUR_SCHEME = 2;

  function parseColour(hex) {
    return [0, 2, 4, 6].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }

  const swatches = PALETTE.map((hex, i) => ({ dbz: LOWEST_DBZ + i, rgba: parseColour(hex) }));
  swatches.push({ dbz: SATURATED.dbz, rgba: parseColour(SATURATED.rgba) });

  function premultiplied(rgba) {
    const alpha = rgba[3] / 255;
    return [rgba[0] * alpha, rgba[1] * alpha, rgba[2] * alpha, rgba[3]];
  }

  const premultipliedSwatches = swatches.map((s) => ({ dbz: s.dbz, rgba: premultiplied(s.rgba) }));

  function nearestDbz(r, g, b, a) {
    const seen = premultiplied([r, g, b, a]);
    let best = NO_ECHO_DBZ;
    let bestDistance = Infinity;
    for (const swatch of premultipliedSwatches) {
      let distance = 0;
      for (let k = 0; k < 4; k++) distance += (seen[k] - swatch.rgba[k]) ** 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = swatch.dbz;
      }
    }
    return best;
  }

  function decodePixels(rgba) {
    const count = rgba.length / 4;
    const dbz = new Float32Array(count);
    const cache = new Map();
    for (let i = 0; i < count; i++) {
      const a = rgba[4 * i + 3];
      if (a === 0) {
        dbz[i] = NO_ECHO_DBZ;
        continue;
      }
      const key = ((rgba[4 * i] << 24) | (rgba[4 * i + 1] << 16) | (rgba[4 * i + 2] << 8) | a) >>> 0;
      let value = cache.get(key);
      if (value === undefined) {
        value = nearestDbz(rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2], a);
        cache.set(key, value);
      }
      dbz[i] = value;
    }
    return dbz;
  }

  function rainRate(dbz) {
    if (!(dbz >= RAIN_FLOOR_DBZ)) return 0;
    return Math.pow(Math.pow(10, dbz / 10) / MARSHALL_PALMER_A, 1 / MARSHALL_PALMER_B);
  }

  function rainField(dbzValues) {
    const rates = new Float32Array(dbzValues.length);
    for (let i = 0; i < dbzValues.length; i++) rates[i] = rainRate(dbzValues[i]);
    return rates;
  }

  function tilePosition(lat, lon, zoom) {
    const scale = 2 ** zoom;
    const phi = (lat * Math.PI) / 180;
    return {
      x: ((lon + 180) / 360) * scale,
      y: ((1 - Math.asinh(Math.tan(phi)) / Math.PI) / 2) * scale,
    };
  }

  function latLonOf(tileX, tileY, zoom) {
    const scale = 2 ** zoom;
    const lon = (tileX / scale) * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * tileY) / scale))) * 180) / Math.PI;
    return { lat, lon };
  }

  function pixelKm(lat, zoom) {
    return (EARTH_CIRCUMFERENCE_KM * Math.cos((lat * Math.PI) / 180)) / (TILE_SIZE * 2 ** zoom);
  }

  function radarTileUrl(host, framePath, zoom, x, y) {
    return `${host}${framePath}/${TILE_SIZE}/${zoom}/${x}/${y}/${COLOUR_SCHEME}/0_0.png`;
  }

  const api = {
    TILE_SIZE,
    NO_ECHO_DBZ,
    swatches,
    decodePixels,
    rainRate,
    rainField,
    tilePosition,
    latLonOf,
    pixelKm,
    radarTileUrl,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.UpwindRadar = api;
})(this);