"""prayer-svc — scrapes today's prayer times from Fuvahmulah City Council.

Source (server-rendered HTML):
  https://fuvahmulah.gov.mv/en/service/mosque-religious-services/prayer-times

Exposes:
  GET /health
  GET /api/prayer/today[?refresh=1]
"""

import json
import os
import re
import tempfile
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
from bs4 import BeautifulSoup
from fastapi import FastAPI, HTTPException, Query

SOURCE_URL = "https://fuvahmulah.gov.mv/en/service/mosque-religious-services/prayer-times"
TZ = ZoneInfo("Indian/Maldives")
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
CACHE_PATH = DATA_DIR / "prayer_cache.json"

PRAYER_KEYS = {
    "fajr": "fajr",
    "sunrise": "sunrise",
    "mendhuru": "dhuhr",
    "dhuhr": "dhuhr",
    "asr": "asr",
    "maghrib": "maghrib",
    "isha": "isha",
}

HIJRI_HINT = re.compile(
    r"(muharram|safar|rabi|rajab|sha.?ban|ramadan|shawwal|dhu|dhul|qadah|hijjah)",
    re.IGNORECASE,
)
GREG_DATE_RE = re.compile(r"^\d{1,2} [A-Za-z]+ \d{4}$")

app = FastAPI(title="prayer-svc")


def _read_json(path: Path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def _write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def parse_prayer_html(html: str) -> dict:
    """Parse the server-rendered prayer-times page into a small JSON structure."""
    soup = BeautifulSoup(html, "html.parser")

    times = []
    for li in soup.find_all("li"):
        time_span = li.select_one("span.tabular-nums")
        if time_span is None:
            continue
        time_txt = " ".join(time_span.get_text(" ", strip=True).split())
        if not re.match(r"^\d{1,2}:\d{2}$", time_txt):
            continue

        name = None
        for span in li.find_all("span"):
            classes = " ".join(span.get("class") or [])
            if "tabular" in classes:
                continue
            txt = " ".join(span.get_text(" ", strip=True).split())
            if txt and re.search(r"[A-Za-z]", txt) and len(txt) < 30:
                name = txt
                break
        if not name:
            continue

        times.append(
            {
                "key": PRAYER_KEYS.get(name.lower(), name.lower()),
                "name": name,
                "time": time_txt,
            }
        )

    gregorian = None
    hijri = None
    for p in soup.find_all("p"):
        txt = " ".join(p.get_text(" ", strip=True).split())
        if not GREG_DATE_RE.match(txt):
            continue
        if HIJRI_HINT.search(txt):
            hijri = hijri or txt
        else:
            gregorian = gregorian or txt

    if not times:
        raise ValueError("no prayer times found in page HTML")

    return {"times": times, "gregorian": gregorian, "hijri": hijri}


async def fetch_prayer_times() -> dict:
    async with httpx.AsyncClient(timeout=25, follow_redirects=True) as client:
        resp = await client.get(
            SOURCE_URL,
            headers={
                "User-Agent": "Mozilla/5.0 (marine-calendar prayer-svc)",
                "Accept": "text/html,application/xhtml+xml",
            },
        )
        resp.raise_for_status()
        return parse_prayer_html(resp.text)


@app.get("/health")
async def health():
    return {"status": "ok", "service": "prayer-svc"}


@app.get("/api/prayer/today")
async def prayer_today(refresh: int = Query(0)):
    today_iso = datetime.now(TZ).date().isoformat()
    cache = _read_json(CACHE_PATH)

    if not refresh and cache and cache.get("source_date") == today_iso and cache.get("times"):
        return cache

    try:
        parsed = await fetch_prayer_times()
    except Exception as exc:  # noqa: BLE001 - serve stale cache on any failure
        if cache and cache.get("times"):
            out = dict(cache)
            out["stale"] = True
            out["error"] = str(exc)
            return out
        raise HTTPException(status_code=502, detail=f"unable to fetch prayer times: {exc}")

    data = {
        "source_date": today_iso,
        "fetched_at": int(time.time()),
        "times": parsed["times"],
        "gregorian": parsed["gregorian"],
        "hijri": parsed["hijri"],
        "stale": False,
    }
    _write_json(CACHE_PATH, data)
    return data
