(function () {
  "use strict";

  var MONTHS_EN = [
    "JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE",
    "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"
  ];
  var MONTHS_EN_TITLE = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  var MONTHS_SHORT = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
  ];
  var MONTHS_DV = [
    "ޖެނުއަރީ", "ފެބްރުއަރީ", "މާރިޗު", "އޭޕްރީލް", "މޭ", "ޖޫން",
    "ޖުލައި", "އޯގަސްޓް", "ސެޕްޓެމްބަރު", "އޮކްޓޯބަރު", "ނޮވެމްބަރު", "ޑިސެމްބަރު"
  ];
  var WEEKDAYS = [
    { dv: "އާދީއްތަ", en: "SUNDAY", full: "Sunday" },
    { dv: "ހޯމަ", en: "MONDAY", full: "Monday" },
    { dv: "އަންގާރަ", en: "TUESDAY", full: "Tuesday" },
    { dv: "ބުދަ", en: "WEDNESDAY", full: "Wednesday" },
    { dv: "ބުރާސްފަތި", en: "THURSDAY", full: "Thursday" },
    { dv: "ހުކުރު", en: "FRIDAY", full: "Friday" },
    { dv: "ހޮނިހިރު", en: "SATURDAY", full: "Saturday" }
  ];
  var HIJRI_MONTHS_AR = [
    "محرم", "صفر", "ربيع الأول", "ربيع الآخر", "جمادى الأولى", "جمادى الآخرة",
    "رجب", "شعبان", "رمضان", "شوال", "ذو القعدة", "ذو الحجة"
  ];
  var ARABIC_DIGITS = ["٠", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩"];
  var MOE_COLOR = "#98D07C";
  var MOE_COLOR_DARK = "#ADE39A";

  function defaultConfig() {
    return {
      modules: { google_calendar: true, prayer_times: true, holidays: true, moe_calendar: true },
      display: {
        time_24h: true,
        strike_passed_days: false,
        night_mode: true,
        night_start: "19:00",
        night_end: "06:00",
        theme_override: "auto",
        refresh_nonce: "",
        jump_month: "",
        jump_nonce: ""
      }
    };
  }

  var state = {
    config: defaultConfig(),
    year: null,
    month: null,
    monthData: null,
    monthLoadedAt: 0,
    holidays: {},
    holidayYear: null,
    holidayLoadedAt: 0,
    moe: [],
    moeYear: null,
    moeLoadedAt: 0,
    today: null,
    healthTimer: null,
    configPollTimer: null,
    dataPollTimer: null,
    sseConn: null,
    sseReconnectTimer: null,
    sseRetryDelay: 3000,
    prefetchedKey: null,
    rendering: false,
    modal: null,
    loadSeq: 0,
    suppressClickUntil: 0,
    clockTimer: null,
    monthAnimTimer: null,
    monthSnapTimer: null,
    isNight: null,
    lastRefreshNonce: null,
    lastJumpNonce: null
  };

  function $(id) { return document.getElementById(id); }

  function show(el, visible) {
    if (!el) return;
    if (visible) el.classList.remove("hidden");
    else el.classList.add("hidden");
  }

  function pad2(n) { return n < 10 ? "0" + n : "" + n; }

  function toArabicDigits(value) {
    return String(value).replace(/[0-9]/g, function (d) { return ARABIC_DIGITS[+d]; });
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function isoLocal(dt) {
    return dt.getFullYear() + "-" + pad2(dt.getMonth() + 1) + "-" + pad2(dt.getDate());
  }

  function storageGet(key) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function storageSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }

  function validTime(value, fallback) {
    return (typeof value === "string" && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)) ? value : fallback;
  }

  function mergeConfig(cfg) {
    var out = defaultConfig();
    if (cfg && cfg.modules) {
      out.modules.google_calendar = cfg.modules.google_calendar !== false;
      out.modules.prayer_times = cfg.modules.prayer_times !== false;
      out.modules.holidays = cfg.modules.holidays !== false;
      out.modules.moe_calendar = cfg.modules.moe_calendar !== false;
    }
    if (cfg && cfg.display) {
      out.display.time_24h = cfg.display.time_24h !== false;
      out.display.strike_passed_days = cfg.display.strike_passed_days === true;
      out.display.night_mode = cfg.display.night_mode !== false;
      out.display.night_start = validTime(cfg.display.night_start, "19:00");
      out.display.night_end = validTime(cfg.display.night_end, "06:00");
      var ov = String(cfg.display.theme_override || "auto").toLowerCase();
      out.display.theme_override = (ov === "light" || ov === "dark") ? ov : "auto";
      out.display.refresh_nonce = String(cfg.display.refresh_nonce || "");
      out.display.jump_month = String(cfg.display.jump_month || "");
      out.display.jump_nonce = String(cfg.display.jump_nonce || "");
    }
    return out;
  }

  function fetchJSON(url, timeoutMs) {
    timeoutMs = timeoutMs || 8000;
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (!done) { done = true; reject(new Error("timeout")); }
      }, timeoutMs);
      fetch(url, { credentials: "same-origin" }).then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
      }).then(function (data) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(data);
      }).catch(function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function fetchOk(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (!done) { done = true; reject(new Error("timeout")); }
      }, timeoutMs);
      fetch(url, { credentials: "same-origin" }).then(function (resp) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(resp.ok);
      }).catch(function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function closestClass(el, cls) {
    while (el && el !== document) {
      if (el.classList && el.classList.contains(cls)) return el;
      el = el.parentNode;
    }
    return null;
  }

  // ------------------------------------------------------------ offline banner

  function setBanner(message) {
    var el = $("offline-banner");
    if (message) {
      el.textContent = message;
      show(el, true);
    } else {
      show(el, false);
    }
  }

  function checkHealth() {
    if (navigator.onLine === false) {
      setBanner("No internet connection");
      return Promise.resolve(false);
    }
    return fetchOk("/health", 5000).then(function (ok) {
      if (ok) setBanner(null);
      else setBanner("Server unreachable — showing saved calendar");
      return ok;
    }).catch(function () {
      setBanner("Server unreachable — showing saved calendar");
      return false;
    });
  }

  function scheduleHealth() {
    if (state.healthTimer) clearInterval(state.healthTimer);
    state.healthTimer = setInterval(function () {
      if (document.visibilityState === "visible") checkHealth();
    }, 30000);
  }

  function modulesEqual(a, b) {
    if (!a || !b) return false;
    return a.google_calendar === b.google_calendar &&
      a.prayer_times === b.prayer_times &&
      a.holidays === b.holidays &&
      a.moe_calendar === b.moe_calendar;
  }

  function handleConfigUpdate(rawCfg) {
    var prev = state.config;
    var next = mergeConfig(rawCfg);
    var changed = JSON.stringify(prev) !== JSON.stringify(next);
    state.config = next;
    if (changed) storageSet("mc:config", next);
    var modsChanged = !modulesEqual(prev.modules, next.modules);
    if (modsChanged) {
      state.holidays = {};
      state.holidayYear = null;
      state.holidayLoadedAt = 0;
      state.moe = [];
      state.moeYear = null;
      state.moeLoadedAt = 0;
      state.prefetchedKey = null;
    }
    if (changed) {
      syncTheme();
      applyModules();
    }
    var handled = applyRemoteCommands(next);
    if (changed || handled) render();
    if (modsChanged && !handled && state.year && state.month) {
      loadMonth(state.year, state.month);
    }
  }

  function scheduleSseReconnect() {
    if (state.sseReconnectTimer || typeof EventSource === "undefined") return;
    var delay = state.sseRetryDelay || 3000;
    state.sseReconnectTimer = setTimeout(function () {
      state.sseReconnectTimer = null;
      connectConfigSSE();
    }, delay);
    state.sseRetryDelay = Math.min(delay * 2, 30000);
  }

  function connectConfigSSE() {
    if (state.sseConn) return;
    if (typeof EventSource === "undefined") return;
    if (state.sseReconnectTimer) {
      clearTimeout(state.sseReconnectTimer);
      state.sseReconnectTimer = null;
    }
    var es;
    try {
      es = new EventSource("/api/config/stream");
    } catch (e) {
      scheduleSseReconnect();
      return;
    }
    state.sseConn = es;
    es.onopen = function () {
      state.sseRetryDelay = 3000;
    };
    es.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (msg && msg.type === "config" && msg.config) {
          handleConfigUpdate(msg.config);
        }
      } catch (e) { /* ignore parse errors */ }
    };
    es.onerror = function () {
      if (state.sseConn === es) {
        try { es.close(); } catch (e) { /* ignore */ }
        state.sseConn = null;
      }
      // Fall back to a one-off poll now, then keep retrying SSE with backoff.
      loadConfig();
      scheduleSseReconnect();
    };
  }

  function scheduleConfigPoll() {
    // SSE is primary; this is fallback only (every 30s while disconnected)
    if (state.configPollTimer) clearInterval(state.configPollTimer);
    state.configPollTimer = setInterval(function () {
      if (document.visibilityState !== "visible") return;
      if (!state.sseConn) loadConfig(); // only poll if SSE not connected
    }, 30000);
  }

  function scheduleDataPoll() {
    if (state.dataPollTimer) clearInterval(state.dataPollTimer);
    state.dataPollTimer = setInterval(function () {
      if (document.visibilityState !== "visible") return;
      if (state.year && state.month) loadMonth(state.year, state.month);
    }, 300000);
  }

  // ------------------------------------------------------------ clock + theme

  function parseMinutes(hhmm) {
    var parts = String(hhmm || "").split(":");
    var h = parseInt(parts[0], 10);
    var m = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(m)) return 0;
    return h * 60 + m;
  }

  function isNightNow() {
    var d = (state.config && state.config.display) || {};
    if (d.theme_override === "dark") return true;
    if (d.theme_override === "light") return false;
    if (d.night_mode === false) return false;
    var start = parseMinutes(d.night_start || "19:00");
    var end = parseMinutes(d.night_end || "06:00");
    if (start === end) return false;
    var now = new Date();
    var mins = now.getHours() * 60 + now.getMinutes();
    if (start < end) return mins >= start && mins < end;
    return mins >= start || mins < end;
  }

  function syncTheme() {
    var night = isNightNow();
    if (night === state.isNight) return false;
    state.isNight = night;
    var root = document.documentElement;
    if (night) root.classList.add("theme-dark");
    else root.classList.remove("theme-dark");
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", night ? "#15171C" : "#ffffff");
    return true;
  }

  function adjustEventColor(color) {
    if (!state.isNight) return color || "#5BB8BD";
    if (!color || color.charAt(0) !== "#" || color.length !== 7) return color || "#8FD3D6";
    var r = parseInt(color.substr(1, 2), 16);
    var g = parseInt(color.substr(3, 2), 16);
    var b = parseInt(color.substr(5, 2), 16);
    if (isNaN(r) || isNaN(g) || isNaN(b)) return color;
    var lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (lum >= 0.42) return color;
    function lighten(c) { return Math.round(c + (255 - c) * 0.55); }
    function hex(c) { var h = c.toString(16); return h.length < 2 ? "0" + h : h; }
    return "#" + hex(lighten(r)) + hex(lighten(g)) + hex(lighten(b));
  }

  function updateClock() {
    var el = $("clock");
    if (el) {
      var now = new Date();
      var h = now.getHours();
      var m = pad2(now.getMinutes());
      var use24 = !(state.config && state.config.display && state.config.display.time_24h === false);
      var text;
      if (use24) {
        text = pad2(h) + ":" + m;
      } else {
        var suffix = h >= 12 ? "PM" : "AM";
        var h12 = h % 12;
        if (h12 === 0) h12 = 12;
        text = h12 + ":" + m + " " + suffix;
      }
      el.textContent = text;
    }
    if (syncTheme() && state.monthData) {
      render();
    }
  }

  function scheduleClock() {
    if (state.clockTimer) clearTimeout(state.clockTimer);
    var now = new Date();
    var delay = 60000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 100;
    state.clockTimer = setTimeout(function () {
      updateClock();
      scheduleClock();
    }, delay);
  }

  // ------------------------------------------------------------ weekdays

  function buildWeekdays() {
    var nav = $("weekdays");
    nav.innerHTML = "";
    WEEKDAYS.forEach(function (w, idx) {
      var cell = document.createElement("div");
      cell.className = "weekday" + (idx === 5 || idx === 6 ? " weekend" : "");
      var dv = document.createElement("span");
      dv.className = "dv";
      dv.setAttribute("lang", "dv");
      dv.setAttribute("dir", "rtl");
      dv.textContent = w.dv;
      var en = document.createElement("span");
      en.className = "en";
      en.textContent = w.en;
      cell.appendChild(dv);
      cell.appendChild(en);
      nav.appendChild(cell);
    });
  }

  // ------------------------------------------------------------ data loading

  function applyMonthData(data) {
    state.year = data.year;
    state.month = data.month;
    state.monthData = data;
    state.monthLoadedAt = Date.now();
    if (data.today) {
      state.today = data.today;
      storageSet("mc:today", data.today);
    }
    if (state.holidayYear !== data.year) {
      state.holidays = {};
      state.holidayYear = null;
      state.holidayLoadedAt = 0;
    }
    if (state.moeYear !== data.year) {
      state.moe = [];
      state.moeYear = null;
      state.moeLoadedAt = 0;
    }
    storageSet("mc:month:" + data.year + "-" + pad2(data.month), data);
  }

  function buildFallbackMonth(year, month) {
    var count = new Date(year, month, 0).getDate();
    var days = [];
    var todayLocal = isoLocal(new Date());
    for (var d = 1; d <= count; d++) {
      var dt = new Date(year, month - 1, d);
      days.push({ date: isoLocal(dt), day: d, weekday: dt.getDay(), hijri: null, events: [] });
    }
    applyMonthData({
      year: year,
      month: month,
      today: state.today || todayLocal,
      days: days,
      warnings: ["offline"]
    });
  }

  function applyCachedHolidays(year) {
    var hc = storageGet("mc:holidays:" + year);
    if (hc && hc.holidays) {
      state.holidays = hc.holidays;
      state.holidayYear = year;
      // Cached copy is only for instant paint; network refresh still needed.
      state.holidayLoadedAt = 0;
    }
  }

  function applyCachedMoe(year) {
    var mc = storageGet("mc:moe:" + year);
    if (mc && mc.events) {
      state.moe = mc.events;
      state.moeYear = year;
      state.moeLoadedAt = 0;
    }
  }

  function prefetchMonth(y, m) {
    if (navigator.onLine === false) return;
    var key = "mc:month:" + y + "-" + pad2(m);
    fetchJSON("/api/calendar/month?year=" + y + "&month=" + m, 15000).then(function (data) {
      if (data && data.days) storageSet(key, data);
    }).catch(function () { /* ignore */ });
  }

  function prefetchNeighbors(y, m) {
    var prevM = m - 1;
    var prevY = y;
    if (prevM < 1) { prevM = 12; prevY--; }
    var nextM = m + 1;
    var nextY = y;
    if (nextM > 12) { nextM = 1; nextY++; }
    prefetchMonth(prevY, prevM);
    prefetchMonth(nextY, nextM);
  }

  function loadMonth(year, month, swipeDir, force) {
    var now = new Date();
    var ty = year || now.getFullYear();
    var tm = month || (now.getMonth() + 1);
    var url = "/api/calendar/month?year=" + ty + "&month=" + tm + (force ? "&refresh=1" : "");
    var seq = ++state.loadSeq;
    var cached = force ? null : storageGet("mc:month:" + ty + "-" + pad2(tm));
    var didShow = false;

    // Show the saved copy immediately (keeps swiping snappy); refresh in background.
    if (cached && cached.days) {
      applyMonthData(cached);
      applyCachedHolidays(ty);
      applyCachedMoe(ty);
      render();
      didShow = true;
      animateMonth(swipeDir);
    }

    return fetchJSON(url, 10000).then(function (data) {
      if (seq !== state.loadSeq) return data;
      applyMonthData(data);
      if (navigator.onLine !== false) setBanner(null);
      loadHolidays(data.year);
      loadMoe(data.year);
      render();
      if (!didShow) animateMonth(swipeDir);
      var monthKey = data.year + "-" + data.month;
      if (state.prefetchedKey !== monthKey) {
        state.prefetchedKey = monthKey;
        prefetchNeighbors(data.year, data.month);
      }
      return data;
    }).catch(function () {
      if (seq !== state.loadSeq) return;
      if (cached && cached.days) {
        checkHealth();
        return;
      }
      var cachedNow = storageGet("mc:month:" + ty + "-" + pad2(tm));
      if (cachedNow && cachedNow.days) {
        applyMonthData(cachedNow);
        applyCachedHolidays(ty);
        applyCachedMoe(ty);
        render();
        animateMonth(swipeDir);
      } else if (!state.monthData) {
        buildFallbackMonth(ty, tm);
        render();
        animateMonth(swipeDir);
      }
      checkHealth();
    });
  }

  function applyRemoteCommands(nextCfg) {
    var next = (nextCfg && nextCfg.display) || {};
    var handled = false;

    var jumpNonce = String(next.jump_nonce || "");
    var jumpMonth = String(next.jump_month || "");
    var lastJump = String(state.lastJumpNonce || storageGet("mc:jump_nonce") || "");
    if (jumpNonce && jumpNonce !== lastJump) {
      state.lastJumpNonce = jumpNonce;
      storageSet("mc:jump_nonce", jumpNonce);
      var m = /^([0-9]{4})-([0-9]{2})$/.exec(jumpMonth);
      if (m) {
        var y = parseInt(m[1], 10);
        var mo = parseInt(m[2], 10);
        if (y >= 1900 && y <= 2200 && mo >= 1 && mo <= 12) {
          loadMonth(y, mo);
          handled = true;
        }
      }
    } else if (jumpNonce && !state.lastJumpNonce) {
      state.lastJumpNonce = jumpNonce;
    }

    var refreshNonce = String(next.refresh_nonce || "");
    var lastRefresh = String(state.lastRefreshNonce || storageGet("mc:refresh_nonce") || "");
    if (refreshNonce && refreshNonce !== lastRefresh) {
      state.lastRefreshNonce = refreshNonce;
      storageSet("mc:refresh_nonce", refreshNonce);
      refreshAll();
      handled = true;
    } else if (refreshNonce && !state.lastRefreshNonce) {
      state.lastRefreshNonce = refreshNonce;
    }

    return handled;
  }

  function loadConfig(force) {
    if (state.sseConn && !force) return Promise.resolve();
    return fetchJSON("/api/config", 6000).then(function (cfg) {
      handleConfigUpdate(cfg);
      return state.config;
    }).catch(function () {
      var cached = storageGet("mc:config");
      if (cached) {
        state.config = mergeConfig(cached);
        syncTheme();
        applyModules();
        render();
      }
    });
  }

  function refreshAll() {
    var clock = $("clock");
    if (clock) clock.classList.add("clock-refreshing");
    // Clear cached data, keeping nonce markers so commands do not re-trigger.
    try {
      var removeKeys = [];
      for (var i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (key && key.indexOf("mc:") === 0 &&
            key !== "mc:refresh_nonce" && key !== "mc:jump_nonce") {
          removeKeys.push(key);
        }
      }
      removeKeys.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) { /* ignore */ }
    state.holidays = {};
    state.holidayYear = null;
    state.holidayLoadedAt = 0;
    state.moe = [];
    state.moeYear = null;
    state.moeLoadedAt = 0;
    state.today = null;
    state.prefetchedKey = null;
    // Fetch fresh config even when SSE is connected, and force fresh month data.
    loadConfig(true);
    if (state.year && state.month) {
      loadMonth(state.year, state.month, 0, true);
    } else {
      loadMonth(null, null, 0, true);
    }
    // Also reload prayer if modal is open
    if (state.modal === "prayer") openPrayerModal();
    setTimeout(function () {
      if (clock) clock.classList.remove("clock-refreshing");
    }, 1600);
  }

  function loadHolidays(year) {
    if (!state.config.modules.holidays) {
      state.holidays = {};
      state.holidayYear = year;
      state.holidayLoadedAt = Date.now();
      return;
    }
    if (state.holidayYear === year && state.holidayLoadedAt &&
        Date.now() - state.holidayLoadedAt < 300000) {
      return;
    }
    fetchJSON("/api/holidays?year=" + year, 8000).then(function (data) {
      if (state.year !== year) return;
      state.holidays = (data && data.holidays) || {};
      state.holidayYear = year;
      state.holidayLoadedAt = Date.now();
      storageSet("mc:holidays:" + year, { holidays: state.holidays });
      render();
    }).catch(function () {
      if (state.year !== year) return;
      var cached = storageGet("mc:holidays:" + year);
      if (cached && cached.holidays) {
        state.holidays = cached.holidays;
        state.holidayYear = year;
        state.holidayLoadedAt = 0;
        render();
      }
    });
  }

  function loadMoe(year) {
    if (!state.config.modules.moe_calendar) {
      state.moe = [];
      state.moeYear = year;
      state.moeLoadedAt = Date.now();
      return;
    }
    if (state.moeYear === year && state.moeLoadedAt &&
        Date.now() - state.moeLoadedAt < 300000) {
      return;
    }
    fetchJSON("/api/moe?year=" + year, 10000).then(function (data) {
      if (state.year !== year) return;
      state.moe = (data && data.events) || [];
      state.moeYear = year;
      state.moeLoadedAt = Date.now();
      storageSet("mc:moe:" + year, { events: state.moe });
      render();
    }).catch(function () {
      if (state.year !== year) return;
      var cached = storageGet("mc:moe:" + year);
      if (cached && cached.events) {
        state.moe = cached.events;
        state.moeYear = year;
        state.moeLoadedAt = 0;
        render();
      } else {
        state.moe = [];
        state.moeYear = null;
        state.moeLoadedAt = 0;
      }
    });
  }

  function moeEventsForDate(dateStr) {
    if (!state.config.modules.moe_calendar) return [];
    var out = [];
    var list = state.moe || [];
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (ev && ev.start && ev.end && ev.start <= dateStr && dateStr <= ev.end) out.push(ev);
    }
    return out;
  }

  var motionEls = null;

  function cacheMotionElements() {
    motionEls = [
      document.querySelector(".title-block"),
      $("grid"),
      document.querySelector(".bottom-bar")
    ].filter(Boolean);
  }

  function setMonthMotion(offsetPx, opacity) {
    if (!motionEls) cacheMotionElements();
    var t = "translate3d(0," + offsetPx.toFixed(2) + "px,0)";
    for (var i = 0; i < motionEls.length; i++) {
      var el = motionEls[i];
      el.style.webkitTransform = t;
      el.style.transform = t;
      el.style.opacity = String(opacity);
    }
  }

  function clearMonthMotion() {
    if (!motionEls) return;
    for (var i = 0; i < motionEls.length; i++) {
      var el = motionEls[i];
      el.style.webkitTransform = "";
      el.style.transform = "";
      el.style.opacity = "";
    }
  }

  function stopMonthAnimation() {
    var body = document.body;
    if (state.monthAnimTimer) {
      clearTimeout(state.monthAnimTimer);
      state.monthAnimTimer = null;
    }
    if (state.monthSnapTimer) {
      clearTimeout(state.monthSnapTimer);
      state.monthSnapTimer = null;
    }
    body.classList.remove("month-swipe-up");
    body.classList.remove("month-swipe-down");
    body.classList.remove("month-snap-back");
    body.classList.remove("month-dragging");
  }

  function animateMonth(direction) {
    if (!direction) return;
    var body = document.body;
    stopMonthAnimation();
    clearMonthMotion();
    // Force a reflow so the animation restarts even on rapid swipes.
    void body.offsetWidth;
    body.classList.add(direction > 0 ? "month-swipe-up" : "month-swipe-down");
    state.monthAnimTimer = setTimeout(function () {
      body.classList.remove("month-swipe-up");
      body.classList.remove("month-swipe-down");
      state.monthAnimTimer = null;
    }, 360);
  }

  function applyMonthDrag(dy) {
    var max = (window.innerHeight || 1280) * 0.16;
    var moved = dy * 0.62;
    if (moved > max) moved = max;
    if (moved < -max) moved = -max;
    var opacity = 1 - Math.min(Math.abs(moved) / (max * 4), 0.18);
    setMonthMotion(moved, opacity);
  }

  function snapBackMonthDrag() {
    var body = document.body;
    body.classList.remove("month-dragging");
    body.classList.add("month-snap-back");
    void body.offsetWidth;
    setMonthMotion(0, 1);
    if (state.monthSnapTimer) clearTimeout(state.monthSnapTimer);
    state.monthSnapTimer = setTimeout(function () {
      body.classList.remove("month-snap-back");
      state.monthSnapTimer = null;
      clearMonthMotion();
    }, 260);
  }

  function changeMonth(delta) {
    if (!state.year || !state.month) return;
    var y = state.year;
    var m = state.month + delta;
    if (m < 1) { m = 12; y--; }
    if (m > 12) { m = 1; y++; }
    loadMonth(y, m, delta > 0 ? 1 : -1);
  }

  // ------------------------------------------------------------ rendering

  function applyModules() {
    var mods = state.config.modules;
    var btn = $("prayer-btn");
    var footer = btn ? btn.parentNode : null;
    if (mods.prayer_times) {
      show(footer, true);
    } else {
      show(footer, false);
      if (state.modal === "prayer") closeAllModals();
    }
  }

  function render() {
    if (state.rendering) return;
    state.rendering = true;
    try {
      updateClock();
      if (!state.monthData) return;
      var data = state.monthData;
      $("month-en").textContent = MONTHS_EN[data.month - 1];
      $("month-dv-name").textContent = MONTHS_DV[data.month - 1];
      $("month-year").textContent = data.year;
      $("hijri-range").textContent = data.hijri_range || "";

      renderGrid(data);
      renderHolidayList(data);
      applyModules();
    } finally {
      state.rendering = false;
    }
  }

  function appendDot(cls) {
    return '<i class="cal-dot ' + cls + '" aria-hidden="true"></i>';
  }

  function renderGrid(data) {
    var grid = $("grid");
    var days = data.days || [];
    if (!days.length) return;

    var cells = [];
    var i;
    var lead = days[0].weekday;
    for (i = 0; i < lead; i++) cells.push(null);
    for (i = 0; i < days.length; i++) cells.push(days[i]);
    while (cells.length % 7 !== 0) cells.push(null);

    var dayClasses = data.day_classes || {};
    var today = state.today;
    var strikeOn = state.config.display && state.config.display.strike_passed_days === true;
    var mods = state.config.modules || {};
    var holidayOn = !!mods.holidays;
    var googleOn = !!mods.google_calendar;

    var html = [];
    for (var r = 0; r < cells.length / 7; r++) {
      html.push('<div class="week-row">');
      for (var c = 0; c < 7; c++) {
        var day = cells[r * 7 + c];
        if (!day) {
          html.push('<div class="day-cell empty"></div>');
          continue;
        }
        var moeEvents = moeEventsForDate(day.date);
        var events = googleOn ? (day.events || []) : [];
        var hasHoliday = holidayOn && !!(state.holidays && state.holidays[day.date]);

        var cls = dayClasses[day.date];
        if (!cls) {
          cls = "day-cell";
          var weekend = day.weekday === 5 || day.weekday === 6;
          if (weekend) cls += " weekend";
          if (today && day.date === today) cls += " today";
          else if (today && day.date < today) { cls += " passed"; if (strikeOn) cls += " strike"; }
          if (hasHoliday) cls += " has-holiday";
          if (moeEvents.length) cls += " has-moe";
        }

        html.push('<div class="', cls, '" data-date="', day.date, '">');

        // day-note
        if (events.length) {
          var ev0 = events[0];
          html.push('<div class="day-note" style="color:', adjustEventColor(ev0.color || "#5BB8BD"), '">',
            escapeHtml(ev0.title || ""), (events.length > 1 ? " +" + (events.length - 1) : ""), '</div>');
        } else {
          html.push('<div class="day-note"></div>');
        }

        // day-num
        html.push('<div class="day-main"><div class="day-stack"><span class="day-num">', pad2(day.day), '</span></div></div>');

        // hijri-line with dots inline
        html.push('<div class="hijri-line">');
        if (day.hijri) {
          var hcls = "hijri";
          var htext;
          if (day.hijri.month_start) {
            hcls += " hijri-month";
            htext = day.hijri.month_name;
          } else {
            htext = toArabicDigits(day.hijri.day);
          }
          html.push('<span class="', hcls, '" lang="ar" dir="ltr">', htext, '</span>');
        } else {
          html.push('<span class="hijri"></span>');
        }

        // dots (indicators only)
        html.push('<span class="day-dots">');
        var hasNormalEvent = false, hasCriticalEvent = false;
        for (i = 0; i < events.length; i++) {
          if (events[i].critical) hasCriticalEvent = true;
          else hasNormalEvent = true;
        }
        if (hasHoliday) html.push(appendDot("dot-holiday"));
        if (hasNormalEvent) html.push(appendDot("dot-event"));
        if (hasCriticalEvent) html.push(appendDot("dot-critical"));
        if (moeEvents.length) html.push(appendDot("dot-moe"));
        html.push('</span></div>'); // close day-dots, hijri-line

        html.push('</div>'); // close day-cell
      }
      html.push('</div>'); // close week-row
    }
    grid.innerHTML = html.join("");
  }

  function calendarEventKey(ev) {
    return (ev.critical ? "critical" : "event") + "|" + (ev.title || "") + "|" +
      (ev.time || "") + "|" + (ev.location || "");
  }

  function normalizeAgendaName(name) {
    return String(name || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function isoToDayNumber(iso) {
    var p = String(iso || "").split("-");
    if (p.length !== 3) return NaN;
    return Math.floor(Date.UTC(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10)) / 86400000);
  }

  function mergeNamedRanges(items, toDay) {
    var list = items.slice().sort(function (a, b) {
      var an = normalizeAgendaName(a.name), bn = normalizeAgendaName(b.name);
      if (an !== bn) return an < bn ? -1 : 1;
      if (a.start !== b.start) return a.start < b.start ? -1 : 1;
      if (a.end !== b.end) return a.end < b.end ? -1 : 1;
      return 0;
    });
    var out = [];
    list.forEach(function (it) {
      var last = out.length ? out[out.length - 1] : null;
      if (last && normalizeAgendaName(last.name) === normalizeAgendaName(it.name) &&
          toDay(it.start) <= toDay(last.end) + 1) {
        if (toDay(it.end) > toDay(last.end)) last.end = it.end;
      } else {
        out.push({ start: it.start, end: it.end, name: it.name, type: it.type, order: it.order });
      }
    });
    return out;
  }

  function buildMonthAgenda(data) {
    var entries = [];
    var prefix = data.year + "-" + pad2(data.month) + "-";
    var daysInMonth = (data.days && data.days.length) ? data.days.length : new Date(data.year, data.month, 0).getDate();
    var monthStart = prefix + "01";
    var monthEnd = prefix + pad2(daysInMonth);

    if (state.config.modules.holidays) {
      var holidays = state.holidays || {};
      var dayHols = [];
      Object.keys(holidays).forEach(function (d) {
        if (d.indexOf(prefix) !== 0) return;
        var day = parseInt(d.slice(prefix.length), 10);
        if (isNaN(day)) return;
        dayHols.push({ day: day, name: holidays[d] });
      });
      dayHols.sort(function (a, b) { return a.day - b.day; });
      var hgroups = [];
      dayHols.forEach(function (e) {
        var last = hgroups.length ? hgroups[hgroups.length - 1] : null;
        if (last && last.name === e.name && e.day === last.end + 1) {
          last.end = e.day;
        } else {
          hgroups.push({ start: e.day, end: e.day, name: e.name, type: "holiday", order: 0 });
        }
      });
      entries = entries.concat(hgroups);
    }

    if (state.config.modules.moe_calendar) {
      var moeItems = [];
      (state.moe || []).forEach(function (ev) {
        if (!ev || !ev.start || !ev.end) return;
        if (ev.end < monthStart || ev.start > monthEnd) return;
        var ms = ev.start < monthStart ? monthStart : ev.start;
        var me = ev.end > monthEnd ? monthEnd : ev.end;
        if (me < ms) return;
        moeItems.push({ start: ms, end: me, name: ev.title || "Academic event", type: "moe", order: 1 });
      });
      moeItems = mergeNamedRanges(moeItems, isoToDayNumber);
      moeItems.forEach(function (it) {
        var startDay = parseInt(it.start.slice(8, 10), 10);
        var endDay = parseInt(it.end.slice(8, 10), 10);
        if (isNaN(startDay) || isNaN(endDay) || endDay < startDay) return;
        entries.push({ start: startDay, end: endDay, name: it.name, type: "moe", order: 1 });
      });
    }

    if (state.config.modules.google_calendar) {
      var days = data.days || [];
      var open = {};
      var groups = [];
      days.forEach(function (dayObj) {
        var day = dayObj.day;
        var seen = {};
        var evs = dayObj.events || [];
        for (var i = 0; i < evs.length; i++) {
          var ev = evs[i];
          if (!ev.critical) continue;
          var key = calendarEventKey(ev);
          if (seen[key]) continue;
          seen[key] = true;
          var g = open[key];
          if (g && g.end === day - 1) {
            g.end = day;
          } else {
            g = {
              start: day,
              end: day,
              name: ev.title || "(untitled)",
              type: "critical",
              order: 2
            };
            open[key] = g;
            groups.push(g);
          }
        }
        Object.keys(open).forEach(function (k) {
          if (!seen[k]) delete open[k];
        });
      });
      groups = mergeNamedRanges(groups, function (n) { return n; });
      entries = entries.concat(groups);
    }

    entries.sort(function (a, b) {
      if (a.start !== b.start) return a.start - b.start;
      if (a.order !== b.order) return a.order - b.order;
      if (a.end !== b.end) return a.end - b.end;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });
    return entries;
  }

  function renderHolidayList(data) {
    var el = $("holiday-list");
    if (!el) return;
    el.innerHTML = "";
    var mods = state.config.modules;
    if (!mods.holidays && !mods.google_calendar && !mods.moe_calendar) {
      show(el, false);
      return;
    }
    show(el, true);
    var entries = data.agenda || (data.agenda === undefined ? buildMonthAgenda(data) : []);

    if (!entries.length) {
      var empty = document.createElement("div");
      empty.className = "holiday-empty";
      empty.textContent = "No holidays or key events this month";
      el.appendChild(empty);
      return;
    }

    var mon = MONTHS_SHORT[data.month - 1];
    var html = [];
    entries.forEach(function (g) {
      html.push('<span class="holiday-entry">');
      html.push('<i class="hdot dot-' + g.type + '" aria-hidden="true"></i>');
      html.push('<b>', (g.start === g.end ? pad2(g.start) : pad2(g.start) + "\u2013" + pad2(g.end)), ' ', mon, '</b>');
      html.push('<span>', escapeHtml(g.name), '</span>');
      html.push('</span>');
    });
    el.innerHTML = html.join("");
  }

  // ------------------------------------------------------------ modals

  function closeAllModals() {
    show($("day-modal"), false);
    show($("prayer-modal"), false);
    state.modal = null;
  }

  function appendModalEvent(body, titleText, timeText, locText, color) {
    var item = document.createElement("div");
    item.className = "event-item";

    var bar = document.createElement("span");
    bar.className = "event-bar";
    bar.style.background = color;

    var time = document.createElement("span");
    time.className = "event-time";
    time.textContent = timeText;

    var wrap = document.createElement("div");
    wrap.className = "event-body";
    var title = document.createElement("div");
    title.className = "event-title";
    title.textContent = titleText;
    wrap.appendChild(title);
    if (locText) {
      var loc = document.createElement("div");
      loc.className = "event-loc";
      loc.textContent = locText;
      wrap.appendChild(loc);
    }

    item.appendChild(bar);
    item.appendChild(time);
    item.appendChild(wrap);
    body.appendChild(item);
  }

  function openDayModal(dateStr) {
    var data = state.monthData;
    if (!data) return;
    var day = null;
    var i;
    for (i = 0; i < data.days.length; i++) {
      if (data.days[i].date === dateStr) { day = data.days[i]; break; }
    }
    if (!day) return;

    $("modal-date").textContent =
      WEEKDAYS[day.weekday].full + ", " + day.day + " " + MONTHS_EN_TITLE[data.month - 1] + " " + data.year;

    if (day.hijri) {
      $("modal-hijri").textContent =
        toArabicDigits(day.hijri.day) + " " + day.hijri.month_name + " " + toArabicDigits(day.hijri.year) + " هـ";
      $("modal-hijri").style.display = "";
    } else {
      $("modal-hijri").textContent = "";
      $("modal-hijri").style.display = "none";
    }

    var body = $("modal-body");
    body.innerHTML = "";

    var holidayName = state.config.modules.holidays ? (state.holidays[day.date] || "") : "";
    if (holidayName) {
      var chip = document.createElement("div");
      chip.className = "modal-holiday";
      chip.textContent = holidayName;
      body.appendChild(chip);
    }

    var events = state.config.modules.google_calendar ? (day.events || []) : [];
    var moeEvents = moeEventsForDate(day.date);
    if (!events.length && !moeEvents.length && !holidayName) {
      var empty = document.createElement("div");
      empty.className = "modal-empty";
      empty.textContent = "No events on this day.";
      body.appendChild(empty);
    } else {
      events.forEach(function (ev) {
        appendModalEvent(body, ev.title || "(untitled)", ev.time || "", ev.location || "",
          adjustEventColor(ev.color || "#5BB8BD"));
      });
      moeEvents.forEach(function (ev) {
        var chip = document.createElement("div");
        chip.className = "modal-holiday";
        chip.style.background = (state.isNight ? "rgba(173, 227, 154, 0.22)" : "rgba(152, 208, 124, 0.18)");
        chip.style.color = state.isNight ? "#ADE39A" : "#98D07C";
        chip.textContent = ev.title || "Academic event";
        body.appendChild(chip);
      });
    }

    state.modal = "day";
    show($("day-modal"), true);
  }

  function renderPrayer(data, fromCache) {
    $("prayer-sub").textContent = [data.gregorian, data.hijri].filter(Boolean).join(" · ");
    var body = $("prayer-body");
    body.innerHTML = "";
    var times = data.times || [];
    if (!times.length) {
      var empty = document.createElement("div");
      empty.className = "modal-empty";
      empty.textContent = "Prayer times unavailable right now.";
      body.appendChild(empty);
      return;
    }
    times.forEach(function (t) {
      var row = document.createElement("div");
      row.className = "prayer-row";
      var name = document.createElement("span");
      name.className = "prayer-name";
      name.textContent = t.name;
      var time = document.createElement("span");
      time.className = "prayer-time";
      time.textContent = t.time;
      row.appendChild(name);
      row.appendChild(time);
      body.appendChild(row);
    });
    if (data.stale || fromCache) {
      var st = document.createElement("div");
      st.className = "prayer-stale";
      st.textContent = "Showing saved times (live refresh failed).";
      body.appendChild(st);
    }
  }

  function openPrayerModal() {
    if (!state.config.modules.prayer_times) return;
    state.modal = "prayer";
    $("prayer-sub").textContent = "";
    var body = $("prayer-body");
    body.innerHTML = "";
    var loading = document.createElement("div");
    loading.className = "modal-empty";
    loading.textContent = "Loading…";
    body.appendChild(loading);
    show($("prayer-modal"), true);

    fetchJSON("/api/prayer/today", 12000).then(function (data) {
      storageSet("mc:prayer", data);
      renderPrayer(data, false);
    }).catch(function () {
      var cached = storageGet("mc:prayer");
      if (cached) {
        renderPrayer(cached, true);
      } else {
        body.innerHTML = "";
        var err = document.createElement("div");
        err.className = "modal-empty";
        err.textContent = "Prayer times unavailable right now.";
        body.appendChild(err);
      }
      checkHealth();
    });
  }

  // ------------------------------------------------------------ events

  function bindEvents() {
    $("grid").addEventListener("click", function (ev) {
      if (Date.now() < state.suppressClickUntil) return;
      var cell = closestClass(ev.target, "day-cell");
      if (!cell || cell.classList.contains("empty")) return;
      var dateStr = cell.getAttribute("data-date");
      if (dateStr) openDayModal(dateStr);
    });

    $("prayer-btn").addEventListener("click", function () {
      openPrayerModal();
    });

    // Hold clock for 5 seconds to refresh (avoids accidental taps / UI clutter)
    (function () {
      var timer = null;
      var startX = 0, startY = 0;
      var clock = $("clock");
      if (!clock) return;
      function clear() {
        if (timer) { clearTimeout(timer); timer = null; }
      }
      clock.addEventListener("touchstart", function (ev) {
        if (!ev.touches || !ev.touches.length) return;
        clear();
        startX = ev.touches[0].clientX;
        startY = ev.touches[0].clientY;
        timer = setTimeout(function () {
          timer = null;
          clock.classList.add("clock-refreshing");
          refreshAll();
          setTimeout(function () { clock.classList.remove("clock-refreshing"); }, 1600);
        }, 5000);
      }, false);
      clock.addEventListener("touchmove", function (ev) {
        if (!timer || !ev.touches || !ev.touches.length) return;
        var dx = Math.abs(ev.touches[0].clientX - startX);
        var dy = Math.abs(ev.touches[0].clientY - startY);
        if (dx > 10 || dy > 10) clear();
      }, false);
      clock.addEventListener("touchend", clear, false);
      clock.addEventListener("touchcancel", clear, false);
      // Mouse fallback for desktop testing
      clock.addEventListener("mousedown", function () {
        clear();
        timer = setTimeout(function () { timer = null; refreshAll(); }, 5000);
      });
      clock.addEventListener("mouseup", clear);
      clock.addEventListener("mouseleave", clear);
    })();

    document.addEventListener("click", function (ev) {
      var el = ev.target;
      while (el && el !== document) {
        if (el.getAttribute && el.getAttribute("data-close")) {
          closeAllModals();
          return;
        }
        el = el.parentNode;
      }
    });

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") { closeAllModals(); return; }
      if (state.modal) return;
      if (ev.key === "ArrowDown") changeMonth(1);
      if (ev.key === "ArrowUp") changeMonth(-1);
    });

    var swipe = null;

    document.addEventListener("touchstart", function (ev) {
      if (state.modal || !ev.touches || !ev.touches.length) { swipe = null; return; }
      if (closestClass(ev.target, "holiday-list") || closestClass(ev.target, "cal-footer") || closestClass(ev.target, "clock") || closestClass(ev.target, "header-right")) {
        swipe = null;
        return;
      }
      var t = ev.touches[0];
      swipe = {
        startX: t.clientX,
        startY: t.clientY,
        startTime: Date.now(),
        dy: 0,
        dragging: false
      };
    }, false);

    document.addEventListener("touchmove", function (ev) {
      if (!swipe || state.modal || !ev.touches || !ev.touches.length) return;
      var t = ev.touches[0];
      var dx = t.clientX - swipe.startX;
      var dy = t.clientY - swipe.startY;
      if (!swipe.dragging) {
        if (Math.abs(dy) < 8) return;
        if (Math.abs(dx) > Math.abs(dy)) { swipe = null; return; }
        swipe.dragging = true;
        stopMonthAnimation();
        clearMonthMotion();
        document.body.classList.add("month-dragging");
        state.suppressClickUntil = Date.now() + 600;
      }
      swipe.dy = dy;
      applyMonthDrag(dy);
      if (ev.cancelable) ev.preventDefault();
    }, { passive: false });

    function finishSwipe(ev, cancelled) {
      if (!swipe) return;
      var s = swipe;
      swipe = null;
      if (s.dragging) {
        document.body.classList.remove("month-dragging");
        state.suppressClickUntil = Date.now() + 600;
        if (cancelled) {
          snapBackMonthDrag();
          return;
        }
        var t = ev.changedTouches && ev.changedTouches[0];
        var dy = s.dy;
        if (t) {
          var endDy = t.clientY - s.startY;
          if (Math.abs(endDy) > Math.abs(dy)) dy = endDy;
        }
        var elapsed = Math.max(1, Date.now() - s.startTime);
        var velocity = Math.abs(dy) / elapsed;
        if (Math.abs(dy) >= 48 || (Math.abs(dy) >= 24 && velocity > 0.45)) {
          clearMonthMotion();
          stopMonthAnimation();
          changeMonth(dy < 0 ? 1 : -1);
        } else {
          snapBackMonthDrag();
        }
        return;
      }
      if (cancelled) return;
      var t2 = ev.changedTouches && ev.changedTouches[0];
      if (!t2) return;
      var dy2 = t2.clientY - s.startY;
      if (Math.abs(dy2) >= 56) {
        var elapsed2 = Math.max(1, Date.now() - s.startTime);
        if (Math.abs(dy2) >= 56 || (Math.abs(dy2) >= 30 && Math.abs(dy2) / elapsed2 > 0.45)) {
          state.suppressClickUntil = Date.now() + 500;
          clearMonthMotion();
          changeMonth(dy2 < 0 ? 1 : -1);
        }
      }
    }

    document.addEventListener("touchend", function (ev) { finishSwipe(ev, false); }, false);
    document.addEventListener("touchcancel", function (ev) { finishSwipe(ev, true); }, false);

    window.addEventListener("online", function () { checkHealth(); });
    window.addEventListener("offline", function () { setBanner("No internet connection"); });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") return;
      updateClock();
      scheduleClock();
      checkHealth();
      if (state.monthData && Date.now() - state.monthLoadedAt > 10 * 60 * 1000) {
        loadMonth(state.year, state.month);
      }
      if (!state.sseConn) connectConfigSSE();
    });
  }

  function init() {
    buildWeekdays();
    bindEvents();
    var cachedConfig = storageGet("mc:config");
    if (cachedConfig) state.config = mergeConfig(cachedConfig);
    state.today = storageGet("mc:today");
    state.lastRefreshNonce = storageGet("mc:refresh_nonce") || "";
    state.lastJumpNonce = storageGet("mc:jump_nonce") || "";
    syncTheme();
    applyModules();
    updateClock();
    scheduleClock();
    connectConfigSSE();
    if (!state.sseConn) loadConfig();
    loadMonth(null, null);
    checkHealth();
    scheduleHealth();
    scheduleConfigPoll();
    scheduleDataPoll();
  }

  init();
})();
