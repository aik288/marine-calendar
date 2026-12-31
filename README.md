# Marine Calendar

A bilingual (Dhivehi / English) wall-calendar display for a **Huawei MediaPad T3 10 (AGS-W09)** tablet in portrait kiosk mode, backed by a small Docker stack you deploy with **Portainer**.

- Recreates the printed "Marine Calendar" layout: coral month title + Thaana name (Faruma font) with the Gregorian year after it, live current-time clock + Hijri range in the header, Sunday-start grid, coral weekends, Hijri sub-dates (new Hijri month names darker/bolder), dots-only day indicators (no event outlines/boxes), a coral circle behind today's number, faded (45%) past days with a thin optional strike, and a hand-drawn-free CSS-only look (**no images**).
- **Timed events show start and end times** in the day popup (e.g. `17:00–19:30`, or `5:00–6:30 PM` in 12-hour mode); all-day / multi-day events show `All day`, start `→`, or `until HH:MM` on their days.
- **Dots on dates** (in a small row beside the Hijri date, up to four per day, so they never collide with today's circle): coral `#E8503A` = public holiday, apple-green `#98D07C` = MOE academic-calendar event, teal `#5BB8BD` = event, grey `#9A9AA0` = critical event (all rendered as round dots). Below the grid, a month agenda lists only public holidays, critical calendar events (grey dot) and MOE academic events (green dot), sorted by date, with matching dots and consecutive/duplicate same-name events merged into a date range (e.g. `09–15 Mar Ramadan Holiday`). Standard/teal calendar events are not listed in the bottom agenda (they still appear in the grid and day popup).
- Shows events from your **Google Calendar** (plus any ICS subscription calendars).
- Shows **Maldives public holidays** from Google's "Holidays in Maldives" calendar.
- Shows **MOE academic calendar** events (term holidays, exam days and key academic dates from `moe.gov.mv/en/academic-calendar`).
- **Prayer Times** sub-menu, scraped live from `fuvahmulah.gov.mv` (the source with correct local offsets).
- **Automatic day/night theme**: light background during the day, dark mode at night, switched by the tablet's local clock (default 19:00–06:00; configurable in the admin UI).
- Shows an on-screen notice when the server is unreachable or there is no internet.
- Two host ports: **3862** for the tablet display (read-only) and **2648** for the admin UI / Google OAuth.
- Touch controls (touchscreen-optimised): **drag/swipe up or down** to follow your finger and switch months (springs back if the drag is short; a directional slide plays on release), **tap a day** = events popup with Back button, **Prayer Times** circular icon button = today's times, **hold the clock for 5 seconds** = refresh all data.
- **Instant admin → tablet push** via Server-Sent Events (SSE): theme override, refresh, and jump-month commands apply immediately (no polling delay).
- Tablet side is a single static HTML/CSS/JS page (no frameworks, no external requests, self-hosted fonts) and a **Fully Kiosk Browser** setup for motion-detection screen-off.

## Architecture

Each concern runs in its **own container** so it can be updated, restarted or rebuilt independently (e.g. if the prayer scraper breaks, only `prayer-svc` is affected):

| Service | Dir | Role |
|---|---|---|
| `gateway` | `gateway/` | Nginx reverse proxy on host port **3862** (tablet-facing). Routes the read APIs to services, everything else to the tablet UI. |
| `frontend-svc` | `frontend-svc/` | Static tablet UI (HTML/CSS/JS + fonts) served by nginx. |
| `calendar-svc` | `calendar-svc/` | Month grid data (Hijri dates via `hijridate`), Google Calendar events (OAuth refresh token), ICS subscription calendars. Caches months in memory and refreshes the current month + neighbours in the background every `CALENDAR_REFRESH_SECONDS` (default 300s), so the tablet gets instant responses. |
| `prayer-svc` | `prayer-svc/` | Scrapes today's prayer times from fuvahmulah.gov.mv, caches once per day, serves stale cache on failure. |
| `holidays-svc` | `holidays-svc/` | Parses the Maldives public holidays ICS and caches it. |
| `moe-svc` | `moe-svc/` | Scrapes/parses the MOE academic calendar (`moe.gov.mv/en/academic-calendar`) into dated events and caches it. |
| `admin-svc` | `admin-svc/` | Admin web UI (`/admin/`), config API and OAuth callback, published directly on host port **2648**. Owns `/data/config.json` and Google credentials/token files. |

All Python services share the named volume `calendar-data` mounted at `/data`:

```
/data/config.json              # module toggles, selected calendars, subscriptions, display prefs
/data/google_credentials.json  # OAuth client id/secret (mode 600)
/data/google_token.json        # OAuth tokens (mode 600)
/data/prayer_cache.json        # last good prayer scrape
/data/holidays_cache.json      # last good holidays parse
/data/moe_cache.json           # last good MOE academic-calendar parse
```

### Request routing

```
Tablet ──► gateway:3862
             ├─ /                       → frontend-svc:80
             ├─ /health                 → "ok"
             ├─ /api/calendar/*         → calendar-svc:8000
             ├─ /api/prayer/*           → prayer-svc:8000
             ├─ /api/holidays           → holidays-svc:8000
             ├─ /api/moe                → moe-svc:8000
             ├─ /api/config             → admin-svc:8000
             └─ /api/config/stream      → admin-svc:8000 (SSE push)

Admin PC ──► admin-svc:2648 (direct)
             ├─ /admin/                 → admin static UI
             ├─ /api/admin/*            → admin API (cookie auth)
             ├─ /api/admin/oauth/*      → Google OAuth start/callback
             ├─ /api/config             → public config
             └─ /health                 → "ok"
```

`admin-svc` talks to the other services over the compose network (`http://calendar-svc:8000`, `http://prayer-svc:8000`, `http://holidays-svc:8000`, `http://moe-svc:8000`) for admin previews/calendar list. Gateway resolves upstream names through Docker DNS every 10s, so recreating one service container does not require restarting the gateway.

## Deploy with Portainer

1. Push this repo to GitHub (already done: `aik288/marine-calendar`).
2. In Portainer: **Stacks → Add stack → Repository**.
   - Repository URL: `https://github.com/aik288/marine-calendar`
   - Compose path: `docker-compose.yml`
3. Add environment variables in Portainer (or copy `.env.example`):
   - `GATEWAY_PORT` (default `3862`) — host port for the tablet.
   - `ADMIN_PORT` (default `2648`) — host port for the admin UI / OAuth.
   - `ADMIN_PASSWORD` — password for `/admin/` (change it!).
   - `PUBLIC_BASE_URL` — public URL of the **admin** port, e.g. `http://192.168.1.50:2648`. **The Google OAuth redirect URI is `PUBLIC_BASE_URL` + `/api/admin/oauth/callback`.**
   - `CALENDAR_REFRESH_SECONDS` (default `300`) — how often `calendar-svc` re-fetches Google/ICS events for the current month and its neighbours in the background.
4. Deploy the stack. The first build installs Python deps (needs internet on the Docker host).
5. Open `http://<server-lan-ip>:2648/admin/` from your PC/phone to configure.

## Google Cloud setup (one time)

1. Create/select a project at <https://console.cloud.google.com/>.
2. **APIs & Services → Library** → enable **Google Calendar API**.
3. **OAuth consent screen**: External (or Internal if you use Workspace), add your own Google account as a **test user**.
4. **Credentials → Create credentials → OAuth client ID → Web application**.
   - Authorized redirect URI: `PUBLIC_BASE_URL` + `/api/admin/oauth/callback`.
   - **Google rejects raw IP addresses and non-public TLDs** (`localhost`/`*.local`/`192.168.x.x`) with *"Invalid Redirect: must end with a public top-level domain"*, and **requires `https://` for every host except `localhost`**. Use an HTTPS hostname that reaches the admin port (2648), for example:
     - **Tailscale (recommended if you already use it)**: on the server, enable HTTPS certificates in the Tailscale admin console (DNS → HTTPS Certificates), then expose **only the admin container** over HTTPS on your tailnet:
       ```bash
       tailscale serve --bg --https=10443 http://127.0.0.1:2648
       tailscale serve status
       ```
       Set `PUBLIC_BASE_URL=https://<machine>.<tailnet>.ts.net:10443`, add `https://<machine>.<tailnet>.ts.net:10443/api/admin/oauth/callback` to Google, and open the admin UI at `https://<machine>.<tailnet>.ts.net:10443/admin/` from a device on the tailnet. Only the admin panel is HTTPS/tailnet-only; the tablet keeps using plain `http://<lan-ip>:3862/`. Pick any high port that is not already listening on the server (check with `ss -ltn`), e.g. `10443` or `15443`; include that port in `PUBLIC_BASE_URL` and the Google redirect URI.
     - **Own domain + TLS reverse proxy** (Caddy/nginx with Let's Encrypt): `PUBLIC_BASE_URL=https://calendar.example.com`, redirect URI `https://calendar.example.com/api/admin/oauth/callback`.
     - **SSH tunnel**: `PUBLIC_BASE_URL=http://localhost:2648`, redirect URI `http://localhost:2648/api/admin/oauth/callback`, then `ssh -L 2648:localhost:2648 user@server` and open `http://localhost:2648/admin/`.
     - `nip.io`-style hostnames still need an HTTPS terminator in front; Google will not accept plain `http://...nip.io`.
   - (The exact redirect URI for the current `PUBLIC_BASE_URL` is shown in the admin UI under "Authorized redirect URI".)
5. In the admin UI → **Google Calendar**:
   - Paste Client ID + Client Secret → **Save credentials**.
   - Press **Connect Google account** → sign in → approve read-only Calendar access.
   - Press **Load calendars**, tick the calendars you want, **Save selection**.

## Admin UI (`http://<server-lan-ip>:2648/admin/`)

- **Modules** — toggle Google Calendar, Prayer Times, Public Holidays, MOE Academic Calendar.
- **Google Calendar** — credentials, OAuth connect, calendar selection. Each selected calendar can be set to **Event** (teal dot) or **Critical** (grey dot).
- **Subscription Calendars (ICS)** — add/remove public iCal URLs (they are fetched and expanded server-side, including recurring events). Each subscription is also marked **Event** (teal dot) or **Critical** (grey dot).
- **Prayer Times** — preview/refresh the scraped times.
- **Public Holidays** — URL and preview. Default (verified): `en.mv#holiday@group.v.calendar.google.com`
  (`https://calendar.google.com/calendar/ical/en.mv%23holiday@group.v.calendar.google.com/public/basic.ics`).
- **MOE Academic Calendar** — preview the parsed MOE academic events (term holidays, exam days and key academic dates; public holidays and whole-term "School Days" spans are excluded because public holidays come from Google's holiday calendar and term spans would mark every school day).
- **Display** — 24h clock, strike passed days, automatic night mode (on/off + night start / day start times in tablet local time), and theme override (Auto / Force light / Force dark).
- **Tablet control** — "Refresh tablet now" (forces fresh config + month data) and "Jump to month" (`YYYY-MM`).

Changes are written to `/data/config.json` and pushed instantly to connected tablets over SSE (`/api/config/stream`); if the tablet is offline, it picks them up on reconnect or its fallback config poll (30s). Monthly calendar data also polls every 5 minutes while the screen is visible.

## Tablet setup (Huawei MediaPad T3 10, AGS-W09)

Specs: 9.6" 800×1280 IPS, Android 7.0 / EMUI 5.1, Snapdragon 425, 2–3 GB RAM. The UI is designed for **800×1280 portrait** with old-WebView-safe CSS (no CSS grid/flex-gap/clamp/backdrop-filter).

1. Install **Fully Kiosk Browser** (recommended; motion-detection screen-off is the main power saver). Free fallback: Chrome → "Add to Home screen" fullscreen.
2. Fully Kiosk settings:
   - **Start URL**: `http://<server-lan-ip>:3862/`
   - Kiosk mode / lock task; hide status & navigation bars; keep screen orientation portrait.
   - **Screen off timer** after idle + **Motion detection** to wake on approach.
   - **Auto reload on idle / after network loss** enabled (if available).
   - Disable screensaver/webcam features you don't need.
3. Power notes: while the screen is on, the page keeps one lightweight SSE connection for instant config/admin commands (auto-reconnecting with backoff), a health check every 30 s, and a month-data poll every 5 minutes; fallback config polling runs every 30 s only if SSE is unavailable. All timers pause updates when the page is hidden. Month data is cached in `localStorage`, and the page uses no images or external network requests.

## Updating a single service

Because each component is its own container with its own image:

- **Portainer**: Containers → pick the service (e.g. `prayer-svc`) → **Recreate** (pull/rebuild); or Stacks → edit the stack and only that service is rebuilt if you change its code/requirements. The gateway picks up the new container via Docker DNS within ~10 s.
- **Compose CLI on the server**:
  ```bash
  docker compose up -d --build prayer-svc    # update just the prayer scraper
  docker compose logs -f prayer-svc
  ```
- The tablet keeps working if `prayer-svc` is down; only the Prayer Times popup shows an error.

## Local development

Python 3.12+ for the services (FastAPI):

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r calendar-svc/requirements.txt -r prayer-svc/requirements.txt \
            -r holidays-svc/requirements.txt -r admin-svc/requirements.txt
DATA_DIR=./local-data uvicorn --app-dir prayer-svc app:app --port 8001
DATA_DIR=./local-data uvicorn --app-dir holidays-svc app:app --port 8002
DATA_DIR=./local-data uvicorn --app-dir moe-svc app:app --port 8005
DATA_DIR=./local-data HOLIDAYS_SVC_URL=http://127.0.0.1:8002 MOE_SVC_URL=http://127.0.0.1:8005 \
  uvicorn --app-dir calendar-svc app:app --port 8003
DATA_DIR=./local-data ADMIN_PASSWORD=dev PUBLIC_BASE_URL=http://localhost:8004 \
  PRAYER_SVC_URL=http://127.0.0.1:8001 HOLIDAYS_SVC_URL=http://127.0.0.1:8002 \
  MOE_SVC_URL=http://127.0.0.1:8005 CALENDAR_SVC_URL=http://127.0.0.1:8003 \
  uvicorn --app-dir admin-svc app:app --port 8004
```

Serve `frontend-svc/` with any static server and proxy `/api/*`, `/health`, `/admin/` as in `gateway/nginx.conf`.

## API reference

- `GET /health` — gateway liveness (`ok`).
- `GET /api/config` — public: `{modules, display}` where `display` = `{time_24h, strike_passed_days, night_mode, night_start, night_end, theme_override, refresh_nonce, jump_month, jump_nonce}`.
- `GET /api/config/stream` — Server-Sent Events stream pushing `{type:"config", config:{...}}` immediately when admin config is saved, plus heartbeats.
- `GET /api/calendar/month?year=YYYY&month=M[&refresh=1]` —
  `{year, month, today, warnings[], strike_passed, hijri_range, days: [{date, day, weekday(0=Sun), hijri:{day,month,year,month_name,month_start}, events:[{title,time,all_day,color,location,critical}]}], agenda:[...], day_classes:{date: cssClasses}}`
  Events are pre-expanded per day (multi-day and recurring handled). `warnings` may include `google_not_connected`, `google_auth_error`, `google_calendar_error:<id>`, `subscription_error:<name>`. Month responses are served from `calendar-svc`'s in-memory cache (warmed for the current month and neighbours by a background poller every `CALENDAR_REFRESH_SECONDS`; a cache miss computes on demand and is then cached). `refresh=1` forces a fresh recompute (used by manual tablet refresh). The tablet also renders any cached month from `localStorage` immediately and refreshes it in the background.
- `GET /api/prayer/today[?refresh=1]` — `{source_date, gregorian, hijri, times:[{key,name,time}], stale, fetched_at}`.
- `GET /api/holidays?year=YYYY[&refresh=1]` — `{year, holidays:{YYYY-MM-DD: name}, stale, fetched_at}`.
- `GET /api/moe?year=YYYY[&refresh=1]` — `{year, events:[{start, end, title, title_dv, type}], source_url, stale, fetched_at}` (events overlapping the year; `type` is `Term Holidays`, `Exam Days` or `Other`; cached 24h in `/data/moe_cache.json` with stale fallback).
- Admin endpoints (cookie auth via `POST /api/admin/login`): see `admin-svc/app.py` header. OAuth: `GET /api/admin/oauth/start` → Google → `GET /api/admin/oauth/callback`.

## Notes & limitations

- **Hijri dates** are computed server-side with Umm al-Qura (`hijridate`); local moon-sighting calendars may differ by a day.
- **Prayer times** are scraped from the server-rendered HTML of fuvahmulah.gov.mv (today's times only). If the site changes its markup, update `prayer-svc/app.py` and rebuild only that container.
- **MOE academic calendar** is parsed from the `var processed = JSON.parse('...')` array embedded in `moe.gov.mv/en/academic-calendar`; public-holiday and whole-term School Days entries are excluded. If MOE changes its page structure, update `moe-svc/app.py` and rebuild only that container (the last good parse is served from cache meanwhile).
- **LAN HTTP only** by default; admin is protected by `ADMIN_PASSWORD`. Do not expose ports 3862/2648 to the internet without adding HTTPS (e.g. a TLS reverse proxy / Caddy).
- **No images** on the tablet UI (per design constraints); the only SVG is the small moon icon in the Prayer Times button, and all day-state marks (holiday dot, today circle, event box, strike) are CSS. Dhivehi text uses the bundled Faruma font (`frontend-svc/fonts/faruma.ttf`).
- Progress notes are kept in [`progress.log`](progress.log).
