(function () {
  const radar = window.UpwindRadar;
  const motion = window.UpwindMotion;
  const advect = window.UpwindAdvect;
  const outlook = window.UpwindOutlook;

  const MAPS_URL = "https://api.rainviewer.com/public/weather-maps.json";
  const ZOOM = 7;
  const DOMAIN = 512;
  const SCALE = 2;
  const TILE = radar.TILE_SIZE;
  const PAIRS = 2;
  const PARALLEL_IMAGES = 12;
  const IMAGE_TRIES = 3;
  const RETRY_MS = 600;
  const FASTEST_KMH = 150;
  const LEAD_FRAMES = 6;
  const PER_FRAME = 2;
  const SEARCH_ZOOM = 2;
  const SEARCH_BLOCK = 8;
  const SEARCH_CHOICES = 8;
  const RAMP = [
    [0.15, [211, 228, 240]],
    [0.5, [166, 200, 227]],
    [2, [110, 164, 211]],
    [5, [59, 123, 189]],
    [10, [30, 85, 156]],
    [30, [12, 47, 102]],
  ];
  const RAIN_ALPHA = 220;
  const HATCH_ALPHA = 70;
  const HATCH_EVERY = 7;
  const KNOWN_SHARE = 0.5;
  const DRY_CHANCE = 0.1;
  const LIKELY_CHANCE = 0.5;
  const NOTABLE_MM = 0.2;
  const ROUND_MINUTES = 5;
  const PLAY_MS = 380;
  const MARKER = "#d99a00";
  const INK = "#16252d";
  const BASEMAP_FILTER = "grayscale(1) contrast(0.85) brightness(1.08)";

  const $ = (id) => document.getElementById(id);
  const imageCache = new Map();
  const waiting = [];
  let active = 0;
  let busy = false;
  let runs = 0;
  let view = null;
  let timer = null;

  const basemapUrl = (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  const coverageUrl = (host, z, x, y) => `${host}/v2/coverage/0/${TILE}/${z}/${x}/${y}/0/0_0.png`;
  const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

  function cachedImage(url) {
    if (!imageCache.has(url)) {
      const loading = loadWithRetry(url);
      imageCache.set(url, loading);
      loading.then((image) => image || imageCache.delete(url));
    }
    return imageCache.get(url);
  }

  function loadOnce(url) {
    return new Promise((resolve) => {
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = url;
    });
  }

  async function loadWithRetry(url) {
    for (let attempt = 0; attempt < IMAGE_TRIES; attempt++) {
      await slot();
      const image = await loadOnce(url);
      release();
      if (image) return image;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS * (attempt + 1)));
    }
    return null;
  }

  function slot() {
    if (active < PARALLEL_IMAGES) {
      active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiting.push(resolve));
  }

  function release() {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }

  async function getJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  function domainAround(point) {
    const spot = radar.tilePosition(point.lat, point.lon, ZOOM);
    const left = Math.round(spot.x * TILE) - DOMAIN / 2;
    const top = Math.round(spot.y * TILE) - DOMAIN / 2;
    return { left, top, centre: { x: spot.x * TILE - left, y: spot.y * TILE - top } };
  }

  async function assemble(domain, urlOf, scale, zoom) {
    const size = DOMAIN * scale;
    const left = domain.left * scale;
    const top = domain.top * scale;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const count = 2 ** zoom;
    const jobs = [];
    for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + size - 1) / TILE); ty++) {
      for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + size - 1) / TILE); tx++) {
        if (ty < 0 || ty >= count) continue;
        const wrapped = ((tx % count) + count) % count;
        jobs.push(cachedImage(urlOf(wrapped, ty)).then((image) => ({ image, x: tx * TILE - left, y: ty * TILE - top })));
      }
    }
    const placed = await Promise.all(jobs);
    let missing = 0;
    for (const { image, x, y } of placed) {
      if (image) context.drawImage(image, x, y);
      else missing++;
    }
    return { canvas, context, missing };
  }

  function pixelsOf(sheet) {
    return sheet.context.getImageData(0, 0, sheet.canvas.width, sheet.canvas.height).data;
  }

  function rampColour(rate) {
    let colour = null;
    for (const [floor, rgb] of RAMP) if (rate >= floor) colour = rgb;
    return colour;
  }

  function rainLayer(rates, reached) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = DOMAIN;
    const context = canvas.getContext("2d");
    const image = context.createImageData(DOMAIN, DOMAIN);
    for (let i = 0; i < rates.length; i++) {
      if (reached && reached[i] < KNOWN_SHARE) {
        if (((i % DOMAIN) + Math.floor(i / DOMAIN)) % HATCH_EVERY < 2) image.data.set([22, 37, 45, HATCH_ALPHA], 4 * i);
        continue;
      }
      const colour = rampColour(rates[i]);
      if (!colour) continue;
      image.data.set([colour[0], colour[1], colour[2], RAIN_ALPHA], 4 * i);
    }
    context.putImageData(image, 0, 0);
    return canvas;
  }

  function hatchLayer(blind) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = DOMAIN;
    const context = canvas.getContext("2d");
    const image = context.createImageData(DOMAIN, DOMAIN);
    for (let i = 0; i < blind.length; i++) {
      const x = i % DOMAIN;
      const y = Math.floor(i / DOMAIN);
      if (blind[i] && (x + y) % HATCH_EVERY < 2) image.data.set([22, 37, 45, HATCH_ALPHA], 4 * i);
    }
    context.putImageData(image, 0, 0);
    return canvas;
  }

  function greyBasemap(sheet) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = sheet.canvas.width;
    const context = canvas.getContext("2d");
    context.filter = BASEMAP_FILTER;
    context.drawImage(sheet.canvas, 0, 0);
    return canvas;
  }

  function clock(seconds) {
    return new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function roundMinutes(minutes) {
    return Math.max(ROUND_MINUTES, Math.round(minutes / ROUND_MINUTES) * ROUND_MINUTES);
  }

  function millimetres(value) {
    return value < 1 ? value.toFixed(1) : Math.round(value).toString();
  }

  function describe(result) {
    const { group, series, blindHere, anyRain, when } = result;
    const stamp = `Radar picture from ${clock(when)}.`;
    if (blindHere) return { answer: "No radar covers this spot.", detail: `The shaded area has no radar. ${stamp}` };
    if (!anyRain) return { answer: "Dry for the next hour.", detail: `No rain on the radar for about 300 km around. ${stamp}` };
    const amount = group.amount.middle;
    const amountText = amount >= NOTABLE_MM ? ` About ${millimetres(amount)} mm in the next hour.` : "";
    if (series[0] >= outlook.WET) {
      const step = outlook.MINUTES_PER_FRAME / PER_FRAME;
      const ease = group.chance.findIndex((c) => c < LIKELY_CHANCE);
      const back = ease < 0 ? -1 : group.chance.findIndex((c, k) => k > ease && c >= LIKELY_CHANCE);
      let answer = "Raining now, and likely all hour.";
      if (back > 0) answer = "Raining now, on and off this hour.";
      else if (ease > 0) answer = `Raining now, easing off in about ${roundMinutes(ease * step)} min.`;
      return { answer, detail: `${amountText.trim()} ${stamp}`.trim() };
    }
    const chance = Math.round(group.chanceWithinHour * 100);
    if (group.chanceWithinHour < DRY_CHANCE) return { answer: "Dry for the next hour.", detail: `Less than a 1 in 10 chance of rain. ${stamp}` };
    const middle = roundMinutes(group.arrival.middle);
    if (group.chanceWithinHour >= LIKELY_CHANCE) {
      const low = roundMinutes(group.arrival.low);
      const high = roundMinutes(group.arrival.high);
      const band = high > low ? ` Most likely between ${low} and ${high} min from now.` : "";
      return { answer: `Rain in about ${middle} min.`, detail: `${chance}% chance.${band}${amountText} ${stamp}` };
    }
    return { answer: `Rain is possible: ${chance}% chance.`, detail: `If it comes, around ${middle} min from now.${amountText} ${stamp}` };
  }

  function say(answer, detail) {
    $("answer").textContent = answer;
    $("detail").textContent = detail;
  }

  function setBusy(state) {
    busy = state;
    $("locate").disabled = state;
    $("findRain").disabled = state;
  }

  async function decodeFrames(maps, frames, domain) {
    const sheets = await Promise.all(frames.map((frame) => assemble(domain, (x, y) => radar.radarTileUrl(maps.host, frame.path, ZOOM, x, y), 1, ZOOM)));
    return sheets.map((sheet) => (sheet.missing ? null : radar.decodePixels(pixelsOf(sheet))));
  }

  async function blindMask(maps, domain) {
    const sheet = await assemble(domain, (x, y) => coverageUrl(maps.host, ZOOM, x, y), 1, ZOOM);
    const pixels = pixelsOf(sheet);
    const blind = new Uint8Array(DOMAIN * DOMAIN);
    for (let i = 0; i < blind.length; i++) blind[i] = pixels[4 * i + 3] > 0 ? 1 : 0;
    return blind;
  }

  async function work(point) {
    if (busy) return;
    setBusy(true);
    stopPlaying();
    const run = ++runs;
    history.replaceState(null, "", `#${point.lat.toFixed(3)},${point.lon.toFixed(3)}`);
    try {
      say("Fetching radar pictures", "The latest ones, around the spot you picked.");
      const maps = await getJson(MAPS_URL);
      const frames = maps.radar.past;
      const recent = frames.slice(-PAIRS - 1);
      const domain = domainAround(point);
      const radarLoads = Promise.all([decodeFrames(maps, recent, domain), blindMask(maps, domain)]);
      const basemap = assemble(domain, (x, y) => basemapUrl(ZOOM + 1, x, y), SCALE, ZOOM + 1);
      const [dbz, blind] = await radarLoads;
      if (dbz.includes(null)) throw new Error("radar tiles missing");
      say("Working out the wind", "Matching the latest radar pictures to see how the rain moves.");
      await pause();
      const last = dbz.length - 1;
      const maxShift = (FASTEST_KMH * outlook.MINUTES_PER_FRAME) / 60 / radar.pixelKm(point.lat, ZOOM);
      const flows = [];
      for (let k = 1; k <= last; k++) {
        flows.push(motion.opticalFlow(dbz[k - 1], dbz[k], DOMAIN, DOMAIN, maxShift));
        await pause();
      }
      const flow = motion.meanFlow(flows);
      say("Pushing the rain forward", "Moving it along the wind for the next hour.");
      await pause();
      const rates = dbz.map((d) => radar.rainField(d));
      const start = rates[last];
      const ahead = advect.finiteVolume(start, flow.u, flow.v, DOMAIN, DOMAIN, LEAD_FRAMES, PER_FRAME);
      const reached = advect.finiteVolume(new Float64Array(start.length).fill(1), flow.u, flow.v, DOMAIN, DOMAIN, LEAD_FRAMES, PER_FRAME, "upwind");
      await pause();
      const { x, y } = domain.centre;
      const group = outlook.ensemble(start, ahead.snapshots, flow, DOMAIN, DOMAIN, x, y, { perFrame: PER_FRAME });
      const series = outlook.seriesAt(start, ahead.snapshots, DOMAIN, DOMAIN, x, y);
      const anyRain = start.some((r) => r >= outlook.WET);
      const blindHere = blind[Math.round(y) * DOMAIN + Math.round(x)] === 1;
      const when = recent[last].time;
      const told = describe({ group, series, blindHere, anyRain, when });
      say(told.answer, told.detail);
      const stepSeconds = (outlook.MINUTES_PER_FRAME / PER_FRAME) * 60;
      const timeline = [
        ...recent.map((f, k) => ({ time: f.time, layer: rainLayer(rates[k]), ahead: false })),
        ...ahead.snapshots.map((field, k) => ({ time: when + (k + 1) * stepSeconds, layer: rainLayer(field, reached.snapshots[k]), ahead: true })),
      ];
      view = { domain, timeline, now: last, hatch: hatchLayer(blind), basemap: greyBasemap(await basemap), when };
      showStrip(blindHere || !anyRain ? null : group, when, stepSeconds);
      showTimeline();
      setBusy(false);
      await fillHistory(run, maps, frames.slice(0, -PAIRS - 1), domain);
    } catch (error) {
      say("Could not reach the radar service.", "Check the connection and try again in a minute.");
    } finally {
      setBusy(false);
    }
  }

  async function fillHistory(run, maps, older, domain) {
    const dbz = await decodeFrames(maps, older, domain);
    if (run !== runs || !view) return;
    const layers = [];
    older.forEach((frame, k) => {
      if (dbz[k]) layers.push({ time: frame.time, layer: rainLayer(radar.rainField(dbz[k])), ahead: false });
    });
    const slider = $("when");
    const shown = Number(slider.value);
    view.timeline = [...layers, ...view.timeline];
    view.now += layers.length;
    slider.max = String(view.timeline.length - 1);
    slider.value = String(shown + layers.length);
  }

  function showStrip(group, when, stepSeconds) {
    const strip = $("strip");
    const cells = $("cells");
    cells.textContent = "";
    if (!group) {
      strip.hidden = true;
      return;
    }
    group.chance.slice(1).forEach((chance, k) => {
      const cell = document.createElement("div");
      cell.className = "cell";
      const bar = document.createElement("span");
      bar.style.height = `${Math.round(chance * 100)}%`;
      cell.appendChild(bar);
      cell.title = `${clock(when + (k + 1) * stepSeconds)}  ${Math.round(chance * 100)}%`;
      cells.appendChild(cell);
    });
    strip.hidden = false;
  }

  function showTimeline() {
    $("empty").hidden = true;
    $("time").hidden = false;
    $("key").hidden = false;
    $("unknownNote").hidden = false;
    $("stamp").hidden = false;
    const slider = $("when");
    slider.max = String(view.timeline.length - 1);
    slider.value = String(view.now);
    draw(view.now);
  }

  function draw(index) {
    const canvas = $("map");
    canvas.width = canvas.height = DOMAIN * SCALE;
    const context = canvas.getContext("2d");
    context.drawImage(view.basemap, 0, 0);
    context.imageSmoothingEnabled = true;
    context.drawImage(view.hatch, 0, 0, DOMAIN * SCALE, DOMAIN * SCALE);
    const moment = view.timeline[index];
    context.drawImage(moment.layer, 0, 0, DOMAIN * SCALE, DOMAIN * SCALE);
    const { x, y } = view.domain.centre;
    context.lineWidth = 4;
    context.strokeStyle = INK;
    context.beginPath();
    context.arc(x * SCALE, y * SCALE, 11, 0, 2 * Math.PI);
    context.stroke();
    context.lineWidth = 3;
    context.strokeStyle = MARKER;
    context.stroke();
    const minutes = Math.round((moment.time - view.when) / 60);
    const label = minutes === 0 ? `Now, ${clock(moment.time)}` : `${minutes > 0 ? "+" : ""}${minutes} min, ${clock(moment.time)}`;
    $("stamp").textContent = moment.ahead ? `Forecast ${label}` : label;
    $("stamp").classList.toggle("ahead", moment.ahead);
    $("whenLabel").textContent = `${minutes > 0 ? "+" : ""}${minutes} min`;
    canvas.setAttribute("aria-label", `Rain map around the chosen spot, ${$("stamp").textContent}`);
  }

  function stopPlaying() {
    if (timer) clearInterval(timer);
    timer = null;
    $("play").textContent = "Play";
  }

  function togglePlay() {
    if (!view) return;
    if (timer) {
      stopPlaying();
      return;
    }
    $("play").textContent = "Stop";
    timer = setInterval(() => {
      const slider = $("when");
      const next = (Number(slider.value) + 1) % view.timeline.length;
      slider.value = String(next);
      draw(next);
    }, PLAY_MS);
  }

  function locate() {
    if (!navigator.geolocation) {
      say("This browser cannot share a location.", "Tap the map, or try the other button.");
      return;
    }
    say("Asking for your location", "Your browser will ask first. The position stays on this page.");
    navigator.geolocation.getCurrentPosition(
      (position) => work({ lat: position.coords.latitude, lon: position.coords.longitude }),
      () => say("Could not get your location.", "Tap the map, or try the other button."),
      { timeout: 15000, maximumAge: 600000 }
    );
  }

  async function findRain() {
    if (busy) return;
    setBusy(true);
    try {
      say("Looking for rain", "Scanning the latest radar picture of the whole world.");
      const maps = await getJson(MAPS_URL);
      const frame = maps.radar.past[maps.radar.past.length - 1];
      const count = 2 ** SEARCH_ZOOM;
      const size = count * TILE;
      const sheet = await assembleWorld(maps, frame, count);
      const dbz = radar.decodePixels(pixelsOf(sheet));
      const blocks = [];
      for (let by = 0; by < size / SEARCH_BLOCK; by++) {
        for (let bx = 0; bx < size / SEARCH_BLOCK; bx++) {
          let wet = 0;
          for (let y = 0; y < SEARCH_BLOCK; y++) {
            for (let x = 0; x < SEARCH_BLOCK; x++) if (radar.rainRate(dbz[(by * SEARCH_BLOCK + y) * size + bx * SEARCH_BLOCK + x]) >= outlook.WET) wet++;
          }
          if (wet) blocks.push({ bx, by, wet });
        }
      }
      if (!blocks.length) throw new Error("no rain anywhere");
      blocks.sort((a, b) => b.wet - a.wet);
      const pick = blocks[Math.floor(Math.random() * Math.min(SEARCH_CHOICES, blocks.length))];
      const spot = radar.latLonOf(((pick.bx + 0.5) * SEARCH_BLOCK) / TILE, ((pick.by + 0.5) * SEARCH_BLOCK) / TILE, SEARCH_ZOOM);
      setBusy(false);
      await work(spot);
    } catch (error) {
      say("Could not reach the radar service.", "Check the connection and try again in a minute.");
    } finally {
      setBusy(false);
    }
  }

  async function assembleWorld(maps, frame, count) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = count * TILE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const jobs = [];
    for (let ty = 0; ty < count; ty++) {
      for (let tx = 0; tx < count; tx++) {
        jobs.push(cachedImage(radar.radarTileUrl(maps.host, frame.path, SEARCH_ZOOM, tx, ty)).then((image) => image && context.drawImage(image, tx * TILE, ty * TILE)));
      }
    }
    await Promise.all(jobs);
    return { canvas, context };
  }

  function mapClick(event) {
    if (!view || busy) return;
    const box = $("map").getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * DOMAIN;
    const py = ((event.clientY - box.top) / box.height) * DOMAIN;
    const spot = radar.latLonOf((view.domain.left + px) / TILE, (view.domain.top + py) / TILE, ZOOM);
    work({ lat: spot.lat, lon: ((spot.lon + 540) % 360) - 180 });
  }

  function fromHash() {
    const match = location.hash.match(/^#(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/);
    if (!match) return null;
    const lat = Number(match[1]);
    const lon = Number(match[2]);
    return Math.abs(lat) <= 85 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  }

  $("locate").addEventListener("click", locate);
  $("findRain").addEventListener("click", findRain);
  $("play").addEventListener("click", togglePlay);
  $("when").addEventListener("input", (event) => {
    stopPlaying();
    draw(Number(event.target.value));
  });
  $("map").addEventListener("click", mapClick);
  const start = fromHash();
  if (start) work(start);
})();