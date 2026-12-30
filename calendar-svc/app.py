"""calendar-svc — month grid data + Google Calendar / ICS subscription events.

Exposes:
  GET /health
  GET /api/calendar/month?year=2026&month=12
  GET /internal/status
  GET /internal/calendars
"""

import asyncio
import hashlib
import json
import os
import tempfile
import time
from calendar import monthrange
from contextlib import asynccontextmanager
from datetime import date, datetime, time as dtime, timedelta
from pathlib import Path
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx
import icalendar
import recurring_ical_events
from fastapi import FastAPI, HTTPException, Query
from hijridate import Gregorian

DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
CONFIG_PATH = DATA_DIR / "config.json"
CREDS_PATH = DATA_DIR / "google_credentials.json"
TOKEN_PATH = DATA_DIR / "google_token.json"
TZ = ZoneInfo("Indian/Maldives")

HIJRI_MONTHS_AR = [
    "محرم",
    "صفر",
    "ربيع الأول",
    "ربيع الآخر",
    "جمادى الأولى",
    "جمادى الآخرة",
    "رجب",
    "شعبان",
    "رمضان",
    "شوال",
    "ذو القعدة",
    "ذو الحجة",
]

PALETTE = ["#E8503A", "#5BB8BD", "#3A3A42", "#D98E04", "#7A5AA6", "#2F7D6D"]

DEFAULT_CONFIG = {
    "modules": {"google_calendar": True, "prayer_times": True, "holidays": True},
    "google": {
        "calendar_ids": ["primary"],
        "critical_calendar_ids": [],
        "subscriptions": [],
    },
    "holidays": {},
    "display": {"time_24h": True, "strike_passed_days": False},
}

REFRESH_SECONDS = max(15, int(os.environ.get("CALENDAR_REFRESH_SECONDS", "300") or 300))
CHECK_SECONDS = 15
MAX_CACHED_MONTHS = 36


@asynccontextmanager
async def _lifespan(_app):
    task = asyncio.create_task(_refresh_loop())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="calendar-svc", lifespan=_lifespan)


# --------------------------------------------------------------------------- helpers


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


def load_config() -> dict:
    cfg = _read_json(CONFIG_PATH, {}) or {}
    return {
        "modules": {**DEFAULT_CONFIG["modules"], **(cfg.get("modules") or {})},
        "google": {**DEFAULT_CONFIG["google"], **(cfg.get("google") or {})},
        "holidays": {**DEFAULT_CONFIG["holidays"], **(cfg.get("holidays") or {})},
        "display": {**DEFAULT_CONFIG["display"], **(cfg.get("display") or {})},
    }


# --------------------------------------------------------------------------- Google auth


class GoogleAuthError(Exception):
    pass


_token_lock = asyncio.Lock()


async def get_access_token(client: httpx.AsyncClient, force: bool = False):
    token = _read_json(TOKEN_PATH)
    if not token or not token.get("refresh_token"):
        return None
    if (
        not force
        and token.get("access_token")
        and float(token.get("expires_at", 0)) > time.time() + 60
    ):
        return token["access_token"]

    creds = _read_json(CREDS_PATH)
    if not creds or not creds.get("client_id") or not creds.get("client_secret"):
        return None

    async with _token_lock:
        token = _read_json(TOKEN_PATH)
        if not token or not token.get("refresh_token"):
            return None
        if (
            not force
            and token.get("access_token")
            and float(token.get("expires_at", 0)) > time.time() + 60
        ):
            return token["access_token"]
        try:
            resp = await client.post(
                "https://oauth2.googleapis.com/token",
                data={
                    "client_id": creds["client_id"],
                    "client_secret": creds["client_secret"],
                    "refresh_token": token["refresh_token"],
                    "grant_type": "refresh_token",
                },
            )
        except httpx.HTTPError:
            return None
        if resp.status_code != 200:
            return None
        payload = resp.json()
        token["access_token"] = payload.get("access_token")
        token["expires_at"] = time.time() + int(payload.get("expires_in", 3600))
        if payload.get("refresh_token"):
            token["refresh_token"] = payload["refresh_token"]
        if payload.get("scope"):
            token["scope"] = payload["scope"]
        _write_json(TOKEN_PATH, token)
        return token.get("access_token")


async def google_get(client: httpx.AsyncClient, url: str, params=None):
    token = await get_access_token(client)
    if not token:
        raise GoogleAuthError("not connected")
    for attempt in range(2):
        try:
            resp = await client.get(
                url, params=params, headers={"Authorization": f"Bearer {token}"}
            )
        except httpx.HTTPError as exc:
            raise RuntimeError(str(exc)) from exc
        if resp.status_code == 401 and attempt == 0:
            token = await get_access_token(client, force=True)
            if not token:
                raise GoogleAuthError("token refresh failed")
            continue
        if resp.status_code in (401, 403):
            raise GoogleAuthError(f"google returned {resp.status_code}")
        if resp.status_code >= 400:
            raise RuntimeError(f"google returned {resp.status_code}: {resp.text[:200]}")
        return resp.json()
    raise GoogleAuthError("unauthorized")


_cal_cache = {"key": None, "expires": 0.0, "items": []}


async def get_calendar_list(client: httpx.AsyncClient, force: bool = False):
    token_meta = _read_json(TOKEN_PATH) or {}
    key = (token_meta.get("refresh_token"), token_meta.get("expires_at"))
    now = time.time()
    if not force and _cal_cache["key"] == key and _cal_cache["expires"] > now:
        return _cal_cache["items"]

    items = []
    page_token = None
    while True:
        params = {"minAccessRole": "reader", "maxResults": 250}
        if page_token:
            params["pageToken"] = page_token
        data = await google_get(
            client,
            "https://www.googleapis.com/calendar/v3/users/me/calendarList",
            params=params,
        )
        items.extend(data.get("items", []))
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    _cal_cache.update({"key": key, "expires": now + 300, "items": items})
    return items


async def fetch_calendar_events(
    client: httpx.AsyncClient, calendar_id: str, start_dt: datetime, end_dt: datetime
):
    items = []
    page_token = None
    url = (
        "https://www.googleapis.com/calendar/v3/calendars/"
        f"{quote(calendar_id, safe='')}/events"
    )
    while True:
        params = {
            "timeMin": start_dt.isoformat(),
            "timeMax": end_dt.isoformat(),
            "singleEvents": "true",
            "orderBy": "startTime",
            "timeZone": "Indian/Maldives",
            "maxResults": 250,
        }
        if page_token:
            params["pageToken"] = page_token
        data = await google_get(client, url, params=params)
        items.extend(data.get("items", []))
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    return items


# --------------------------------------------------------------------------- events


def _fmt_time(dt: datetime, time_24h: bool) -> str:
    if time_24h:
        return dt.strftime("%H:%M")
    return dt.strftime("%I:%M %p").lstrip("0")


def distribute_event(
    days: dict,
    *,
    start,
    end,
    title: str,
    color: str,
    location: str = "",
    time_24h: bool = True,
    critical: bool = False,
) -> None:
    """Add an event occurrence to every day bucket it covers."""
    if not title:
        return
    base = {
        "title": title,
        "color": color,
        "location": location or "",
        "critical": bool(critical),
    }

    if isinstance(start, datetime):
        s_local = start.astimezone(TZ)
        if isinstance(end, datetime):
            e_local = end.astimezone(TZ)
        else:
            e_local = s_local + timedelta(minutes=1)
        if e_local <= s_local:
            e_local = s_local + timedelta(minutes=1)

        first_day = s_local.date()
        last_day = (e_local - timedelta(seconds=1)).date()
        spans = last_day > first_day
        sort_key = s_local.hour * 60 + s_local.minute + s_local.second / 60.0

        for day_iso, bucket in days.items():
            d = date.fromisoformat(day_iso)
            if d < first_day or d > last_day:
                continue
            if d == first_day:
                label = _fmt_time(s_local, time_24h) + (" →" if spans else "")
            elif d == last_day and e_local.time() != dtime.min:
                label = "until " + _fmt_time(e_local, time_24h)
            else:
                label = "All day"
            bucket["events"].append(
                {**base, "time": label, "all_day": False, "_sort": sort_key}
            )
    else:
        s_date = start
        if isinstance(end, datetime):
            e_date = end.astimezone(TZ).date() if end.tzinfo else end.date()
        elif isinstance(end, date):
            e_date = end
        else:
            e_date = s_date + timedelta(days=1)
        if e_date <= s_date:
            e_date = s_date + timedelta(days=1)

        cur = s_date
        while cur < e_date:
            bucket = days.get(cur.isoformat())
            if bucket is not None:
                bucket["events"].append(
                    {**base, "time": "All day", "all_day": True, "_sort": -1}
                )
            cur += timedelta(days=1)


def _parse_google_item(item: dict):
    title = (item.get("summary") or "(untitled)").strip()
    location = (item.get("location") or "").strip()
    s = item.get("start") or {}
    e = item.get("end") or {}
    if "date" in s:
        start = date.fromisoformat(s["date"])
        end = (
            date.fromisoformat(e["date"])
            if e.get("date")
            else start + timedelta(days=1)
        )
    else:
        start = datetime.fromisoformat(s["dateTime"].replace("Z", "+00:00"))
        end = (
            datetime.fromisoformat(e["dateTime"].replace("Z", "+00:00"))
            if e.get("dateTime")
            else start + timedelta(minutes=30)
        )
    return start, end, title, location


def _parse_ics_component(comp):
    title = str(comp.get("summary", "")).strip() or "(untitled)"
    location = str(comp.get("location", "")).strip()
    ds = comp.get("dtstart").dt
    dtend_prop = comp.get("dtend")
    de = dtend_prop.dt if dtend_prop is not None else None

    if isinstance(ds, datetime):
        start = ds if ds.tzinfo else ds.replace(tzinfo=TZ)
        if isinstance(de, datetime):
            end = de if de.tzinfo else de.replace(tzinfo=TZ)
        else:
            end = start + timedelta(hours=1)
    else:
        start = ds
        if isinstance(de, datetime):
            end = de.astimezone(TZ).date() if de.tzinfo else de.date()
        elif isinstance(de, date):
            end = de
        else:
            end = start + timedelta(days=1)
    return start, end, title, location


_ics_cache: dict[str, tuple[float, str]] = {}


async def fetch_ics_text(client: httpx.AsyncClient, url: str) -> str:
    now = time.time()
    cached = _ics_cache.get(url)
    if cached and cached[0] > now:
        return cached[1]
    resp = await client.get(
        url,
        timeout=20,
        follow_redirects=True,
        headers={"User-Agent": "Mozilla/5.0 (marine-calendar calendar-svc)"},
    )
    resp.raise_for_status()
    _ics_cache[url] = (now + 900, resp.text)
    return resp.text


# --------------------------------------------------------------------------- month data


def _build_days(year: int, month: int) -> dict:
    last_day = monthrange(year, month)[1]
    days = {}
    for d in range(1, last_day + 1):
        cur = date(year, month, d)
        h = Gregorian(year, month, d).to_hijri()
        days[cur.isoformat()] = {
            "date": cur.isoformat(),
            "day": d,
            "weekday": (cur.weekday() + 1) % 7,  # 0 = Sunday
            "hijri": {
                "day": int(h.day),
                "month": int(h.month),
                "year": int(h.year),
                "month_name": HIJRI_MONTHS_AR[int(h.month) - 1],
                "month_start": int(h.day) == 1,
            },
            "events": [],
        }
    return days


def _finalize_days(days: dict) -> None:
    for bucket in days.values():
        bucket["events"].sort(key=lambda e: (e.get("_sort", 0), e.get("title", "")))
        for ev in bucket["events"]:
            ev.pop("_sort", None)


def _merge_consecutive(items: list, key: str = "name") -> list:
    """Merge consecutive items with same key value."""
    if not items:
        return []
    out = [dict(items[0])]
    for it in items[1:]:
        last = out[-1]
        if it.get(key) == last.get(key) and it.get("start") == last.get("end", last["start"]) + 1:
            last["end"] = it["end"]
        else:
            out.append(dict(it))
    return out


def _build_agenda(days: dict, holidays: dict, moe_events: list, today_iso: str) -> list:
    """Pre-compute merged agenda entries for bottom list."""
    entries = []
    month_prefix = today_iso[:7] + "-"  # e.g. "2026-01-"
    
    # Holidays (order 0)
    hol_items = []
    for d, name in holidays.items():
        if not d.startswith(month_prefix):
            continue
        try:
            day_num = int(d[8:10])
        except Exception:
            continue
        hol_items.append({"start": day_num, "end": day_num, "name": name, "type": "holiday", "order": 0})
    hol_items.sort(key=lambda x: x["start"])
    hol_merged = _merge_consecutive(hol_items, "name")
    entries.extend(hol_merged)

    # MOE events (order 1) - clamp to month bounds
    moe_items = []
    for ev in moe_events:
        if not ev.get("start") or not ev.get("end"):
            continue
        if ev["end"] < month_prefix + "01" or ev["start"] > month_prefix + "31":
            continue
        ms = max(ev["start"], month_prefix + "01")
        me = min(ev["end"], month_prefix + "31")
        if me < ms:
            continue
        moe_items.append({"start": ms, "end": me, "name": ev.get("title", "Academic event"), "type": "moe", "order": 1})
    moe_items.sort(key=lambda x: (x["start"], x["end"], x["name"]))
    # Merge by name + overlapping/adjacent
    moe_merged = []
    for it in moe_items:
        last = moe_merged[-1] if moe_merged else None
        if last and it["name"].strip().lower() == last["name"].strip().lower():
            it_start = int(it["start"][8:10])
            it_end = int(it["end"][8:10])
            last_end = int(last["end"][8:10])
            if it_start <= last_end + 1:
                if it_end > last_end:
                    last["end"] = it["end"]
                continue
        moe_merged.append(it)
    for it in moe_merged:
        entries.append({"start": int(it["start"][8:10]), "end": int(it["end"][8:10]), "name": it["name"], "type": "moe", "order": 1})

    # Critical events (order 2) - from calendar events
    crit_items = []
    for day_iso, bucket in days.items():
        if not day_iso.startswith(month_prefix):
            continue
        day_num = int(day_iso[8:10])
        seen = set()
        for ev in bucket.get("events", []):
            if not ev.get("critical"):
                continue
            key = ev["title"] + "|" + ev.get("time", "") + "|" + ev.get("location", "")
            if key in seen:
                continue
            seen.add(key)
            crit_items.append({"start": day_num, "end": day_num, "name": ev["title"], "type": "critical", "order": 2})
    # Group consecutive same critical events
    crit_items.sort(key=lambda x: (x["start"], x["name"]))
    crit_merged = _merge_consecutive(crit_items, "name")
    entries.extend(crit_merged)

    entries.sort(key=lambda x: (x["start"], x["order"], x["end"], x["name"]))
    return entries


def _build_day_classes(days: dict, holidays: dict, moe_events: list, today_iso: str, strike_passed: bool) -> dict:
    """Pre-compute CSS classes for each day cell."""
    out = {}
    month_prefix = today_iso[:7] + "-"
    
    # Build MOE lookup per date
    moe_dates = set()
    for ev in moe_events:
        if not ev.get("start") or not ev.get("end"):
            continue
        s = ev["start"]
        e = ev["end"]
        # Simple range check
        cur = s
        while cur <= e:
            if cur.startswith(month_prefix):
                moe_dates.add(cur)
            # increment date
            try:
                y, m, d = map(int, cur.split("-"))
                cur_dt = date(y, m, d) + timedelta(days=1)
                cur = cur_dt.isoformat()
            except Exception:
                break
    
    for day_iso, bucket in days.items():
        if not day_iso.startswith(month_prefix):
            continue
        d = int(day_iso[8:10])
        cls = ["day-cell"]
        weekday = bucket.get("weekday", 0)
        if weekday == 5 or weekday == 6:
            cls.append("weekend")
        if day_iso == today_iso:
            cls.append("today")
        elif day_iso < today_iso:
            cls.append("passed")
            if strike_passed:
                cls.append("strike")
        if holidays.get(day_iso):
            cls.append("has-holiday")
        if bucket.get("events"):
            cls.append("has-event")
        if day_iso in moe_dates:
            cls.append("has-moe")
        out[day_iso] = " ".join(cls)
    return out


async def _add_google_events(days, first, last, cfg, warnings):
    cal_ids = [
        c for c in (cfg["google"].get("calendar_ids") or []) if isinstance(c, str) and c
    ]
    if not cal_ids:
        return
    time_24h = bool(cfg["display"].get("time_24h", True))
    start_dt = datetime.combine(first, dtime.min, TZ)
    end_dt = datetime.combine(last + timedelta(days=1), dtime.min, TZ)

    async with httpx.AsyncClient(timeout=20) as client:
        token = await get_access_token(client)
        if not token:
            warnings.append("google_not_connected")
            return
        colors = {}
        try:
            cals = await get_calendar_list(client)
            colors = {c.get("id"): c.get("backgroundColor") for c in cals}
        except GoogleAuthError:
            warnings.append("google_auth_error")
            return
        except Exception:
            colors = {}

        critical_ids = set(
            c for c in (cfg["google"].get("critical_calendar_ids") or []) if isinstance(c, str)
        )
        for idx, cal_id in enumerate(cal_ids):
            color = colors.get(cal_id) or PALETTE[idx % len(PALETTE)]
            try:
                items = await fetch_calendar_events(client, cal_id, start_dt, end_dt)
            except GoogleAuthError:
                warnings.append("google_auth_error")
                return
            except Exception:
                warnings.append(f"google_calendar_error:{cal_id}")
                continue
            for item in items:
                try:
                    s, e, title, loc = _parse_google_item(item)
                except Exception:
                    continue
                distribute_event(
                    days,
                    start=s,
                    end=e,
                    title=title,
                    color=color,
                    location=loc,
                    time_24h=time_24h,
                    critical=cal_id in critical_ids,
                )


async def _add_subscription_events(days, first, last, cfg, warnings):
    subs = cfg["google"].get("subscriptions") or []
    if not subs:
        return
    time_24h = bool(cfg["display"].get("time_24h", True))
    start_dt = datetime.combine(first, dtime.min, TZ)
    end_dt = datetime.combine(last + timedelta(days=1), dtime.min, TZ)

    async with httpx.AsyncClient(timeout=25) as client:
        for idx, sub in enumerate(subs):
            if not isinstance(sub, dict):
                continue
            url = sub.get("url")
            name = sub.get("name") or url or "subscription"
            if not url:
                continue
            try:
                text = await fetch_ics_text(client, url)
                cal = icalendar.Calendar.from_ical(text)
                occurrences = recurring_ical_events.of(cal).between(start_dt, end_dt)
            except Exception:
                warnings.append(f"subscription_error:{name}")
                continue
            color = PALETTE[(idx + 1) % len(PALETTE)]
            critical = bool(sub.get("critical"))
            for comp in occurrences:
                try:
                    s, e, title, loc = _parse_ics_component(comp)
                except Exception:
                    continue
                distribute_event(
                    days,
                    start=s,
                    end=e,
                    title=title,
                    color=color,
                    location=loc,
                    time_24h=time_24h,
                    critical=critical,
                )


# --------------------------------------------------------------------------- routes


@app.get("/health")
async def health():
    return {"status": "ok", "service": "calendar-svc"}


# --------------------------------------------------------------------------- month cache / polling

_month_cache: dict = {}
_month_locks: dict = {}
_refreshing_keys: set = set()


def _data_sig() -> str:
    """Fingerprint of the settings that affect month data (config + Google auth)."""
    cfg = _read_json(CONFIG_PATH, {}) or {}
    creds = _read_json(CREDS_PATH, {}) or {}
    token = _read_json(TOKEN_PATH, {}) or {}
    payload = json.dumps(
        [
            cfg,
            creds.get("client_id"),
            creds.get("client_secret"),
            token.get("refresh_token"),
        ],
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


async def _compute_month(y: int, m: int) -> dict:
    now = datetime.now(TZ)
    first = date(y, m, 1)
    last = date(y, m, monthrange(y, m)[1])
    days = _build_days(y, m)
    cfg = load_config()
    warnings = []

    if cfg["modules"].get("google_calendar", True):
        await _add_google_events(days, first, last, cfg, warnings)
        await _add_subscription_events(days, first, last, cfg, warnings)

    _finalize_days(days)

    # Fetch holidays for the year (if enabled)
    holidays = {}
    if cfg["modules"].get("holidays", True):
        try:
            from holidays_svc import fetch_holidays  # type: ignore
        except Exception:
            pass
        # Call holidays-svc directly via HTTP to avoid circular import
        # We'll fetch via the internal network in the response handler
        pass  # Will be fetched in _get_month_data to keep _compute_month pure

    # Fetch MOE events for the year (if enabled)
    moe_events = []
    if cfg["modules"].get("moe_calendar", True):
        try:
            from moe_svc import fetch_moe  # type: ignore
        except Exception:
            pass
        pass  # Will be fetched in _get_month_data

    strike_passed = bool(cfg["display"].get("strike_passed_days", False))
    today_iso = now.date().isoformat()

    return {
        "year": y,
        "month": m,
        "today": today_iso,
        "days": list(days.values()),
        "warnings": warnings,
        "strike_passed": strike_passed,
    }


def _store_month(key, sig: str, data: dict) -> None:
    _month_cache[key] = {"sig": sig, "fetched_at": time.time(), "data": data}
    if len(_month_cache) > MAX_CACHED_MONTHS:
        ordered = sorted(_month_cache.items(), key=lambda kv: kv[1]["fetched_at"])
        for k, _ in ordered[: len(_month_cache) - MAX_CACHED_MONTHS]:
            _month_cache.pop(k, None)


def _snapshot(entry: dict) -> dict:
    data = dict(entry["data"])
    data["today"] = datetime.now(TZ).date().isoformat()
    return data


async def _refresh_key(y: int, m: int) -> None:
    key = (y, m)
    try:
        lock = _month_locks.setdefault(key, asyncio.Lock())
        async with lock:
            sig = _data_sig()
            data = await _compute_month(y, m)
            _store_month(key, sig, data)
    except asyncio.CancelledError:
        raise
    except Exception:
        pass


def _schedule_refresh(y: int, m: int) -> None:
    key = (y, m)
    if key in _refreshing_keys:
        return
    _refreshing_keys.add(key)

    def _done(_task, k=key):
        _refreshing_keys.discard(k)

    task = asyncio.create_task(_refresh_key(y, m))
    task.add_done_callback(_done)


async def _fetch_holidays(year: int) -> dict:
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"http://holidays-svc:8000/api/holidays?year={year}")
            if resp.status_code == 200:
                return resp.json().get("holidays", {})
    except Exception:
        pass
    return {}


async def _fetch_moe(year: int) -> list:
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.get(f"http://moe-svc:8000/api/moe?year={year}")
            if resp.status_code == 200:
                return resp.json().get("events", [])
    except Exception:
        pass
    return []


async def _get_month_data(y: int, m: int) -> dict:
    key = (y, m)
    sig = _data_sig()
    entry = _month_cache.get(key)
    if entry and entry["sig"] == sig:
        if time.time() - entry["fetched_at"] > REFRESH_SECONDS:
            _schedule_refresh(y, m)
        return _snapshot(entry)

    lock = _month_locks.setdefault(key, asyncio.Lock())
    async with lock:
        sig = _data_sig()
        entry = _month_cache.get(key)
        if entry and entry["sig"] == sig:
            if time.time() - entry["fetched_at"] > REFRESH_SECONDS:
                _schedule_refresh(y, m)
            return _snapshot(entry)
        data = await _compute_month(y, m)
        
        # Fetch holidays and MOE for agenda
        cfg = load_config()
        holidays = {}
        if cfg["modules"].get("holidays", True):
            holidays = await _fetch_holidays(y)
        moe_events = []
        if cfg["modules"].get("moe_calendar", True):
            moe_events = await _fetch_moe(y)
        
        today_iso = data["today"]
        strike_passed = data.get("strike_passed", False)
        
        # Build agenda
        data["agenda"] = _build_agenda(
            {d["date"]: d for d in data["days"]},
            holidays,
            moe_events,
            today_iso
        )
        
        # Build day classes
        data["day_classes"] = _build_day_classes(
            {d["date"]: d for d in data["days"]},
            holidays,
            moe_events,
            today_iso,
            strike_passed
        )
        
        # Hijri range
        days_list = data["days"]
        if days_list:
            firstH = days_list[0].get("hijri")
            lastH = days_list[-1].get("hijri")
            if firstH and lastH:
                if firstH["month"] == lastH["month"] and firstH["year"] == lastH["year"]:
                    data["hijri_range"] = f'{HIJRI_MONTHS_AR[firstH["month"] - 1]} {firstH["year"]}'
                elif firstH["year"] == lastH["year"]:
                    data["hijri_range"] = f'{HIJRI_MONTHS_AR[firstH["month"] - 1]} \u2013 {HIJRI_MONTHS_AR[lastH["month"] - 1]} {lastH["year"]}'
                else:
                    data["hijri_range"] = f'{HIJRI_MONTHS_AR[firstH["month"] - 1]} {firstH["year"]} \u2013 {HIJRI_MONTHS_AR[lastH["month"] - 1]} {lastH["year"]}'
            else:
                data["hijri_range"] = ""
        else:
            data["hijri_range"] = ""
        
        _store_month(key, sig, data)
        return _snapshot(_month_cache[key])


def _hot_keys() -> list:
    now = datetime.now(TZ)
    y, m = now.year, now.month
    keys = [(y, m)]
    for delta in (-1, 1):
        mm = m + delta
        yy = y
        if mm < 1:
            mm = 12
            yy -= 1
        elif mm > 12:
            mm = 1
            yy += 1
        keys.append((yy, mm))
    return keys


async def _refresh_loop() -> None:
    # Warm the current month + neighbours immediately, then every REFRESH_SECONDS.
    while True:
        try:
            sig = _data_sig()
            now = time.time()
            stale = []
            for (y, m) in _hot_keys():
                entry = _month_cache.get((y, m))
                if entry and entry["sig"] == sig and (now - entry["fetched_at"]) < REFRESH_SECONDS:
                    continue
                stale.append(_refresh_key(y, m))
            if stale:
                await asyncio.gather(*stale)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        await asyncio.sleep(min(CHECK_SECONDS, REFRESH_SECONDS))


@app.get("/api/calendar/month")
async def month(year: int = Query(None), month: int = Query(None)):
    now = datetime.now(TZ)
    y = int(year) if year is not None else now.year
    m = int(month) if month is not None else now.month
    if not (1 <= m <= 12) or not (1900 <= y <= 2200):
        raise HTTPException(status_code=400, detail="invalid year/month")
    return await _get_month_data(y, m)


@app.get("/internal/status")
async def internal_status():
    creds = _read_json(CREDS_PATH) or {}
    token = _read_json(TOKEN_PATH) or {}
    return {
        "credentials_saved": bool(creds.get("client_id") and creds.get("client_secret")),
        "connected": bool(token.get("refresh_token")),
        "scope": token.get("scope"),
    }


@app.get("/internal/calendars")
async def internal_calendars():
    async with httpx.AsyncClient(timeout=20) as client:
        try:
            items = await get_calendar_list(client, force=True)
        except GoogleAuthError as exc:
            raise HTTPException(status_code=401, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"google request failed: {exc}")
    return {
        "calendars": [
            {
                "id": c.get("id"),
                "summary": c.get("summary") or c.get("id"),
                "color": c.get("backgroundColor"),
                "primary": bool(c.get("primary")),
                "access_role": c.get("accessRole"),
            }
            for c in items
        ]
    }
