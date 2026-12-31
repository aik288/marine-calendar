(function () {
  "use strict";

  var state = {
    config: null,
    meta: null,
    calendars: null,
    toastTimer: null
  };

  function $(id) { return document.getElementById(id); }

  function show(el, visible) {
    if (!el) return;
    if (visible) el.classList.remove("hidden");
    else el.classList.add("hidden");
  }

  function toast(message, isError) {
    var el = $("toast");
    el.textContent = message;
    el.className = "toast" + (isError ? " error" : "");
    show(el, true);
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { show(el, false); }, 3500);
  }

  function api(path, options) {
    options = options || {};
    var opts = {
      method: options.method || "GET",
      credentials: "same-origin",
      headers: { "Accept": "application/json" }
    };
    if (options.body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(options.body);
    }
    return fetch(path, opts).then(function (resp) {
      return resp.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (resp.status === 401 && !options.noAuthRedirect) {
          showLogin();
          throw new Error("Not signed in");
        }
        if (!resp.ok) {
          var detail = data && data.detail ? data.detail : ("Request failed (" + resp.status + ")");
          throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
        }
        return data;
      });
    });
  }

  // ---------------------------------------------------------------- auth views

  function showLogin() {
    show($("app-view"), false);
    show($("login-view"), true);
    $("login-password").focus();
  }

  function showApp() {
    show($("login-view"), false);
    show($("app-view"), true);
  }

  $("login-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    $("login-error").textContent = "";
    api("/api/admin/login", { method: "POST", body: { password: $("login-password").value }, noAuthRedirect: true })
      .then(function () {
        $("login-password").value = "";
        showApp();
        return loadAll();
      })
      .catch(function (err) {
        if (!$("login-view").classList.contains("hidden")) {
          $("login-error").textContent = err.message === "invalid password" ? "Wrong password" : err.message;
        }
      });
  });

  $("logout-btn").addEventListener("click", function () {
    api("/api/admin/logout", { method: "POST" }).then(showLogin).catch(showLogin);
  });

  // ---------------------------------------------------------------- rendering

  function setBadge(el, text, cls) {
    el.textContent = text;
    el.className = "badge" + (cls ? " " + cls : "");
  }

  function renderGoogleStatus() {
    var g = (state.meta && state.meta.google) || {};
    if (g.connected) setBadge($("google-status"), "Connected", "ok");
    else if (g.has_client_secret) setBadge($("google-status"), "Not connected", "warn");
    else setBadge($("google-status"), "No credentials", "warn");
    $("g-client-id").value = g.client_id || "";
    $("g-client-secret").value = "";
  }

  function renderConfigFields() {
    var cfg = state.config;
    $("mod-calendar").checked = !!(cfg.modules && cfg.modules.google_calendar);
    $("mod-prayer").checked = !!(cfg.modules && cfg.modules.prayer_times);
    $("mod-holidays").checked = !!(cfg.modules && cfg.modules.holidays);
    $("mod-moe").checked = !(cfg.modules && cfg.modules.moe_calendar === false);
    $("disp-24h").checked = !!(cfg.display && cfg.display.time_24h);
    $("disp-strike").checked = !!(cfg.display && cfg.display.strike_passed_days);
    $("disp-night").checked = !(cfg.display && cfg.display.night_mode === false);
    $("disp-night-start").value = (cfg.display && cfg.display.night_start) || "19:00";
    $("disp-night-end").value = (cfg.display && cfg.display.night_end) || "06:00";
    $("disp-theme-override").value = (cfg.display && cfg.display.theme_override) || "auto";
    $("ctrl-jump-month").value = (cfg.display && cfg.display.jump_month) || "";
    $("holidays-url").value = (cfg.holidays && cfg.holidays.ics_url) || "";
    if (state.meta) $("redirect-uri").textContent = state.meta.redirect_uri;
    renderSubs();
    renderCalendars();
  }

  function renderSubs() {
    var list = $("subs-list");
    list.innerHTML = "";
    var subs = (state.config && state.config.google && state.config.google.subscriptions) || [];
    if (!subs.length) {
      var p = document.createElement("p");
      p.className = "muted";
      p.textContent = "No subscription calendars yet.";
      list.appendChild(p);
      return;
    }
    subs.forEach(function (sub) {
      var row = document.createElement("div");
      row.className = "list-item";
      var grow = document.createElement("div");
      grow.className = "grow";
      var title = document.createElement("div");
      title.className = "title";
      title.textContent = sub.name || sub.url;
      var url = document.createElement("div");
      url.className = "sub";
      url.textContent = sub.url;
      grow.appendChild(title);
      grow.appendChild(url);
      var kind = document.createElement("select");
      kind.className = "kind-select";
      kind.appendChild(new Option("Event", "event"));
      kind.appendChild(new Option("Critical event", "critical"));
      kind.value = sub.critical ? "critical" : "event";
      kind.addEventListener("change", function () {
        var subs = ((state.config.google && state.config.google.subscriptions) || []).map(function (s) {
          return {
            id: s.id,
            name: s.name,
            url: s.url,
            critical: s.id === sub.id ? kind.value === "critical" : !!s.critical
          };
        });
        api("/api/admin/config", { method: "PUT", body: { google: { subscriptions: subs } } })
          .then(function (res) {
            state.config = res.config;
            toast("Subscription type saved");
          })
          .catch(function (err) { toast(err.message, true); });
      });
      var del = document.createElement("button");
      del.className = "del";
      del.textContent = "Remove";
      del.addEventListener("click", function () {
        api("/api/admin/subscriptions/" + encodeURIComponent(sub.id), { method: "DELETE" })
          .then(function (res) {
            state.config = res.config;
            renderSubs();
            toast("Subscription removed");
          })
          .catch(function (err) { toast(err.message, true); });
      });
      row.appendChild(grow);
      row.appendChild(kind);
      row.appendChild(del);
      list.appendChild(row);
    });
  }

  function renderCalendars() {
    var list = $("calendar-list");
    list.innerHTML = "";
    if (!state.calendars) {
      var p = document.createElement("p");
      p.className = "muted";
      p.textContent = "Connect Google and press \u201cLoad calendars\u201d.";
      list.appendChild(p);
      return;
    }
    if (!state.calendars.length) {
      var none = document.createElement("p");
      none.className = "muted";
      none.textContent = "No calendars returned.";
      list.appendChild(none);
      return;
    }
    var selected = (state.config.google && state.config.google.calendar_ids) || [];
    var criticalIds = (state.config.google && state.config.google.critical_calendar_ids) || [];
    state.calendars.forEach(function (cal) {
      var row = document.createElement("div");
      row.className = "list-item";
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = cal.id;
      cb.checked = selected.indexOf(cal.id) !== -1;
      var sw = document.createElement("span");
      sw.className = "swatch";
      sw.style.background = cal.color || "#5bb8bd";
      var grow = document.createElement("div");
      grow.className = "grow";
      var title = document.createElement("div");
      title.className = "title";
      title.textContent = cal.summary + (cal.primary ? " (primary)" : "");
      var sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = cal.id;
      grow.appendChild(title);
      grow.appendChild(sub);
      var kind = document.createElement("select");
      kind.className = "kind-select";
      kind.appendChild(new Option("Event", "event"));
      kind.appendChild(new Option("Critical", "critical"));
      kind.value = criticalIds.indexOf(cal.id) !== -1 ? "critical" : "event";
      row.appendChild(cb);
      row.appendChild(sw);
      row.appendChild(grow);
      row.appendChild(kind);
      list.appendChild(row);
    });
  }

  function renderPrayer(data) {
    var box = $("prayer-preview");
    box.innerHTML = "";
    if (!data || !data.times) {
      var p = document.createElement("p");
      p.className = "muted";
      p.textContent = "No prayer times available.";
      box.appendChild(p);
      return;
    }
    var head = document.createElement("div");
    head.className = "head";
    head.textContent = (data.gregorian || data.source_date || "") + (data.hijri ? "  \u00b7  " + data.hijri : "");
    box.appendChild(head);
    data.times.forEach(function (t) {
      var row = document.createElement("div");
      row.className = "row";
      var name = document.createElement("span");
      name.textContent = t.name;
      var time = document.createElement("b");
      time.textContent = t.time;
      row.appendChild(name);
      row.appendChild(time);
      box.appendChild(row);
    });
    if (data.stale) {
      var st = document.createElement("div");
      st.className = "stale";
      st.textContent = "Showing cached data (live refresh failed).";
      box.appendChild(st);
    }
  }

  function renderHolidays(data) {
    var box = $("holidays-preview");
    box.innerHTML = "";
    var map = (data && data.holidays) || {};
    var keys = Object.keys(map).sort();
    if (!keys.length) {
      var p = document.createElement("p");
      p.className = "muted";
      p.textContent = "No holidays found.";
      box.appendChild(p);
      return;
    }
    var head = document.createElement("div");
    head.className = "head";
    head.textContent = keys.length + " holidays";
    box.appendChild(head);
    keys.slice(0, 40).forEach(function (d) {
      var row = document.createElement("div");
      row.className = "row";
      var date = document.createElement("span");
      date.textContent = d;
      var name = document.createElement("b");
      name.textContent = map[d];
      row.appendChild(date);
      row.appendChild(name);
      box.appendChild(row);
    });
    if (data.stale) {
      var st = document.createElement("div");
      st.className = "stale";
      st.textContent = "Showing cached data (live refresh failed).";
      box.appendChild(st);
    }
  }

  function renderMoe(data) {
    var box = $("moe-preview");
    box.innerHTML = "";
    var events = (data && data.events) || [];
    if (!events.length) {
      var p = document.createElement("p");
      p.className = "muted";
      p.textContent = "No academic events found for this year.";
      box.appendChild(p);
      return;
    }
    var head = document.createElement("div");
    head.className = "head";
    head.textContent = events.length + " academic events";
    box.appendChild(head);
    events.slice(0, 40).forEach(function (ev) {
      var row = document.createElement("div");
      row.className = "row";
      var date = document.createElement("span");
      date.textContent = ev.start === ev.end ? ev.start : ev.start + " \u2013 " + ev.end;
      var name = document.createElement("b");
      name.textContent = ev.title;
      row.appendChild(date);
      row.appendChild(name);
      box.appendChild(row);
    });
    if (data.stale) {
      var st = document.createElement("div");
      st.className = "stale";
      st.textContent = "Showing cached data (live refresh failed).";
      box.appendChild(st);
    }
  }

  // ---------------------------------------------------------------- load

  function loadAll() {
    return api("/api/admin/config").then(function (res) {
      state.config = res.config;
      state.meta = res.meta;
      renderGoogleStatus();
      renderConfigFields();
      refreshPrayer(false);
      refreshHolidays(false);
      refreshMoe(false);
    }).catch(function (err) { toast(err.message, true); });
  }

  function refreshPrayer(force) {
    api("/api/admin/prayer/preview?refresh=" + (force ? "1" : "0"))
      .then(renderPrayer)
      .catch(function (err) {
        $("prayer-preview").innerHTML = "";
        var p = document.createElement("p");
        p.className = "muted";
        p.textContent = "Prayer service unavailable: " + err.message;
        $("prayer-preview").appendChild(p);
      });
  }

  function refreshHolidays(force) {
    var year = new Date().getFullYear();
    api("/api/admin/holidays/preview?year=" + year + "&refresh=" + (force ? "1" : "0"))
      .then(renderHolidays)
      .catch(function (err) {
        $("holidays-preview").innerHTML = "";
        var p = document.createElement("p");
        p.className = "muted";
        p.textContent = "Holidays service unavailable: " + err.message;
        $("holidays-preview").appendChild(p);
      });
  }

  function refreshMoe(force) {
    var year = new Date().getFullYear();
    api("/api/admin/moe/preview?year=" + year + "&refresh=" + (force ? "1" : "0"))
      .then(renderMoe)
      .catch(function (err) {
        $("moe-preview").innerHTML = "";
        var p = document.createElement("p");
        p.className = "muted";
        p.textContent = "Academic calendar service unavailable: " + err.message;
        $("moe-preview").appendChild(p);
      });
  }

  // ---------------------------------------------------------------- actions

  $("save-modules").addEventListener("click", function () {
    api("/api/admin/config", {
      method: "PUT",
      body: {
        modules: {
          google_calendar: $("mod-calendar").checked,
          prayer_times: $("mod-prayer").checked,
          holidays: $("mod-holidays").checked,
          moe_calendar: $("mod-moe").checked
        }
      }
    }).then(function (res) {
      state.config = res.config;
      toast("Modules saved");
    }).catch(function (err) { toast(err.message, true); });
  });

  $("save-creds").addEventListener("click", function () {
    api("/api/admin/google/credentials", {
      method: "POST",
      body: { client_id: $("g-client-id").value.trim(), client_secret: $("g-client-secret").value.trim() }
    }).then(function (res) {
      state.meta.google = res.google;
      renderGoogleStatus();
      toast("Credentials saved");
    }).catch(function (err) { toast(err.message, true); });
  });

  $("load-calendars").addEventListener("click", function () {
    api("/api/admin/google/calendars")
      .then(function (res) {
        state.calendars = res.calendars || [];
        renderCalendars();
        toast("Loaded " + state.calendars.length + " calendars");
      })
      .catch(function (err) { toast(err.message, true); });
  });

  $("save-calendars").addEventListener("click", function () {
    if (!state.calendars) { toast("Press \u201cLoad calendars\u201d first", true); return; }
    var ids = [];
    var criticalIds = [];
    var rows = $("calendar-list").querySelectorAll(".list-item");
    for (var i = 0; i < rows.length; i++) {
      var box = rows[i].querySelector("input[type=checkbox]");
      var sel = rows[i].querySelector("select.kind-select");
      if (box && box.checked) {
        ids.push(box.value);
        if (sel && sel.value === "critical") criticalIds.push(box.value);
      }
    }
    api("/api/admin/config", {
      method: "PUT",
      body: { google: { calendar_ids: ids, critical_calendar_ids: criticalIds } }
    })
      .then(function (res) {
        state.config = res.config;
        toast("Calendar selection saved");
      })
      .catch(function (err) { toast(err.message, true); });
  });

  $("add-sub").addEventListener("click", function () {
    var name = $("sub-name").value.trim();
    var url = $("sub-url").value.trim();
    if (!url) { toast("Enter an ICS URL", true); return; }
    api("/api/admin/subscriptions", {
      method: "POST",
      body: { name: name, url: url, critical: $("sub-kind").value === "critical" }
    })
      .then(function (res) {
        state.config = res.config;
        $("sub-name").value = "";
        $("sub-url").value = "";
        $("sub-kind").value = "event";
        renderSubs();
        toast("Subscription added");
      })
      .catch(function (err) { toast(err.message, true); });
  });

  $("refresh-prayer").addEventListener("click", function () {
    $("prayer-preview").innerHTML = "<p class=\"muted\">Refreshing\u2026</p>";
    refreshPrayer(true);
  });

  $("save-holidays").addEventListener("click", function () {
    api("/api/admin/config", { method: "PUT", body: { holidays: { ics_url: $("holidays-url").value.trim() } } })
      .then(function (res) {
        state.config = res.config;
        toast("Holiday calendar URL saved");
      })
      .catch(function (err) { toast(err.message, true); });
  });

  $("refresh-holidays").addEventListener("click", function () {
    $("holidays-preview").innerHTML = "<p class=\"muted\">Loading\u2026</p>";
    refreshHolidays(true);
  });

  $("refresh-moe").addEventListener("click", function () {
    $("moe-preview").innerHTML = "<p class=\"muted\">Loading\u2026</p>";
    refreshMoe(true);
  });

  $("save-display").addEventListener("click", function () {
    api("/api/admin/config", {
      method: "PUT",
      body: {
        display: {
          time_24h: $("disp-24h").checked,
          strike_passed_days: $("disp-strike").checked,
          night_mode: $("disp-night").checked,
          night_start: $("disp-night-start").value || "19:00",
          night_end: $("disp-night-end").value || "06:00",
          theme_override: $("disp-theme-override").value || "auto"
        }
      }
    }).then(function (res) {
      state.config = res.config;
      toast("Display settings saved");
    }).catch(function (err) { toast(err.message, true); });
  });

  $("ctrl-refresh").addEventListener("click", function () {
    api("/api/admin/config", {
      method: "PUT",
      body: { display: { refresh_nonce: String(Date.now()) } }
    }).then(function (res) {
      state.config = res.config;
      $("ctrl-status").textContent = "Refresh command sent.";
      toast("Refresh command sent to tablet");
    }).catch(function (err) { toast(err.message, true); });
  });

  $("ctrl-jump").addEventListener("click", function () {
    var month = $("ctrl-jump-month").value;
    if (!month) { toast("Pick a month first", true); return; }
    api("/api/admin/config", {
      method: "PUT",
      body: { display: { jump_month: month, jump_nonce: String(Date.now()) } }
    }).then(function (res) {
      state.config = res.config;
      $("ctrl-status").textContent = "Jump command sent for " + month + ".";
      toast("Tablet will jump to " + month);
    }).catch(function (err) { toast(err.message, true); });
  });

  // ---------------------------------------------------------------- boot

  var params = new URLSearchParams(window.location.search);
  if (params.get("connected")) toast("Google account connected");
  if (params.get("error")) toast("Google connection failed: " + params.get("error"), true);
  if (params.toString()) {
    try { window.history.replaceState({}, "", "/admin/"); } catch (e) { /* ignore */ }
  }

  api("/api/admin/session")
    .then(function (res) {
      if (res && res.authenticated) {
        showApp();
        return loadAll();
      }
      showLogin();
    })
    .catch(function () { showLogin(); });
})();
