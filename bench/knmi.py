import gzip
import io
import json
import os
import random
import sys
import tarfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

import h5py
import numpy as np

API = "https://api.dataplatform.knmi.nl/open-data/v1/datasets"
DAILY = "radar_tar_refl_composites/versions/1.0"
FORECAST = "radar_forecast/versions/1.0"
CACHE = Path(__file__).parent / "cache"
SEED = 1005
PAST_MINUTES = (-30, -20, -10, 0)
LEAD_MINUTES = (10, 20, 30, 40, 50, 60)
RAIN_PV = 110
OUTSIDE_PV = 255
MIN_RAIN_SHARE = 0.02
EVENTS_PER_DAY = 2
MIN_GAP_HOURS = 4
RETRY_SECONDS = 4
LONGEST_WAIT = 30
TRIES = 400
MAX_DAYS = 200
PLAN = [
    ("train", "summer", (2023,), (6, 7, 8), 10),
    ("train", "winter", (2023,), (1, 2, 11, 12), 10),
    ("test", "summer", (2024, 2025), (6, 7, 8), 30),
    ("test", "winter", (2024, 2025), (1, 2, 11, 12), 30),
]


def api_get(url, key):
    for attempt in range(TRIES):
        request = urllib.request.Request(url, headers={"Authorization": key, "User-Agent": "upwind-bench"})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            if error.code not in (403, 429, 500, 502, 503):
                raise
        except (urllib.error.URLError, TimeoutError):
            pass
        time.sleep(min(LONGEST_WAIT, RETRY_SECONDS * (1 + attempt // 10)))
    raise RuntimeError(f"gave up on {url}")


def download(dataset, filename, key):
    body = api_get(f"{API}/{dataset}/files/{filename}/url", key)
    if body is None:
        return None
    link = json.loads(body)["temporaryDownloadUrl"]
    with urllib.request.urlopen(link, timeout=300) as response:
        return response.read()


def stamp(moment):
    return moment.strftime("%Y%m%d%H%M")


def daily_name(day):
    following = day + timedelta(days=1)
    return f"RAD25_OPER_R___TARPCP__L2__{day:%Y%m%d}T000000_{following:%Y%m%d}T000000_0001.tar"


def forecast_name(moment):
    return f"RAD_NL25_PCP_FM_{stamp(moment)}.h5"


def images(raw):
    with h5py.File(io.BytesIO(raw), "r") as f:
        names = sorted((k for k in f if k.startswith("image")), key=lambda k: int(k[5:]))
        return [f[f"{name}/image_data"][()] for name in names]


def day_frames(raw):
    frames = {}
    with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
        for member in archive.getmembers():
            name = Path(member.name).name
            if not (member.isfile() and name.startswith("RAD_NL25_PCP_NA_") and name.endswith(".h5")):
                continue
            moment = datetime.strptime(name[16:28], "%Y%m%d%H%M")
            frames[moment] = images(archive.extractfile(member).read())[0]
    return frames


def rain_share(frame):
    valid = frame != OUTSIDE_PV
    return float(np.mean(frame[valid] >= RAIN_PV)) if valid.any() else 0.0


def origins(frames, rng):
    usable = []
    for moment in sorted(frames):
        if moment.minute % 10:
            continue
        needed = [moment + timedelta(minutes=m) for m in PAST_MINUTES + LEAD_MINUTES]
        if all(n in frames for n in needed) and rain_share(frames[moment]) >= MIN_RAIN_SHARE:
            usable.append(moment)
    rng.shuffle(usable)
    picked = []
    for moment in usable:
        if all(abs((moment - p).total_seconds()) >= MIN_GAP_HOURS * 3600 for p in picked):
            picked.append(moment)
        if len(picked) == EVENTS_PER_DAY:
            break
    return sorted(picked)


def save(event_id, observed, forecast):
    for name, cube in (("observed", observed), ("knmi", forecast)):
        with gzip.open(CACHE / f"{event_id}.{name}.u8.gz", "wb", compresslevel=6) as f:
            f.write(np.ascontiguousarray(cube, dtype=np.uint8).tobytes())


def random_days(years, months, rng):
    while True:
        yield datetime(rng.choice(years), rng.choice(months), rng.randint(1, 28))


def collect(key):
    CACHE.mkdir(exist_ok=True)
    log_path = CACHE / "events.json"
    log = json.loads(log_path.read_text()) if log_path.exists() else {"events": [], "days": []}
    for split, season, years, months, wanted in PLAN:
        rng = random.Random(f"{SEED}-{split}-{season}")
        days = random_days(years, months, rng)
        have = sum(1 for e in log["events"] if e["split"] == split and e["season"] == season)
        for _ in range(MAX_DAYS):
            if have >= wanted:
                break
            day = next(days)
            picker = random.Random(f"{SEED}-{day:%Y%m%d}")
            label = f"{day:%Y%m%d}"
            if label in log["days"]:
                continue
            raw = download(DAILY, daily_name(day), key)
            frames = day_frames(raw) if raw is not None else {}
            chosen = origins(frames, picker)
            print(f"day {label}   frames {len(frames):3d}   rainy origins {len(chosen)}", flush=True)
            known = {e["id"] for e in log["events"]}
            for origin in chosen[: wanted - have]:
                event_id = f"{split}-{season}-{stamp(origin)}"
                if event_id in known:
                    continue
                forecast_raw = download(FORECAST, forecast_name(origin), key)
                if forecast_raw is None:
                    continue
                forecast = images(forecast_raw)
                observed = np.stack([frames[origin + timedelta(minutes=m)] for m in PAST_MINUTES + LEAD_MINUTES])
                predicted = np.stack([forecast[m // 5] for m in LEAD_MINUTES])
                save(event_id, observed, predicted)
                log["events"].append({"id": event_id, "time": stamp(origin), "split": split, "season": season, "rain_share": round(rain_share(frames[origin]), 4)})
                have += 1
                log_path.write_text(json.dumps(log, indent=1))
                print(f"  {event_id:32s} {have}/{wanted}", flush=True)
            log["days"].append(label)
            log_path.write_text(json.dumps(log, indent=1))
    print(f"events {len(log['events'])}   days {len(log['days'])}")


if __name__ == "__main__":
    key = os.environ.get("KNMI_KEY")
    if not key:
        sys.exit("set KNMI_KEY to a KNMI Open Data API key")
    collect(key)