"""admin-svc — configuration API + admin web UI.

Owns /data/config.json and Google OAuth credentials/token files.
Other services read those files from the shared volume, so each container
can be updated or restarted independently.

Exposes:
  GET  /health
  GET  /api/config                        (public: module toggles + display prefs)
  GET  /api/config/stream                 (SSE: instant config push to tablets)
  POST /api/admin/login | logout
  GET  /api/admin/session
  GET/PUT /api/admin/config
  POST /api/admin/google/credentials
  GET  /api/admin/google/calendars
  GET  /api/admin/oauth/start | /api/admin/oauth/callback
  POST /api/admin/subscriptions
  DELETE /api/admin/subscriptions/{id}
  GET  /api/admin/prayer/preview
  GET  /api/admin/holidays/preview
  GET  /api/admin/moe/preview
  GET  /admin/                            (static admin UI)
"""

import asyncio
import hashlib
import hmac
import json
import os
import tempfile
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote, urlencode

import httpx
from fastapi import Body, Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
CONFIG_PATH = DATA_DIR / "config.json"
CREDS_PATH = DATA_DIR / "google_credentials.json"
TOKEN_PATH = DATA_DIR / "google_token.json"

ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "changeme")
PUBLIC_BASE_URL = os.environ.get("PUBLIC_BASE_URL", "http://localhost:2648").rstrip("/")
CALENDAR_SVC_URL = os.environ.get("CALENDAR_SVC_URL", "http://calendar-svc:8000").rstrip("/")
PRAYER_SVC_URL = os.environ.get("PRAYER_SVC_URL", "http://prayer-svc:8000").rstrip("/")
HOLIDAYS_SVC_URL = os.environ.get("HOLIDAYS_SVC_URL", "http://holidays-svc:8000").rstrip("/")
MOE_SVC_URL = os.environ.get("MOE_SVC_URL", "http://moe-svc:8000").rstrip("/")

GOOGLE_SCOPES = "https://www.googleapis.com/auth/calendar.readonly"
REDIRECT_URI = PUBLIC_BASE_URL + "/api/admin/oauth/callback"
COOKIE_NAME = "mc_admin"
COOKIE_MAX_AGE = 7 * 24 * 3600
STATIC_DIR = Path(__file__).resolve().parent / "static"

DEFAULT_CONFIG = {
    "modules": {
        "google_calendar": True,
        "prayer_times": True,
        "holidays": True,
        "moe_calendar": True,
    },
    "google": {
        "calendar_ids": ["primary"],
        "critical_calendar_ids": [],
        "subscriptions": [],
    },
    "holidays": {
        "ics_url": (
            "https://calendar.google.com/calendar/ical/"
            "en.mv%23holiday@group.v.calendar.google.com/public/basic.ics"
        )
    },
    "display": {
        "time_24h": True,
        "strike_passed_days": False,
        "night_mode": True,
        "night_start": "19:00",
        "night_end": "06:00",
        "theme_override": "auto",  # auto | light | dark
        "refresh_nonce": "",
        "jump_month": "",  # YYYY-MM
        "jump_nonce": "",
    },
}

# --------------------------------------------------------------------------- SSE broadcast for tablet config push
_config_subscribers: set[asyncio.Queue] = set()


async def _config_broadcaster() -> None:
    """Background task to keep SSE connections alive with heartbeats."""
    while True:
        await asyncio.sleep(25)
        for q in list(_config_subscribers):
            try:
                q.put_nowait({"type": "heartbeat"})
            except Exception:
                _config_subscribers.discard(q)


def _broadcast_config_change() -> None:
    cfg = load_config()
    payload = {"type": "config", "config": cfg}
    for q in list(_config_subscribers):
        try:
            q.put_nowait(payload)
        except Exception:
            _config_subscribers.discard(q)


@asynccontextmanager
async def _lifespan(_app):
    task = asyncio.create_task(_config_broadcaster())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="admin-svc", lifespan=_lifespan)


@app.get("/api/config/stream")
async def config_stream(request: Request):
    """SSE endpoint — tablet connects here for instant config updates."""
    q: asyncio.Queue = asyncio.Queue()
    _config_subscribers.add(q)

    async def event_gen():
        try:
            # Send current config immediately
            yield f"data: {json.dumps({'type': 'config', 'config': load_config()})}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                msg = await q.get()
                yield f"data: {json.dumps(msg)}\n\n"
        finally:
            _config_subscribers.discard(q)

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    )


# --------------------------------------------------------------------------- files


def _read_json(path: Path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


def _write_json(path: Path, data, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _valid_time(value, default=None) -> str | None:
    if isinstance(value, str) and len(value) == 5 and value[2] == ":":
        hh, mm = value[:2], value[3:]
        if hh.isdigit() and mm.isdigit() and 0 <= int(hh) <= 23 and 0 <= int(mm) <= 59:
            return value
    return default


def load_config() -> dict:
    cfg = _read_json(CONFIG_PATH, {}) or {}
    out = {}
    for key in ("modules", "google", "holidays", "display"):
        out[key] = {**DEFAULT_CONFIG[key], **(cfg.get(key) or {})}
    theme_override = str(out["display"].get("theme_override") or "auto").lower()
    if theme_override not in ("auto", "light", "dark"):
        theme_override = "auto"
    out["display"] = {
        "time_24h": bool(out["display"].get("time_24h", True)),
        "strike_passed_days": bool(out["display"].get("strike_passed_days", False)),
        "night_mode": bool(out["display"].get("night_mode", True)),
        "night_start": _valid_time(out["display"].get("night_start"), "19:00"),
        "night_end": _valid_time(out["display"].get("night_end"), "06:00"),
        "theme_override": theme_override,
        "refresh_nonce": str(out["display"].get("refresh_nonce") or ""),
        "jump_month": str(out["display"].get("jump_month") or ""),
        "jump_nonce": str(out["display"].get("jump_nonce") or ""),
    }
    return out


def save_config(cfg: dict) -> None:
    _write_json(CONFIG_PATH, cfg)


def ensure_config() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not CONFIG_PATH.exists():
        save_config(DEFAULT_CONFIG)


ensure_config()


# --------------------------------------------------------------------------- auth


def _sign(exp: int) -> str:
    key = hashlib.sha256(("marine-calendar::" + ADMIN_PASSWORD).encode()).digest()
    return hmac.new(key, str(exp).encode(), hashlib.sha256).hexdigest()


def _session_token() -> str:
    exp = int(time.time()) + COOKIE_MAX_AGE
    return f"{exp}.{_sign(exp)}"


def _valid_session(token: str) -> bool:
    try:
        exp_s, sig = token.split(".", 1)
        exp = int(exp_s)
    except Exception:
        return False
    if exp < time.time():
        return False
    return hmac.compare_digest(sig, _sign(exp))


def _require_auth(request: Request):
    token = request.cookies.get(COOKIE_NAME)
    if not token or not _valid_session(token):
        raise HTTPException(status_code=401, detail="not authenticated")


# --------------------------------------------------------------------------- google meta


def _google_meta() -> dict:
    creds = _read_json(CREDS_PATH, {}) or {}
    token = _read_json(TOKEN_PATH, {}) or {}
    return {
        "client_id": creds.get("client_id", ""),
        "has_client_secret": bool(creds.get("client_secret")),
        "connected": bool(token.get("refresh_token")),
        "scope": token.get("scope"),
        "connected_at": token.get("connected_at"),
    }


async def _proxy_get(base: str, path: str, params=None, timeout: float = 30.0):
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(base + path, params=params)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"service unreachable: {exc}")
    try:
        payload = resp.json()
    except Exception:
        payload = {"detail": resp.text[:300]}
    if resp.status_code >= 400:
        detail = payload.get("detail") if isinstance(payload, dict) else str(payload)
        raise HTTPException(status_code=resp.status_code, detail=detail or "upstream error")
    return payload


# --------------------------------------------------------------------------- routes


@app.get("/health")
async def health():
    return {"status": "ok", "service": "admin-svc"}


@app.post("/api/admin/login")
async def login(response: Response, payload: dict = Body(...)):
    password = str(payload.get("password", ""))
    if not hmac.compare_digest(password, ADMIN_PASSWORD):
        raise HTTPException(status_code=401, detail="invalid password")
    response.set_cookie(
        COOKIE_NAME,
        _session_token(),
        max_age=COOKIE_MAX_AGE,
        httponly=True,
        samesite="lax",
        path="/",
    )
    return {"ok": True}


@app.post("/api/admin/logout")
async def logout(response: Response):
    response.delete_cookie(COOKIE_NAME, path="/")
    return {"ok": True}


@app.get("/api/admin/session")
async def session(request: Request):
    token = request.cookies.get(COOKIE_NAME)
    return {"authenticated": bool(token and _valid_session(token))}


@app.get("/api/config")
async def public_config():
    cfg = load_config()
    return {
        "modules": {k: bool(v) for k, v in cfg["modules"].items()},
        "display": {
            "time_24h": bool(cfg["display"].get("time_24h", True)),
            "strike_passed_days": bool(cfg["display"].get("strike_passed_days", False)),
            "night_mode": bool(cfg["display"].get("night_mode", True)),
            "night_start": _valid_time(cfg["display"].get("night_start"), "19:00"),
            "night_end": _valid_time(cfg["display"].get("night_end"), "06:00"),
            "theme_override": cfg["display"].get("theme_override", "auto"),
            "refresh_nonce": cfg["display"].get("refresh_nonce", ""),
            "jump_month": cfg["display"].get("jump_month", ""),
            "jump_nonce": cfg["display"].get("jump_nonce", ""),
        },
    }


@app.get("/api/admin/config", dependencies=[Depends(_require_auth)])
async def get_admin_config():
    return {
        "config": load_config(),
        "meta": {
            "public_base_url": PUBLIC_BASE_URL,
            "redirect_uri": REDIRECT_URI,
            "google": _google_meta(),
        },
    }


def _apply_config_patch(patch: dict, cfg: dict) -> dict:
    if "modules" in patch and isinstance(patch["modules"], dict):
        for key in ("google_calendar", "prayer_times", "holidays", "moe_calendar"):
            if key in patch["modules"]:
                cfg["modules"][key] = bool(patch["modules"][key])

    if "google" in patch and isinstance(patch["google"], dict):
        g = patch["google"]
        if "calendar_ids" in g and isinstance(g["calendar_ids"], list):
            cfg["google"]["calendar_ids"] = [
                str(x).strip() for x in g["calendar_ids"] if str(x).strip()
            ]
        if "critical_calendar_ids" in g and isinstance(g["critical_calendar_ids"], list):
            cfg["google"]["critical_calendar_ids"] = [
                str(x).strip() for x in g["critical_calendar_ids"] if str(x).strip()
            ]
        if "subscriptions" in g and isinstance(g["subscriptions"], list):
            subs = []
            for s in g["subscriptions"]:
                if isinstance(s, dict) and s.get("url"):
                    subs.append(
                        {
                            "id": str(s.get("id") or uuid.uuid4().hex[:10]),
                            "name": str(s.get("name") or s["url"]),
                            "url": str(s["url"]),
                            "critical": bool(s.get("critical")),
                        }
                    )
            cfg["google"]["subscriptions"] = subs

    if "holidays" in patch and isinstance(patch["holidays"], dict):
        url = patch["holidays"].get("ics_url")
        if isinstance(url, str) and url.strip():
            cfg["holidays"]["ics_url"] = url.strip()

    if "display" in patch and isinstance(patch["display"], dict):
        for key in ("time_24h", "strike_passed_days", "night_mode"):
            if key in patch["display"]:
                cfg["display"][key] = bool(patch["display"][key])
        for key in ("night_start", "night_end"):
            if key in patch["display"] and _valid_time(patch["display"][key]):
                cfg["display"][key] = patch["display"][key]
        if "theme_override" in patch["display"]:
            v = str(patch["display"].get("theme_override") or "auto").lower()
            if v in ("auto", "light", "dark"):
                cfg["display"]["theme_override"] = v
        for key in ("refresh_nonce", "jump_nonce"):
            if key in patch["display"]:
                cfg["display"][key] = str(patch["display"].get(key) or "")
        if "jump_month" in patch["display"]:
            jm = str(patch["display"].get("jump_month") or "").strip()
            if jm and not (
                len(jm) == 7
                and jm[4] == "-"
                and jm[:4].isdigit()
                and jm[5:7].isdigit()
                and 1 <= int(jm[5:7]) <= 12
            ):
                raise HTTPException(status_code=400, detail="jump_month must be YYYY-MM")
            cfg["display"]["jump_month"] = jm

    return cfg


@app.put("/api/admin/config", dependencies=[Depends(_require_auth)])
async def put_admin_config(payload: dict = Body(...)):
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="invalid payload")
    cfg = _apply_config_patch(payload, load_config())
    save_config(cfg)
    _broadcast_config_change()
    return {"ok": True, "config": cfg}


@app.post("/api/admin/google/credentials", dependencies=[Depends(_require_auth)])
async def save_google_credentials(payload: dict = Body(...)):
    creds = _read_json(CREDS_PATH, {}) or {}
    client_id = str(payload.get("client_id", "")).strip()
    client_secret = str(payload.get("client_secret", "")).strip()
    if client_id:
        creds["client_id"] = client_id
    if client_secret:
        creds["client_secret"] = client_secret
    if not creds.get("client_id") or not creds.get("client_secret"):
        raise HTTPException(status_code=400, detail="client_id and client_secret are required")
    _write_json(CREDS_PATH, creds, mode=0o600)
    return {"ok": True, "google": _google_meta()}


@app.get("/api/admin/oauth/start", dependencies=[Depends(_require_auth)])
async def oauth_start():
    creds = _read_json(CREDS_PATH, {}) or {}
    if not creds.get("client_id") or not creds.get("client_secret"):
        raise HTTPException(status_code=400, detail="save Google client ID and secret first")
    params = {
        "client_id": creds["client_id"],
        "redirect_uri": REDIRECT_URI,
        "response_type": "code",
        "scope": GOOGLE_SCOPES,
        "access_type": "offline",
        "prompt": "consent",
        "include_granted_scopes": "true",
    }
    return RedirectResponse("https://accounts.google.com/o/oauth2/v2/auth?" + urlencode(params))


@app.get("/api/admin/oauth/callback")
async def oauth_callback(request: Request, code: str = None, error: str = None):
    token = request.cookies.get(COOKIE_NAME)
    if not token or not _valid_session(token):
        return RedirectResponse("/admin/?error=session_expired")
    if error:
        return RedirectResponse("/admin/?error=" + quote(error))
    if not code:
        return RedirectResponse("/admin/?error=missing_code")

    creds = _read_json(CREDS_PATH, {}) or {}
    if not creds.get("client_id") or not creds.get("client_secret"):
        return RedirectResponse("/admin/?error=missing_credentials")

    try:
        async with httpx.AsyncClient(timeout=20) as client:
            resp = await client.post(
                "https://oauth2.googleapis.com/token",
                data={
                    "client_id": creds["client_id"],
                    "client_secret": creds["client_secret"],
                    "code": code,
                    "grant_type": "authorization_code",
                    "redirect_uri": REDIRECT_URI,
                },
            )
    except httpx.HTTPError:
        return RedirectResponse("/admin/?error=token_request_failed")

    if resp.status_code != 200:
        return RedirectResponse("/admin/?error=token_exchange_failed")

    payload = resp.json()
    old = _read_json(TOKEN_PATH, {}) or {}
    token_data = {
        "access_token": payload.get("access_token"),
        "refresh_token": payload.get("refresh_token") or old.get("refresh_token"),
        "expires_at": time.time() + int(payload.get("expires_in", 3600)),
        "scope": payload.get("scope") or GOOGLE_SCOPES,
        "token_type": payload.get("token_type", "Bearer"),
        "connected_at": int(time.time()),
    }
    _write_json(TOKEN_PATH, token_data, mode=0o600)
    return RedirectResponse("/admin/?connected=1")


@app.get("/api/admin/google/calendars", dependencies=[Depends(_require_auth)])
async def google_calendars():
    return await _proxy_get(CALENDAR_SVC_URL, "/internal/calendars")


@app.post("/api/admin/subscriptions", dependencies=[Depends(_require_auth)])
async def add_subscription(payload: dict = Body(...)):
    url = str(payload.get("url", "")).strip()
    name = str(payload.get("name", "")).strip() or url
    if not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(status_code=400, detail="url must start with http:// or https://")
    cfg = load_config()
    subs = cfg["google"].get("subscriptions") or []
    if any(isinstance(s, dict) and s.get("url") == url for s in subs):
        raise HTTPException(status_code=400, detail="subscription already exists")
    subs.append(
        {
            "id": uuid.uuid4().hex[:10],
            "name": name,
            "url": url,
            "critical": bool(payload.get("critical")),
        }
    )
    cfg["google"]["subscriptions"] = subs
    save_config(cfg)
    return {"ok": True, "config": cfg}


@app.delete("/api/admin/subscriptions/{sub_id}", dependencies=[Depends(_require_auth)])
async def delete_subscription(sub_id: str):
    cfg = load_config()
    subs = cfg["google"].get("subscriptions") or []
    remaining = [s for s in subs if isinstance(s, dict) and s.get("id") != sub_id]
    if len(remaining) == len(subs):
        raise HTTPException(status_code=404, detail="subscription not found")
    cfg["google"]["subscriptions"] = remaining
    save_config(cfg)
    return {"ok": True, "config": cfg}


@app.get("/api/admin/prayer/preview", dependencies=[Depends(_require_auth)])
async def prayer_preview(refresh: int = 0):
    return await _proxy_get(PRAYER_SVC_URL, "/api/prayer/today", params={"refresh": refresh})


@app.get("/api/admin/holidays/preview", dependencies=[Depends(_require_auth)])
async def holidays_preview(year: int = None, refresh: int = 0):
    params = {"refresh": refresh}
    if year is not None:
        params["year"] = year
    return await _proxy_get(HOLIDAYS_SVC_URL, "/api/holidays", params=params)


@app.get("/api/admin/moe/preview", dependencies=[Depends(_require_auth)])
async def moe_preview(year: int = None, refresh: int = 0):
    params = {"refresh": refresh}
    if year is not None:
        params["year"] = year
    return await _proxy_get(MOE_SVC_URL, "/api/moe", params=params)


app.mount("/admin", StaticFiles(directory=str(STATIC_DIR), html=True), name="admin")
