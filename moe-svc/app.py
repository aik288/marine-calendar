"""moe-svc — parses the Maldives Ministry of Education academic calendar.

Source (server-rendered HTML, embeds a JSON array in a script):
  https://moe.gov.mv/en/academic-calendar

The page's "processed" list includes Public Holiday and whole-term
"School Days" spans. Public holidays are already covered by holidays-svc
(coral dot), and whole-term spans would put a mark on every school day, so
this service keeps the genuinely dated academic events: Term Holidays,
Exam Days and Other (PD days, term start/end, admission/transfer periods...).

Exposes:
  GET /health
  GET /api/moe?year=2026[&refresh=1]
"""

import json
import os
import re
import tempfile
import time
from datetime import datetime
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Query

DEFAULT_URL = "https://moe.gov.mv/en/academic-calendar"
SOURCE_URL = os.environ.get("MOE_CALENDAR_URL", DEFAULT_URL).strip() or DEFAULT_URL
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
CACHE_PATH = DATA_DIR / "moe_cache.json"
CACHE_TTL_SECONDS = 24 * 3600

# Event types from the MOE widget that we expose as academic events.
INCLUDED_TYPES = {"Other", "Exam Days", "Term Holidays"}

PROCESSED_RE = re.compile(
    r"var\s+processed\s*=\s*JSON\.parse\('((?:\\.|[^'\\])*)'\)", re.DOTALL
)

app = FastAPI(title="moe-svc")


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


def _decode_js_string(raw: str) -> str:
    """Decode the body of a JS single-quoted string literal (without quotes)."""
    out = []
    i = 0
    n = len(raw)
    escapes = {
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "b": "\b",
        "f": "\f",
        "v": "\v",
        "0": "\0",
        "\\": "\\",
        "'": "'",
        '"': '"',
        "/": "/",
    }
    while i < n:
        ch = raw[i]
        if ch == "\\" and i + 1 < n:
            nxt = raw[i + 1]
            if nxt == "u" and i + 6 <= n:
                try:
                    out.append(chr(int(raw[i + 2 : i + 6], 16)))
                    i += 6
                    continue
                except ValueError:
                    pass
            if nxt == "x" and i + 4 <= n:
                try:
                    out.append(chr(int(raw[i + 2 : i + 4], 16)))
                    i += 4
                    continue
                except ValueError:
                    pass
            out.append(escapes.get(nxt, nxt))
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _parse_date(value: str) -> str:
    """Parse MOE's 'Thu Jan 01 2026' into ISO '2026-01-01'."""
    text = " ".join(str(value or "").split())
    try:
        return datetime.strptime(text, "%a %b %d %Y").date().isoformat()
    except ValueError:
        return datetime.strptime(text, "%Y-%m-%d").date().isoformat()


def parse_moe_html(html: str) -> list[dict]:
    """Parse the embedded academic calendar JSON into dated events."""
    m = PROCESSED_RE.search(html)
    if not m:
        raise ValueError("academic calendar data (var processed) not found in page HTML")
    decoded = _decode_js_string(m.group(1))
    raw_events = json.loads(decoded)
    if not isinstance(raw_events, list):
        raise ValueError("academic calendar data is not a list")

    events = []
    seen = set()
    for item in raw_events:
        if not isinstance(item, dict):
            continue
        widget = item.get("calendar_widget_setting") or {}
        if not isinstance(widget, dict):
            widget = {}
        etype = widget.get("event_type_en") or item.get("event_type") or ""
        etype = " ".join(str(etype).split())
        if etype not in INCLUDED_TYPES:
            continue

        title = item.get("event_title_en") or item.get("title") or ""
        title = " ".join(str(title).split())
        if not title:
            continue
        title_dv = " ".join(str(item.get("event_title_dv") or "").split())

        try:
            start = _parse_date(item.get("start_date"))
            end = _parse_date(item.get("end_date"))
        except Exception:
            continue
        if end < start:
            start, end = end, start

        key = (start, end, title, etype)
        if key in seen:
            continue
        seen.add(key)
        events.append(
            {
                "start": start,
                "end": end,
                "title": title,
                "title_dv": title_dv,
                "type": etype,
            }
        )

    events.sort(key=lambda e: (e["start"], e["end"], e["type"], e["title"]))
    return events


async def fetch_moe_html() -> str:
    async with httpx.AsyncClient(timeout=30, follow_redirects=True) as client:
        resp = await client.get(
            SOURCE_URL,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36 "
                    "marine-calendar moe-svc"
                ),
                "Accept": "text/html,application/xhtml+xml",
            },
        )
        resp.raise_for_status()
        return resp.text


@app.get("/health")
async def health():
    return {"status": "ok", "service": "moe-svc"}


@app.get("/api/moe")
async def moe_calendar(year: int = Query(None), refresh: int = Query(0)):
    now = time.time()
    cache = _read_json(CACHE_PATH)
    is_fresh = (
        isinstance(cache, dict)
        and isinstance(cache.get("events"), list)
        and (now - float(cache.get("fetched_at", 0)) < CACHE_TTL_SECONDS)
    )

    stale = False
    if not refresh and is_fresh:
        data = cache
    else:
        try:
            html = await fetch_moe_html()
            parsed = parse_moe_html(html)
            data = {
                "source_url": SOURCE_URL,
                "fetched_at": int(now),
                "events": parsed,
            }
            _write_json(CACHE_PATH, data)
        except Exception as exc:  # noqa: BLE001 - serve stale cache on failure
            if isinstance(cache, dict) and isinstance(cache.get("events"), list):
                data = cache
                stale = True
            else:
                raise HTTPException(
                    status_code=502, detail=f"unable to fetch academic calendar: {exc}"
                )

    items = data.get("events", [])
    if year is not None:
        y0 = f"{year:04d}-01-01"
        y1 = f"{year:04d}-12-31"
        items = [e for e in items if e.get("end", "") >= y0 and e.get("start", "") <= y1]

    return {
        "year": year,
        "events": items,
        "source_url": data.get("source_url"),
        "fetched_at": data.get("fetched_at"),
        "stale": stale,
    }
