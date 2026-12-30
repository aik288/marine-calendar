"""holidays-svc — parses the Maldives public holidays ICS calendar.

Default source (verified public):
  https://calendar.google.com/calendar/ical/en.mv%23holiday@group.v.calendar.google.com/public/basic.ics

Exposes:
  GET /health
  GET /api/holidays?year=2026[&refresh=1]
"""

import json
import os
import tempfile
import time
from datetime import datetime, timedelta
from pathlib import Path

import httpx
import icalendar
from fastapi import FastAPI, HTTPException, Query

DEFAULT_ICS_URL = (
    "https://calendar.google.com/calendar/ical/"
    "en.mv%23holiday@group.v.calendar.google.com/public/basic.ics"
)
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
CONFIG_PATH = DATA_DIR / "config.json"
CACHE_PATH = DATA_DIR / "holidays_cache.json"
CACHE_TTL_SECONDS = 24 * 3600

app = FastAPI(title="holidays-svc")


def _read_json(path: Path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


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


def _ics_url_from_config() -> str:
    cfg = _read_json(CONFIG_PATH, {}) or {}
    url = ((cfg.get("holidays") or {}).get("ics_url") or "").strip()
    return url or DEFAULT_ICS_URL


def parse_holidays_ics(ics_text: str) -> dict:
    """Return {YYYY-MM-DD: 'Holiday name'} from an ICS calendar."""
    cal = icalendar.Calendar.from_ical(ics_text)
    holidays: dict[str, str] = {}

    for comp in cal.walk("VEVENT"):
        try:
            dtstart_prop = comp.get("dtstart")
            if dtstart_prop is None:
                continue
            summary = " ".join(str(comp.get("summary", "")).split())
            if not summary:
                continue

            ds = dtstart_prop.dt
            d0 = ds.date() if isinstance(ds, datetime) else ds

            dtend_prop = comp.get("dtend")
            if dtend_prop is not None and dtend_prop.dt is not None:
                de = dtend_prop.dt
                d1 = de.date() if isinstance(de, datetime) else de
            else:
                d1 = d0 + timedelta(days=1)
            if d1 <= d0:
                d1 = d0 + timedelta(days=1)

            d = d0
            while d < d1:
                key = d.isoformat()
                existing = holidays.get(key)
                if not existing:
                    holidays[key] = summary
                elif summary not in existing.split(" / "):
                    holidays[key] = existing + " / " + summary
                d += timedelta(days=1)
        except Exception:
            continue

    return holidays


async def fetch_ics(url: str) -> str:
    async with httpx.AsyncClient(timeout=25, follow_redirects=True) as client:
        resp = await client.get(
            url, headers={"User-Agent": "Mozilla/5.0 (marine-calendar holidays-svc)"}
        )
        resp.raise_for_status()
        return resp.text


@app.get("/health")
async def health():
    return {"status": "ok", "service": "holidays-svc"}


@app.get("/api/holidays")
async def holidays(year: int = Query(None), refresh: int = Query(0)):
    url = _ics_url_from_config()
    now = time.time()
    cache = _read_json(CACHE_PATH)

    is_fresh = (
        cache
        and cache.get("url") == url
        and isinstance(cache.get("holidays"), dict)
        and (now - float(cache.get("fetched_at", 0)) < CACHE_TTL_SECONDS)
    )

    stale = False
    if not refresh and is_fresh:
        data = cache
    else:
        try:
            ics_text = await fetch_ics(url)
            parsed = parse_holidays_ics(ics_text)
            data = {"url": url, "fetched_at": int(now), "holidays": parsed}
            _write_json(CACHE_PATH, data)
        except Exception as exc:  # noqa: BLE001 - serve stale cache on failure
            if cache and isinstance(cache.get("holidays"), dict):
                data = cache
                stale = True
            else:
                raise HTTPException(
                    status_code=502, detail=f"unable to fetch holidays calendar: {exc}"
                )

    year_str = str(year) if year is not None else None
    items = data.get("holidays", {})
    filtered = {
        k: v for k, v in items.items() if year_str is None or k.startswith(year_str + "-")
    }
    return {
        "year": year,
        "holidays": filtered,
        "fetched_at": data.get("fetched_at"),
        "stale": stale,
    }
