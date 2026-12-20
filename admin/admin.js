/* PsalmsHouse Consultancy: Events admin dashboard */
(function () {
  "use strict";
  var CFG = window.PH_CONFIG || {};
  var LIVE = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
  var DEMO = !LIVE && !!CFG.DEMO;
  var URLB = (CFG.SUPABASE_URL || "").replace(/\/$/, ""), AKEY = CFG.SUPABASE_ANON_KEY || "";
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var ROLES = { super_admin: "Super Administrator", event_admin: "Event Administrator", editor: "Editor" };
  var TZS = ["Africa/Accra", "UTC", "Africa/Lagos", "Africa/Nairobi", "Africa/Johannesburg", "Europe/London", "America/New_York", "Asia/Dubai", "Asia/Kolkata"];
  var me = null, cache = { events: [], cats: [], notifications: [] };
  var realtimeClient = null, notificationChannel = null, notificationChannelUser = null, notificationRefreshTimer = null;

  /* ================= helpers ================= */
  function toast(msg, bad) { var t = document.createElement("div"); t.className = "toast" + (bad ? " bad" : ""); t.textContent = msg; $("#toasts").appendChild(t); setTimeout(function () { t.remove(); }, 4200); }
  function confirmBox(title, text, okLabel, danger) {
    return new Promise(function (res) {
      var bg = document.createElement("div"); bg.className = "modal-bg";
      bg.innerHTML = '<div class="modal" role="dialog" aria-modal="true"><h3>' + esc(title) + "</h3><p>" + esc(text) + '</p><div class="row"><button class="btn btn-ghost" data-x="0">Cancel</button><button class="btn ' + (danger ? "btn-danger" : "btn-primary") + '" data-x="1">' + esc(okLabel || "Confirm") + "</button></div></div>";
      bg.addEventListener("click", function (e) { var b = e.target.closest("[data-x]"); if (b || e.target === bg) { bg.remove(); res(!!b && b.dataset.x === "1"); } });
      document.body.appendChild(bg); $("[data-x='1']", bg).focus();
    });
  }
  function slugify(s) { return String(s).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "event"; }
  function uid() { return "x" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  function tzOff(ts, tz) {
    var p = {}; new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(ts)).forEach(function (x) { p[x.type] = +x.value; });
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000;
  }
  function zonedToIso(d, t, tz) { if (!d) return null; var a = d.split("-").map(Number), b = (t || "00:00").split(":").map(Number), u = Date.UTC(a[0], a[1] - 1, a[2], b[0], b[1]), r = u - tzOff(u, tz); return new Date(u - tzOff(r, tz)).toISOString(); }
  function isoToZoned(iso, tz) {
    if (!iso) return { d: "", t: "" }; var p = {};
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso)).forEach(function (x) { p[x.type] = x.value; });
    return { d: p.year + "-" + p.month + "-" + p.day, t: p.hour + ":" + p.minute };
  }
  function fmtDT(iso, tz) { if (!iso) return "-"; try { return new Intl.DateTimeFormat("en-GB", { timeZone: tz || "Africa/Accra", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)); } catch (e) { return iso; } }
  function ago(iso) { var s = (Date.now() - new Date(iso).getTime()) / 1000; if (s < 60) return "just now"; if (s < 3600) return Math.floor(s / 60) + " min ago"; if (s < 86400) return Math.floor(s / 3600) + " h ago"; return Math.floor(s / 86400) + " d ago"; }
  function phase(e) { if (e.status === "cancelled") return "cancelled"; var n = Date.now(); if (n < new Date(e.start_datetime)) return "upcoming"; if (n <= new Date(e.end_datetime)) return "ongoing"; return "past"; }
  var STATUS_LABEL = { draft: "Draft", pending: "Pending approval", scheduled: "Scheduled", published: "Published", cancelled: "Cancelled" };
  var isManager = function () { return me && (me.role === "super_admin" || me.role === "event_admin"); };
  var isSuper = function () { return me && me.role === "super_admin"; };
  var canEdit = function (e) { return isManager() || e.status === "draft" || e.status === "pending"; };
  var validUrl = function (u) { try { var x = new URL(u); return x.protocol === "http:" || x.protocol === "https:"; } catch (e) { return false; } };
  var catName = function (id) { var c = cache.cats.filter(function (x) { return x.id === id; })[0]; return c ? c.name : "Uncategorised"; };
  var I = function (p) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + "</svg>"; };
  var ICONS = {
    overview: I('<rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/>'),
    events: I('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'),
    calendar: I('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    categories: I('<path d="M4 4h7l9 9-7 7-9-9z"/><circle cx="8.5" cy="8.5" r="1"/>'),
    media: I('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-8 8"/>'),
    registrations: I('<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h9"/>'),
    consultations: I('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18M8 14h3M8 17h7"/>'),
    notifications: I('<path d="M18 8a6 6 0 00-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>'),
    enquiries: I('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
    administrators: I('<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6M17 11a3 3 0 100-6M22 21c0-3-2-5-5-5.5"/>'),
    logs: I('<path d="M4 6h16M4 12h16M4 18h10"/>'),
    settings: I('<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 00-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 00-2-1.2L14 3h-4l-.6 2.7a7 7 0 00-2 1.2l-2.3-1-2 3.4 2 1.5a7 7 0 000 2.4l-2 1.5 2 3.4 2.3-1a7 7 0 002 1.2L10 21h4l.6-2.7a7 7 0 002-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/>'),
    logout: I('<path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"/>')
  };

  /* ================= data layer ================= */
  var KEY = "ph_demo_db_v1", mem = null, SKEY = "ph_admin_session", sess = null;
  function demoSeed() {
    var d = 864e5, now = Date.now(), at = function (days, h) { var t = new Date(now + days * d); t.setUTCHours(h, 0, 0, 0); return t.toISOString(); };
    var cats = ["Workshops", "Masterclasses", "Webinars", "Professional Briefings", "Training Programmes", "Conferences", "Other Events"].map(function (n, i) { return { id: "c" + (i + 1), name: n, description: "" }; });
    function ev(i, o) { return Object.assign({ id: "e" + i, description: "", short_description: "", category_id: "c2", poster_url: null, organiser: "PsalmsHouse Consultancy", timezone: "Africa/Accra", event_type: "online", venue: "", venue_address: "", meeting_platform: "Google Meet", meeting_url: "https://meet.google.com/", is_paid: false, registration_fee: 0, currency: "GHS", registration_url: "", registration_deadline: null, max_participants: null, contact_info: "info@psalmshouse.com", speaker_name: "", speaker_bio: "", speaker_photo_url: null, attachments: [], status: "published", publication_datetime: null, source: "manual", google_calendar_event_id: null, created_by: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }, o); }
    return { categories: cats, registrations: [], logs: [], media: [], users: [{ id: "u1", full_name: "Demo Super Admin", email: "super@demo.local", role: "super_admin", active: true }, { id: "u2", full_name: "Demo Event Admin", email: "events@demo.local", role: "event_admin", active: true }, { id: "u3", full_name: "Demo Editor", email: "editor@demo.local", role: "editor", active: true }], events: [
      ev(1, { title: "Sample: Corporate Governance Masterclass", slug: "sample-corporate-governance-masterclass", short_description: "A sample upcoming event showing how a published event appears on the website.", description: "This is sample content created in demo mode.", start_datetime: at(12, 10), end_datetime: at(12, 15), is_paid: true, registration_fee: 350, registration_url: "https://example.com/register", speaker_name: "Sample Speaker", speaker_bio: "Sample biography.", category_id: "c2" }),
      ev(2, { title: "Sample: Financial Reporting Briefing", slug: "sample-financial-reporting-briefing", short_description: "A sample hybrid briefing.", description: "Sample content.", start_datetime: at(26, 9), end_datetime: at(26, 12), event_type: "hybrid", venue: "Cantonments, Accra", category_id: "c4" }),
      ev(3, { title: "Sample: Risk Management Webinar", slug: "sample-risk-management-webinar", short_description: "A sample past webinar.", description: "Sample content.", start_datetime: at(-20, 18), end_datetime: at(-20, 19), category_id: "c3" }),
      ev(4, { title: "Sample: Draft Workshop (not public)", slug: "sample-draft-workshop", status: "draft", start_datetime: at(40, 9), end_datetime: at(40, 13), category_id: "c1" })
    ] };
  }
  function ddb() { if (mem) return mem; try { var s = JSON.parse(localStorage.getItem(KEY)); if (s && s.events) { s.media = s.media || []; s.users = s.users && s.users.length ? s.users : demoSeed().users; s.logs = s.logs || []; s.registrations = s.registrations || []; return (mem = s); } } catch (e) {} mem = demoSeed(); dsave(); return mem; }
  function dsave() { try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch (e) {} }
  function dlog(action, type, id, details) { var d = ddb(); d.logs.unshift({ id: uid(), user_id: me && me.id, user_name: me && me.full_name, action: action, entity_type: type, entity_id: id, details: details || "", timestamp: new Date().toISOString() }); d.logs = d.logs.slice(0, 300); }

  function jwtSub(t) { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub; } catch (e) { return null; } }
  function saveSess(s) {
    sess = s;
    try { if (s) localStorage.setItem(SKEY, JSON.stringify(s)); else localStorage.removeItem(SKEY); } catch (e) {}
    if (realtimeClient && s && s.access_token) {
      var authUpdate = realtimeClient.realtime.setAuth(s.access_token);
      if (authUpdate && typeof authUpdate.catch === "function") {
        authUpdate.catch(function (error) { console.error("Could not refresh notification realtime authentication:", error); });
      }
    }
  }
  async function refresh() {
    if (!sess || !sess.refresh_token) throw new Error("Session expired");
    var r = await fetch(URLB + "/auth/v1/token?grant_type=refresh_token", { method: "POST", headers: { apikey: AKEY, "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: sess.refresh_token }) });
    if (!r.ok) { saveSess(null); throw new Error("Session expired. Please sign in again."); }
    saveSess(await r.json());
  }
  async function sb(path, o) {
    o = o || {};
    var h = Object.assign({ apikey: AKEY, Authorization: "Bearer " + (sess ? sess.access_token : AKEY) }, o.headers || {}), body = o.body;
    if (o.json !== undefined) { h["Content-Type"] = "application/json"; body = JSON.stringify(o.json); }
    var r = await fetch(URLB + path, { method: o.method || "GET", headers: h, body: body });
    if (r.status === 401 && sess && !o.retry) { await refresh(); return sb(path, Object.assign({}, o, { retry: 1 })); }
    if (!r.ok) { var m = "Request failed (" + r.status + ")"; try { var j = await r.json(); m = j.message || j.msg || j.error_description || m; } catch (e) {} var er = new Error(m); er.status = r.status; throw er; }
    if (r.status === 204) return null;
    return (r.headers.get("content-type") || "").indexOf("json") >= 0 ? r.json() : r.text();
  }
  async function consultationRequest(resource, payload, filters, retry) {
    if (DEMO) throw new Error("Consultation booking management requires the live Supabase connection.");
    var params = new URLSearchParams({ admin: "1" });
    if (resource) params.set("resource", resource);
    Object.keys(filters || {}).forEach(function (key) { if (filters[key]) params.set(key, filters[key]); });
    var url = URLB + "/functions/v1/consultation-api?" + params.toString();
    var response = await fetch(url, {
      method: payload ? "POST" : "GET",
      headers: {
        apikey: AKEY,
        Authorization: "Bearer " + (sess ? sess.access_token : ""),
        "Content-Type": "application/json",
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (response.status === 401 && sess && !retry) {
      await refresh();
      return consultationRequest(resource, payload, filters, true);
    }
    var result = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(result.error || result.message || "Consultation request failed.");
    return result;
  }
  async function loadProfile() {
    var sub = jwtSub(sess.access_token), rows = await sb("/rest/v1/users?authentication_id=eq." + sub + "&select=*");
    if (!rows.length || !rows[0].active) { await API.logout(); throw new Error("This account is not authorised to use the dashboard."); }
    return rows[0];
  }
  var PAYLOAD_SKIP = ["id", "created_at", "updated_at", "categories", "category"];
  function clean(o) { var x = {}; Object.keys(o).forEach(function (k) { if (PAYLOAD_SKIP.indexOf(k) < 0 && o[k] !== undefined) x[k] = o[k]; }); return x; }

  var API = {
    async restore() {
      if (DEMO) { try { var u = JSON.parse(sessionStorage.getItem("ph_demo_me")); if (u) return u; } catch (e) {} return null; }
      if (!LIVE) return null;
      try { sess = JSON.parse(localStorage.getItem(SKEY)); } catch (e) { sess = null; }
      if (!sess) return null; 
      try { if (!sess.expires_at || sess.expires_at * 1000 < Date.now() + 30000) await refresh(); return await loadProfile(); } catch (e) { return null; }
    },
    async login(email, pw, demoRole) {
      if (DEMO) { var us = ddb().users, u = us.filter(function (x) { return x.role === demoRole; })[0]; try { sessionStorage.setItem("ph_demo_me", JSON.stringify(u)); } catch (e) {} return u; }
      var r = await fetch(URLB + "/auth/v1/token?grant_type=password", { method: "POST", headers: { apikey: AKEY, "Content-Type": "application/json" }, body: JSON.stringify({ email: email, password: pw }) });
      var j = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(j.error_description || j.msg || "Incorrect email or password.");
      saveSess(j); return loadProfile();
    },
    async logout() {
      if (DEMO) { try { sessionStorage.removeItem("ph_demo_me"); } catch (e) {} stopNotificationUpdates(); return; }
      try { if (sess) await fetch(URLB + "/auth/v1/logout", { method: "POST", headers: { apikey: AKEY, Authorization: "Bearer " + sess.access_token } }); } catch (e) {}
      saveSess(null);
      stopNotificationUpdates();
    },
    async reset(email) {
      if (!LIVE) throw new Error("Password reset needs the live database connection.");
      var r = await fetch(URLB + "/auth/v1/recover?redirect_to=" + encodeURIComponent(location.origin + location.pathname), { method: "POST", headers: { apikey: AKEY, "Content-Type": "application/json" }, body: JSON.stringify({ email: email }) });
      if (!r.ok) throw new Error("Could not send the reset email. Try again shortly.");
    },
    async setPassword(pw) { if (!LIVE) throw new Error("Needs the live database connection."); await sb("/auth/v1/user", { method: "PUT", json: { password: pw } }); },
    async events() { if (DEMO) return ddb().events.slice(); return sb("/rest/v1/events?select=*&order=start_datetime.desc"); },
    async saveEvent(e, isNew) {
      if (DEMO) { var d = ddb(); if (isNew) { e.id = uid(); e.created_at = e.updated_at = new Date().toISOString(); d.events.push(e); dlog("create", "event", e.id, e.title); } else { var i = d.events.findIndex(function (x) { return x.id === e.id; }), old = d.events[i]; e.updated_at = new Date().toISOString(); d.events[i] = e; dlog(old.status !== e.status ? "status: " + old.status + " to " + e.status : "update", "event", e.id, e.title); } dsave(); return e; }
      var tries = 0;
      for (;;) {
        try {
          if (isNew) { var r = await sb("/rest/v1/events", { method: "POST", json: clean(e), headers: { Prefer: "return=representation" } }); return r[0]; }
          var r2 = await sb("/rest/v1/events?id=eq." + e.id, { method: "PATCH", json: clean(e), headers: { Prefer: "return=representation" } });
          if (!r2.length) throw new Error("You do not have permission to change this event.");
          return r2[0];
        } catch (er) { if (er.status === 409 && tries++ < 3 && /slug/i.test(er.message + "")) e.slug = slugify(e.title) + "-" + Math.random().toString(36).slice(2, 6); else throw er; }
      }
    },
    async deleteEvent(id) { if (DEMO) { var d = ddb(), ev = d.events.filter(function (x) { return x.id === id; })[0]; d.events = d.events.filter(function (x) { return x.id !== id; }); dlog("delete", "event", id, ev && ev.title); dsave(); return; } await sb("/rest/v1/events?id=eq." + id, { method: "DELETE" }); },
    async cats() { if (DEMO) return ddb().categories.slice(); return sb("/rest/v1/categories?select=*&order=name"); },
    async saveCat(c) {
      if (DEMO) { var d = ddb(); if (c.id) { var i = d.categories.findIndex(function (x) { return x.id === c.id; }); d.categories[i] = c; dlog("update", "category", c.id, c.name); } else { c.id = uid(); d.categories.push(c); dlog("create", "category", c.id, c.name); } dsave(); return c; }
      if (c.id) { var r = await sb("/rest/v1/categories?id=eq." + c.id, { method: "PATCH", json: { name: c.name, description: c.description }, headers: { Prefer: "return=representation" } }); return r[0]; }
      var r2 = await sb("/rest/v1/categories", { method: "POST", json: { name: c.name, description: c.description }, headers: { Prefer: "return=representation" } }); return r2[0];
    },
    async deleteCat(id) { if (DEMO) { var d = ddb(); d.categories = d.categories.filter(function (x) { return x.id !== id; }); d.events.forEach(function (e) { if (e.category_id === id) e.category_id = null; }); dlog("delete", "category", id, ""); dsave(); return; } await sb("/rest/v1/categories?id=eq." + id, { method: "DELETE" }); },
    async users() { if (DEMO) return ddb().users.slice(); return sb("/rest/v1/users?select=*&order=created_at"); },
    async updateUser(id, patch) { if (DEMO) { var d = ddb(), u = d.users.filter(function (x) { return x.id === id; })[0]; Object.assign(u, patch); dlog("update", "administrator", id, u.email + " (" + u.role + ")"); dsave(); return; } var r = await sb("/rest/v1/users?id=eq." + id, { method: "PATCH", json: patch, headers: { Prefer: "return=representation" } }); if (!r.length) throw new Error("Not allowed."); },
    async deleteUser(id) { if (DEMO) { var d = ddb(); d.users = d.users.filter(function (x) { return x.id !== id; }); dsave(); return; } await sb("/rest/v1/users?id=eq." + id, { method: "DELETE" }); },
    async logs() { if (DEMO) return ddb().logs.map(function (l) { return Object.assign({}, l, { who: l.user_name }); }); var r = await sb("/rest/v1/activity_logs?select=*,users(full_name,email)&order=timestamp.desc&limit=200"); return r.map(function (l) { l.who = l.users ? (l.users.full_name || l.users.email) : "System"; return l; }); },
    async regs() { if (DEMO) return ddb().registrations.slice(); return sb("/rest/v1/registrations?select=*&order=created_at.desc"); },
    async payments() { if (DEMO) return []; return sb("/rest/v1/event_payments?select=id,registration_id,amount,currency,status,verified_at&order=created_at.desc"); },
    async refunds() { if (DEMO) return []; return sb("/rest/v1/event_refunds?select=payment_id,provider_reference,amount,refund_type,reason,status,created_at&order=created_at.desc"); },
    async refund(payload) {
      if (DEMO) throw new Error("Refunds are unavailable in demo mode.");
      return sb("/functions/v1/refund-event", { method: "POST", json: payload });
    },
    async notifications() { if (DEMO) return []; return sb("/rest/v1/notifications?select=id,notification_type,source_type,source_id,title,description,target_path,created_at,read_at&order=created_at.desc&limit=1000"); },
    async markNotificationRead(id) { return sb("/rest/v1/notifications?id=eq." + encodeURIComponent(id) + "&read_at=is.null", { method: "PATCH", json: { read_at: new Date().toISOString() }, headers: { Prefer: "return=minimal" } }); },
    async markAllNotificationsRead() { return sb("/rest/v1/notifications?read_at=is.null", { method: "PATCH", json: { read_at: new Date().toISOString() }, headers: { Prefer: "return=minimal" } }); },
    async contactEnquiries() { return sb("/rest/v1/contact_enquiries?select=id,sender_name,email,phone,organization,service,subject,message,submitted_at&delivery_status=eq.sent&order=submitted_at.desc&limit=500"); },
    async contactEnquiry(id) { var rows = await sb("/rest/v1/contact_enquiries?id=eq." + encodeURIComponent(id) + "&delivery_status=eq.sent&select=id,sender_name,email,phone,organization,service,subject,message,submitted_at&limit=1"); return rows[0] || null; },
    async consultation(resource, payload, filters) { return consultationRequest(resource, payload, filters); },
    async media() { if (DEMO) return ddb().media.slice().reverse(); var r = await sb("/storage/v1/object/list/event-media", { method: "POST", json: { prefix: "", limit: 200, sortBy: { column: "created_at", order: "desc" } } }); return r.filter(function (f) { return f.name && f.id; }).map(function (f) { return { name: f.name, url: URLB + "/storage/v1/object/public/event-media/" + encodeURIComponent(f.name), created_at: f.created_at }; }); },
    async upload(file) {
      if (file.size > 8 * 1024 * 1024) throw new Error("File is larger than 8 MB.");
      if (DEMO) {
        var url = await new Promise(function (ok, no) {
          var fr = new FileReader(); fr.onerror = function () { no(new Error("Could not read the file.")); };
          fr.onload = function () {
            if (!/^image\//.test(file.type)) { if (file.size > 900000) return no(new Error("In demo mode, non-image files must be under 900 KB.")); return ok(fr.result); }
            var im = new Image(); im.onload = function () { var s = Math.min(1, 900 / Math.max(im.width, im.height)), c = document.createElement("canvas"); c.width = Math.round(im.width * s); c.height = Math.round(im.height * s); c.getContext("2d").drawImage(im, 0, 0, c.width, c.height); ok(c.toDataURL("image/jpeg", .8)); }; im.onerror = function () { no(new Error("Not a valid image.")); }; im.src = fr.result;
          };
          fr.readAsDataURL(file);
        });
        var d = ddb(); d.media.push({ name: file.name, url: url, created_at: new Date().toISOString() }); dsave(); return { name: file.name, url: url };
      }
      var path = Date.now() + "-" + file.name.replace(/[^a-zA-Z0-9._-]+/g, "_");
      await sb("/storage/v1/object/event-media/" + encodeURIComponent(path), { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream" } });
      return { name: file.name, url: URLB + "/storage/v1/object/public/event-media/" + encodeURIComponent(path) };
    },
    async deleteMedia(m) { if (DEMO) { var d = ddb(); d.media = d.media.filter(function (x) { return x.url !== m.url; }); dsave(); return; } await sb("/storage/v1/object/event-media/" + encodeURIComponent(m.name), { method: "DELETE" }); }
  };

  function notificationHref(item) {
    if (item.source_type === "consultation_booking" && /^[0-9a-f-]{36}$/i.test(item.source_id || "")) return "#/consultations/" + item.source_id;
    if (item.source_type === "contact_enquiry" && /^[0-9a-f-]{36}$/i.test(item.source_id || "")) return "#/enquiries/" + item.source_id;
    return "#/notifications";
  }
  function notificationTimestamp(value) {
    try { return new Intl.DateTimeFormat("en-GH", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)); }
    catch (error) { return value; }
  }
  function notificationMarkup(item, compact) {
    return '<div class="notification-entry' + (item.read_at ? "" : " is-unread") + (compact ? " is-compact" : "") + '">' +
      '<a class="notification-item" href="' + notificationHref(item) + '" data-notification-id="' + esc(item.id) + '">' +
      '<span class="notification-item-heading">' + esc(item.title) + '</span><span class="notification-item-description">' + esc(item.description) + '</span><time datetime="' + esc(item.created_at) + '">' + esc(notificationTimestamp(item.created_at)) + "</time></a>" +
      (item.read_at ? "" : '<button type="button" class="notification-mark-one" data-notification-mark-one="' + esc(item.id) + '">Mark as read</button>') + "</div>";
  }
  function renderNotificationBell(items, errorMessage) {
    var toggle = $("#notification-toggle"), menu = $("#notification-menu");
    if (!toggle || !menu) return;
    var unread = items.filter(function (item) { return !item.read_at; }).length;
    var count = $("#notification-count");
    count.textContent = unread > 99 ? "99+" : String(unread);
    count.hidden = unread === 0;
    toggle.classList.toggle("has-unread", unread > 0);
    toggle.setAttribute("aria-label", unread ? "Notifications, " + unread + " unread" : "Notifications");
    var visible = items.slice(0, 8);
    var content = errorMessage
      ? '<p class="notification-empty">Notifications could not be loaded: ' + esc(errorMessage) + "</p>"
      : visible.length
        ? visible.map(function (item) { return notificationMarkup(item, true); }).join("")
        : '<p class="notification-empty">You are all caught up.</p>';
    menu.innerHTML = '<div class="notification-menu-head"><b>Notifications</b><button type="button" class="notification-mark-all" data-notification-mark-all ' + (unread ? "" : "disabled") + '>Mark all as read</button></div><div class="notification-menu-list">' + content + '</div><a class="notification-view-all" href="#/notifications">View all notifications</a>';
  }
  async function refreshNotificationBell() {
    if (!me || !isManager()) return;
    try {
      cache.notifications = await API.notifications();
      renderNotificationBell(cache.notifications, "");
    } catch (error) {
      console.error("Could not load admin notifications:", error);
      renderNotificationBell(cache.notifications, error.message || "Request failed.");
    }
  }
  function stopNotificationUpdates() {
    if (notificationChannel && realtimeClient) {
      var removal = realtimeClient.removeChannel(notificationChannel);
      if (removal && typeof removal.catch === "function") {
        removal.catch(function (error) { console.error("Could not stop notification realtime updates:", error); });
      }
    }
    notificationChannel = null;
    notificationChannelUser = null;
    if (notificationRefreshTimer) window.clearInterval(notificationRefreshTimer);
    notificationRefreshTimer = null;
  }
  function connectNotificationUpdates() {
    if (!me || !isManager()) { stopNotificationUpdates(); return; }
    refreshNotificationBell();
    if (!notificationRefreshTimer) notificationRefreshTimer = window.setInterval(refreshNotificationBell, 60000);
    if (notificationChannelUser === me.id && notificationChannel) return;
    if (!LIVE || !sess || !sess.access_token || !window.supabase || !window.supabase.createClient) return;
    if (!realtimeClient) {
      try {
        realtimeClient = window.supabase.createClient(URLB, AKEY, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
          accessToken: async function () { return sess ? sess.access_token : AKEY; }
        });
      } catch (error) {
        console.error("Could not initialize notification realtime updates:", error);
        return;
      }
    }
    if (notificationChannel) {
      var oldRemoval = realtimeClient.removeChannel(notificationChannel);
      if (oldRemoval && typeof oldRemoval.catch === "function") {
        oldRemoval.catch(function (error) { console.error("Could not replace notification realtime updates:", error); });
      }
    }
    notificationChannelUser = me.id;
    notificationChannel = realtimeClient
      .channel("admin-notifications-" + me.id)
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "notifications",
        filter: "recipient_user_id=eq." + me.id
      }, refreshNotificationBell)
      .subscribe(function (status) {
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          console.error("Admin notification realtime channel status:", status);
        }
      });
  }

  /* ================= shell + routing ================= */
  var NAV = [["overview", "Overview", function () { return true; }], ["events", "Events", function () { return true; }], ["calendar", "Calendar", isManager], ["categories", "Categories", function () { return true; }], ["media", "Media Library", function () { return true; }], ["registrations", "Registrations", isManager], ["consultations", "Consultations", isManager], ["enquiries", "Contact Enquiries", isManager], ["notifications", "Notifications", isManager], ["administrators", "Administrators", isSuper], ["logs", "Activity Logs", isManager], ["settings", "Settings", function () { return true; }]];
  function shell(route, inner) {
    var nav = NAV.filter(function (n) { return n[2](); }).map(function (n) { return '<a href="#/' + n[0] + '" class="' + (route === n[0] ? "on" : "") + '">' + ICONS[n[0]] + n[1] + "</a>"; }).join("");
    var notificationControl = isManager()
      ? '<div class="notification-control"><button type="button" class="notification-toggle" id="notification-toggle" aria-label="Notifications" aria-expanded="false" aria-controls="notification-menu">' + ICONS.notifications + '<span id="notification-count" class="notification-count" hidden></span></button><div class="notification-menu" id="notification-menu" hidden></div></div>'
      : "";
    $("#app").innerHTML = '<div class="shell"><aside class="side" id="side"><div class="side-head"><a class="logo" href="#/overview"><img src="img/logo.webp" alt="PsalmsHouse Consultancy" width="745" height="233"></a><button type="button" class="side-close" id="side-close" aria-label="Close navigation"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div><nav aria-label="Dashboard">' + nav + '</nav><div class="out"><button type="button" id="logout">' + ICONS.logout + 'Logout</button></div></aside><div class="main"><header class="top"><button class="menu-btn" id="menu" aria-label="Open navigation" aria-controls="side" aria-expanded="false"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg></button><span class="role-tag">' + esc(ROLES[me.role]) + '</span>' + notificationControl + '<div class="who"><div style="text-align:right"><b>' + esc(me.full_name || me.email) + "</b><small>" + esc(me.email) + '</small></div><span class="av">' + esc((me.full_name || me.email).charAt(0).toUpperCase()) + '</span></div></header><main class="content" id="view"><div class="skel" style="width:40%;height:28px"></div><div class="skel"></div><div class="skel"></div><div class="skel" style="width:70%"></div></main></div></div>';
    $("#logout").onclick = async function () { await API.logout(); me = null; route_(); };
    var side = $("#side"), menuButton = $("#menu");
    var setMenuOpen = function (open) { side.classList.toggle("open", open); menuButton.setAttribute("aria-expanded", String(open)); menuButton.setAttribute("aria-label", open ? "Close navigation" : "Open navigation"); };
    menuButton.onclick = function () { setMenuOpen(!side.classList.contains("open")); };
    $("#side-close").onclick = function () { setMenuOpen(false); menuButton.focus(); };
    side.addEventListener("click", function (e) { if (e.target.closest("a")) setMenuOpen(false); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && side.classList.contains("open")) setMenuOpen(false); });
    var notificationToggle = $("#notification-toggle"), notificationMenu = $("#notification-menu");
    if (notificationToggle && notificationMenu) {
      notificationToggle.onclick = function () {
        var open = notificationMenu.hidden;
        notificationMenu.hidden = !open;
        notificationToggle.setAttribute("aria-expanded", String(open));
      };
      notificationMenu.onclick = async function (event) {
        var markAll = event.target.closest("[data-notification-mark-all]");
        if (markAll && !markAll.disabled) {
          markAll.disabled = true;
          try {
            await API.markAllNotificationsRead();
            await refreshNotificationBell();
            toast("All notifications marked as read.");
          } catch (error) { toast(error.message, true); markAll.disabled = false; }
          return;
        }
        var markOne = event.target.closest("[data-notification-mark-one]");
        if (markOne) {
          markOne.disabled = true;
          try { await API.markNotificationRead(markOne.dataset.notificationMarkOne); await refreshNotificationBell(); }
          catch (error) { toast(error.message, true); markOne.disabled = false; }
          return;
        }
        var link = event.target.closest("[data-notification-id]");
        if (!link) return;
        event.preventDefault();
        var target = link.getAttribute("href");
        try { await API.markNotificationRead(link.dataset.notificationId); await refreshNotificationBell(); }
        catch (error) { toast(error.message, true); }
        location.hash = target;
      };
    }
    connectNotificationUpdates();
    if (DEMO) { var n = document.createElement("div"); n.className = "note warn"; n.style.margin = "1rem clamp(1rem,3vw,2rem) 0"; n.innerHTML = "<b>Demo mode.</b> Data is stored only in this browser. Connect the database in <code>admin/config.js</code> for real use."; $(".main").insertBefore(n, $("#view")); }
    return $("#view");
  }
  var routes = {};
  async function route_() {
    if (!me) return loginView();
    var h = (location.hash || "#/overview").replace(/^#\/?/, ""), parts = h.split("/"), name = parts[0] || "overview";
    var def = NAV.filter(function (n) { return n[0] === name; })[0];
    if (!def || !def[2]()) { if (name !== "overview") { location.hash = "#/overview"; return; } }
    var view = shell(name, "");
    try { cache.cats = await API.cats(); await (routes[name] || routes.overview)(view, parts.slice(1)); } catch (e) { view.innerHTML = '<div class="alert bad">' + esc(e.message) + "</div>"; }
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", function () { if (me) route_(); });

  /* ================= login ================= */
  function loginView(mode, msg) {
    mode = mode || "login";
    var hash = location.hash || "", recover = /type=recovery/.test(hash);
    if (recover && LIVE) { var m = hash.match(/access_token=([^&]+)/), rt = hash.match(/refresh_token=([^&]+)/); if (m) { saveSess({ access_token: m[1], refresh_token: rt ? rt[1] : "", expires_at: Math.floor(Date.now() / 1000) + 3000 }); history.replaceState(null, "", location.pathname); mode = "newpw"; } }
    var form = "";
    if (mode === "login") form = '<h2>Sign in</h2><p class="sub">Use your administrator email and password.</p><form id="lf" novalidate><div class="field"><label for="em">Email</label><input id="em" type="email" autocomplete="username" required></div><div class="field"><label for="pw">Password</label><div class="password-wrap"><input id="pw" type="password" autocomplete="current-password" required><button class="password-toggle" id="toggle-pw" type="button" aria-label="Show password" aria-pressed="false">' + I('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>') + '</button></div></div><div id="lerr"></div><button class="btn btn-primary" style="width:100%" id="lb" ' + (LIVE ? "" : "disabled") + '>Sign in</button><p style="text-align:center;margin:1rem 0 0"><a href="#" id="fp">Forgot password?</a></p></form>';
    if (mode === "forgot") form = '<h2>Reset password</h2><p class="sub">We will email you a link to choose a new password.</p><form id="ff" novalidate><div class="field"><label for="em">Email</label><input id="em" type="email" required></div><div id="lerr"></div><button class="btn btn-primary" style="width:100%">Send reset link</button><p style="text-align:center;margin:1rem 0 0"><a href="#" id="bk">Back to sign in</a></p></form>';
    if (mode === "newpw") form = '<h2>Choose a new password</h2><p class="sub">Use at least 10 characters.</p><form id="nf" novalidate><div class="field"><label for="np">New password</label><input id="np" type="password" autocomplete="new-password" required></div><div id="lerr"></div><button class="btn btn-primary" style="width:100%">Save password</button></form>';
    var demo = DEMO ? '<div class="demo-box"><b>Demo mode</b><br>Sign in as a role to preview the dashboard. Real sign-in is switched on once the database is connected.<div class="row"><button class="btn btn-ghost btn-sm" data-role="super_admin">Super Administrator</button><button class="btn btn-ghost btn-sm" data-role="event_admin">Event Administrator</button><button class="btn btn-ghost btn-sm" data-role="editor">Editor</button></div></div>' : (!LIVE ? '<div class="alert bad">The database is not connected yet. Fill in <code>admin/config.js</code>.</div>' : "");
    $("#app").innerHTML = '<div class="login"><div class="login-side"><img src="img/logo.webp" alt="PsalmsHouse Consultancy" width="745" height="233"><div><h1>PHC DASHBOARD</h1><p>Manage consultations, workshops, webinars and masterclasses from one place. Publish events and make them available automatically on the PsalmsHouse website.</p></div></div><div class="login-main"><div class="login-card">' + form + demo + '</div></div><small class="login-footer">&copy; ' + new Date().getFullYear() + ' PsalmsHouse Consultancy</small></div>';
    var err = function (t, ok) { var b = $("#lerr"); if (b) b.innerHTML = t ? '<div class="alert ' + (ok ? "ok" : "bad") + '">' + esc(t) + "</div>" : ""; };
    if (msg) err(msg);
    $$("[data-role]").forEach(function (b) { b.onclick = async function () { me = await API.login("", "", b.dataset.role); location.hash = "#/overview"; route_(); }; });
    var fp = $("#fp"); if (fp) fp.onclick = function (e) { e.preventDefault(); loginView("forgot"); };
    var bk = $("#bk"); if (bk) bk.onclick = function (e) { e.preventDefault(); loginView("login"); };
    var togglePw = $("#toggle-pw");
    if (togglePw) togglePw.onclick = function () {
      var pw = $("#pw"), showing = pw.type === "password";
      pw.type = showing ? "text" : "password";
      togglePw.setAttribute("aria-label", showing ? "Hide password" : "Show password");
      togglePw.setAttribute("aria-pressed", String(showing));
      togglePw.innerHTML = I(showing
        ? '<path d="M3 3l18 18"/><path d="M10.6 10.6a2 2 0 002.8 2.8"/><path d="M9.9 5.2A10.7 10.7 0 0112 5c6.5 0 10 7 10 7a14.8 14.8 0 01-3 3.8M6.2 6.2C3.5 8 2 12 2 12s3.5 7 10 7a10.7 10.7 0 004.1-.8"/>'
        : '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>');
    };
    var lf = $("#lf"); if (lf) lf.onsubmit = async function (e) {
      e.preventDefault(); var em = $("#em").value.trim(), pw = $("#pw").value;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(em)) return err("Enter a valid email address.");
      if (!pw) return err("Enter your password.");
      var b = $("#lb"); b.disabled = true; b.textContent = "Signing in...";
      try { me = await API.login(em, pw); location.hash = "#/overview"; route_(); } catch (x) { err(x.message); b.disabled = false; b.textContent = "Sign in"; }
    };
    var ff = $("#ff"); if (ff) ff.onsubmit = async function (e) { e.preventDefault(); var em = $("#em").value.trim(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(em)) return err("Enter a valid email address."); try { await API.reset(em); err("If that email belongs to an administrator, a reset link is on its way.", true); } catch (x) { err(x.message); } };
    var nf = $("#nf"); if (nf) nf.onsubmit = async function (e) { e.preventDefault(); var p = $("#np").value; if (p.length < 10) return err("Use at least 10 characters."); try { await API.setPassword(p); await API.logout(); loginView("login", "Password updated. Please sign in."); } catch (x) { err(x.message); } };
  }

  /* ================= views ================= */
  function badge(cls, t) { return '<span class="badge s-' + cls + '">' + esc(t) + "</span>"; }
  function header(title, sub, actions) { return '<div class="ph"><div><h1>' + esc(title) + "</h1>" + (sub ? "<p>" + esc(sub) + "</p>" : "") + '</div><div class="quick">' + (actions || "") + "</div></div>"; }
  var PUB = function () { return DEMO ? "../events.html" : (CFG.PUBLIC_SITE_URL || "") + "/events.html"; };

  routes.overview = async function (v) {
    var ev = cache.events = await API.events(), regs = isManager() ? await API.regs().catch(function () { return []; }) : null;
    var notificationError = "";
    if (isManager()) {
      try { cache.notifications = await API.notifications(); }
      catch (error) { notificationError = error.message || "Request failed."; cache.notifications = []; }
      renderNotificationBell(cache.notifications, notificationError);
    }
    var up = ev.filter(function (e) { return e.status === "published" && (phase(e) === "upcoming" || phase(e) === "ongoing"); }), s = {
      Total: ev.length, Upcoming: up.length, Published: ev.filter(function (e) { return e.status === "published"; }).length,
      Drafts: ev.filter(function (e) { return e.status === "draft" || e.status === "pending"; }).length, Past: ev.filter(function (e) { return phase(e) === "past"; }).length, Cancelled: ev.filter(function (e) { return e.status === "cancelled"; }).length
    };
    if (regs) s.Registrations = regs.length;
    var logs = isManager() ? await API.logs().catch(function () { return []; }) : [];
    var notificationSummary = isManager()
      ? '<section class="card notification-summary"><div class="notification-section-head"><div><h2>Recent notifications</h2><p>New consultations and contact enquiries that need attention.</p></div><div class="quick"><button type="button" class="btn btn-ghost btn-sm" data-notification-mark-all ' + (cache.notifications.some(function (item) { return !item.read_at; }) ? "" : "disabled") + '>Mark all as read</button><a class="btn btn-primary btn-sm" href="#/notifications">View all</a></div></div>' +
        (notificationError ? '<div class="alert bad">Could not load notifications: ' + esc(notificationError) + '</div>' : cache.notifications.length ? '<div class="notification-summary-list">' + cache.notifications.slice(0, 5).map(function (item) { return notificationMarkup(item, true); }).join("") + '</div>' : '<div class="empty">No notifications yet.</div>') + '</section>'
      : "";
    v.innerHTML = header("Overview", "Welcome back, " + (me.full_name || "").split(" ")[0] + ".", '<a class="btn btn-primary" href="#/events/new">New event</a>') +
      '<div class="stats">' + Object.keys(s).map(function (k) { return '<div class="stat"><b>' + s[k] + "</b><span>" + k + (k === "Total" || k === "Registrations" ? "" : " events") + "</span></div>"; }).join("") + "</div>" + notificationSummary +
      '<div class="two"><div class="card"><h2>Upcoming events</h2>' + (up.length ? '<ul class="list">' + up.sort(function (a, b) { return new Date(a.start_datetime) - new Date(b.start_datetime); }).slice(0, 5).map(function (e) { return '<li><span><a href="#/events/' + e.id + '"><b>' + esc(e.title) + "</b></a><br><small>" + esc(fmtDT(e.start_datetime, e.timezone)) + "</small></span>" + badge(phase(e), phase(e)) + "</li>"; }).join("") + "</ul>" : '<div class="empty"><h3>No upcoming events</h3>Publish an event to see it here.</div>') + "</div>" +
      '<div><div class="card"><h2>Quick actions</h2><div class="quick"><a class="btn btn-primary btn-sm" href="#/events/new">Create event</a><a class="btn btn-ghost btn-sm" href="#/events">All events</a><a class="btn btn-ghost btn-sm" href="#/categories">Categories</a><a class="btn btn-ghost btn-sm" href="#/media">Media</a><a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="' + esc(PUB()) + '">View public page</a></div></div>' +
      (isManager() ? '<div class="card"><h2>Recent activity</h2>' + (logs.length ? '<ul class="list">' + logs.slice(0, 5).map(function (l) { return "<li><span>" + esc(l.who || "System") + " <small>" + esc(l.action) + " " + esc(l.entity_type) + "<br>" + esc(l.details) + "</small></span><small>" + ago(l.timestamp) + "</small></li>"; }).join("") + "</ul>" : '<div class="empty">No activity yet.</div>') + "</div>" : "") + "</div></div>";
    v.addEventListener("click", async function (event) {
      var markAll = event.target.closest("[data-notification-mark-all]");
      if (markAll) {
        markAll.disabled = true;
        try { await API.markAllNotificationsRead(); await refreshNotificationBell(); route_(); }
        catch (error) { toast(error.message, true); markAll.disabled = false; }
        return;
      }
      var markOne = event.target.closest("[data-notification-mark-one]");
      if (markOne) {
        markOne.disabled = true;
        try { await API.markNotificationRead(markOne.dataset.notificationMarkOne); await refreshNotificationBell(); route_(); }
        catch (error) { toast(error.message, true); markOne.disabled = false; }
        return;
      }
      var notification = event.target.closest("[data-notification-id]");
      if (!notification) return;
      event.preventDefault();
      var target = notification.getAttribute("href");
      try { await API.markNotificationRead(notification.dataset.notificationId); await refreshNotificationBell(); }
      catch (error) { toast(error.message, true); }
      location.hash = target;
    });
  };

  routes.events = async function (v, args) {
    if (args[0]) return eventForm(v, args[0]);
    cache.events = await API.events();
    var st = { q: "", s: "all", p: "all" };
    v.innerHTML = header("Events", "Create, review and publish events.", '<a class="btn btn-primary" href="#/events/new">New event</a>') +
      '<div class="tools"><input class="grow" id="q" type="search" placeholder="Search events" aria-label="Search events"><select id="fs" aria-label="Status"><option value="all">All statuses</option>' + Object.keys(STATUS_LABEL).map(function (k) { return '<option value="' + k + '">' + STATUS_LABEL[k] + "</option>"; }).join("") + '</select><select id="fp" aria-label="Timing"><option value="all">Any timing</option><option value="upcoming">Upcoming</option><option value="ongoing">Ongoing</option><option value="past">Past</option></select></div><div id="tbl"></div>';
    function draw() {
      var q = st.q.toLowerCase(), list = cache.events.filter(function (e) { return (st.s === "all" || e.status === st.s) && (st.p === "all" || phase(e) === st.p) && (!q || (e.title + " " + e.description + " " + e.short_description).toLowerCase().indexOf(q) >= 0); }).sort(function (a, b) { return new Date(b.start_datetime) - new Date(a.start_datetime); });
      if (!list.length) { $("#tbl").innerHTML = '<div class="card empty"><h3>' + (cache.events.length ? "No events match" : "No events yet") + "</h3>" + (cache.events.length ? "Try a different search or filter." : '<a class="btn btn-primary" href="#/events/new">Create your first event</a>') + "</div>"; return; }
      $("#tbl").innerHTML = '<div class="tw"><table><thead><tr><th>Event</th><th>Date</th><th>Status</th><th><span class="sr">Actions</span></th></tr></thead><tbody>' + list.map(function (e) {
        var a = [];
        if (canEdit(e)) a.push('<a class="btn btn-ghost btn-sm" href="#/events/' + e.id + '">Edit</a>');
        a.push('<button class="btn btn-ghost btn-sm" data-act="dup" data-id="' + e.id + '">Duplicate</button>');
        if (isManager()) {
          if (e.status === "pending") a.push('<button class="btn btn-primary btn-sm" data-act="published" data-id="' + e.id + '">Approve</button>');
          else if (e.status === "draft" || e.status === "scheduled") a.push('<button class="btn btn-primary btn-sm" data-act="published" data-id="' + e.id + '">Publish</button>');
          if (e.status === "published" || e.status === "scheduled") a.push('<button class="btn btn-ghost btn-sm" data-act="draft" data-id="' + e.id + '">Unpublish</button>');
          if (e.status !== "cancelled") a.push('<button class="btn btn-ghost btn-sm" data-act="cancelled" data-id="' + e.id + '">Cancel</button>');
          a.push('<button class="btn btn-danger btn-sm" data-act="del" data-id="' + e.id + '">Delete</button>');
        } else if (e.status === "draft") a.push('<button class="btn btn-primary btn-sm" data-act="pending" data-id="' + e.id + '">Submit</button>');
        return '<tr><td><div class="t">' + esc(e.title) + '</div><div class="s">' + esc(catName(e.category_id)) + " &middot; " + esc(e.event_type) + (e.source === "google_calendar" ? " &middot; Google Calendar" : "") + "</div></td><td>" + esc(fmtDT(e.start_datetime, e.timezone)) + '</td><td>' + badge(e.status, STATUS_LABEL[e.status]) + (e.status !== "draft" && e.status !== "pending" ? " " + badge(phase(e), phase(e)) : "") + (e.status === "scheduled" ? '<div class="s">Goes live ' + esc(fmtDT(e.publication_datetime, e.timezone)) + "</div>" : "") + '</td><td><div class="acts">' + a.join("") + "</div></td></tr>";
      }).join("") + "</tbody></table></div>";
    }
    $("#q").oninput = function (e) { st.q = e.target.value; draw(); };
    $("#fs").onchange = function (e) { st.s = e.target.value; draw(); };
    $("#fp").onchange = function (e) { st.p = e.target.value; draw(); };
    $("#tbl").onclick = async function (e) {
      var b = e.target.closest("[data-act]"); if (!b) return;
      var ev = cache.events.filter(function (x) { return x.id === b.dataset.id; })[0], act = b.dataset.act;
      try {
        if (act === "del") { if (!(await confirmBox("Delete this event?", "\"" + ev.title + "\" will be permanently removed from the dashboard and the website.", "Delete", true))) return; await API.deleteEvent(ev.id); toast("Event deleted."); }
        else if (act === "dup") { var c = Object.assign({}, ev, { id: undefined, title: ev.title + " (copy)", slug: slugify(ev.title) + "-copy-" + Math.random().toString(36).slice(2, 5), status: "draft", publication_datetime: null, source: "manual", google_calendar_event_id: null, created_by: me.id }); delete c.id; await API.saveEvent(c, true); toast("Duplicated as a draft."); }
        else {
          if (act === "cancelled" && !(await confirmBox("Cancel this event?", "It stays on the website marked as cancelled. You can unpublish it afterwards.", "Cancel event", true))) return;
          if (act === "draft" && !(await confirmBox("Unpublish this event?", "It will be removed from the public website and returned to draft.", "Unpublish", false))) return;
          await API.saveEvent(Object.assign({}, ev, { status: act, publication_datetime: act === "published" ? null : ev.publication_datetime }), false); toast("Status updated: " + STATUS_LABEL[act] + ".");
        }
        cache.events = await API.events(); draw();
      } catch (x) { toast(x.message, true); }
    };
    draw();
  };

  async function eventForm(v, id) {
    var isNew = id === "new", e;
    if (isNew) { e = { title: "", slug: "", description: "", short_description: "", category_id: (cache.cats[0] || {}).id || null, poster_url: "", organiser: "PsalmsHouse Consultancy", timezone: "Africa/Accra", event_type: "online", venue: "", venue_address: "", meeting_platform: "Google Meet", meeting_url: "", is_paid: false, registration_fee: 0, currency: "GHS", registration_url: "", registration_deadline: null, max_participants: null, contact_info: "info@psalmshouse.com", speaker_name: "", speaker_bio: "", speaker_photo_url: "", attachments: [], status: "draft", publication_datetime: null, source: "manual", start_datetime: null, end_datetime: null }; }
    else { cache.events = await API.events(); e = cache.events.filter(function (x) { return x.id === id; })[0]; if (!e) { v.innerHTML = '<div class="alert bad">Event not found.</div>'; return; } }
    var ro = !canEdit(e), tz = e.timezone, s = isoToZoned(e.start_datetime, tz), en = isoToZoned(e.end_datetime, tz), dl = isoToZoned(e.registration_deadline, tz), pb = isoToZoned(e.publication_datetime, tz), atts = (e.attachments || []).slice();
    var F = function (idn, label, inner, hint) { return '<div class="field" data-f="' + idn + '"><label for="' + idn + '">' + label + (hint ? " <small>" + hint + "</small>" : "") + "</label>" + inner + '<span class="err"></span></div>'; };
    var statusOpts = (isManager() ? ["draft", "pending", "scheduled", "published", "cancelled"] : ["draft", "pending"]).map(function (k) { return '<option value="' + k + '"' + (e.status === k ? " selected" : "") + ">" + (k === "pending" && !isManager() ? "Submit for approval" : STATUS_LABEL[k]) + "</option>"; }).join("");
    var supportedCurrencies = ["GHS", "NGN", "USD", "ZAR", "KES", "XOF", "EGP", "RWF"];
    var currencyOpts = supportedCurrencies.map(function (c) { return "<option" + (c === e.currency ? " selected" : "") + ">" + c + "</option>"; }).join("");
    if (e.currency && supportedCurrencies.indexOf(e.currency) < 0) currencyOpts = '<option selected disabled>' + esc(e.currency) + " (not supported)" + "</option>" + currencyOpts;
    v.innerHTML = header(isNew ? "New event" : "Edit event", isNew ? "Fill in the details, save as a draft, then publish when ready." : e.title, '<a class="btn btn-ghost" href="#/events">Back to events</a>') + (ro ? '<div class="alert bad">Only Event Administrators can change this event because it is no longer a draft.</div>' : "") +
      '<form id="ef" novalidate><fieldset ' + (ro ? "disabled" : "") + ' style="border:0;padding:0;margin:0;min-width:0">' +
      '<section class="fs"><h2>Basic information</h2>' + F("title", "Event title *", '<input id="title" type="text" value="' + esc(e.title) + '" maxlength="160">') +
      '<div class="grid2">' + F("category_id", "Event category *", '<select id="category_id">' + cache.cats.map(function (c) { return '<option value="' + c.id + '"' + (c.id === e.category_id ? " selected" : "") + ">" + esc(c.name) + "</option>"; }).join("") + "</select>") + F("organiser", "Event organiser", '<input id="organiser" type="text" value="' + esc(e.organiser) + '">') + "</div>" +
      F("short_description", "Short description *", '<input id="short_description" type="text" maxlength="200" value="' + esc(e.short_description) + '">', "Shown on listing cards (max 200 characters)") + F("description", "Full description *", '<textarea id="description" rows="8">' + esc(e.description) + "</textarea>", "Leave a blank line between paragraphs") +
      '<div class="field"><span class="lbl">Event poster</span><div class="up"><img id="poster_prev" alt="" ' + (e.poster_url ? 'src="' + esc(e.poster_url) + '"' : "hidden") + '><input type="file" id="poster_file" accept="image/*" class="sr"><label for="poster_file" class="btn btn-ghost btn-sm">Upload poster</label><input id="poster_url" type="url" placeholder="or paste an image link" value="' + esc(e.poster_url && e.poster_url.indexOf("data:") === 0 ? "" : e.poster_url || "") + '" style="flex:1 1 220px"></div><span class="hint">If you leave this empty the website generates a branded poster.</span></div></section>' +
      '<section class="fs"><h2>Date and time</h2><div class="grid2">' + F("sd", "Start date *", '<input id="sd" type="date" value="' + s.d + '">') + F("st", "Start time *", '<input id="st" type="time" value="' + s.t + '">') + F("ed", "End date *", '<input id="ed" type="date" value="' + en.d + '">') + F("et", "End time *", '<input id="et" type="time" value="' + en.t + '">') + "</div>" + F("timezone", "Time zone", '<select id="timezone">' + TZS.map(function (z) { return '<option' + (z === tz ? " selected" : "") + ">" + z + "</option>"; }).join("") + "</select>", "Times above are in this zone") + "</section>" +
      '<section class="fs"><h2>Format and location</h2><div class="field"><span class="lbl">Event format</span><div class="radios">' + ["online", "physical", "hybrid"].map(function (k) { return '<label><input type="radio" name="event_type" value="' + k + '"' + (e.event_type === k ? " checked" : "") + ">" + k.charAt(0).toUpperCase() + k.slice(1) + "</label>"; }).join("") + '</div></div><div id="loc-p"><div class="grid2">' + F("venue", "Physical venue *", '<input id="venue" type="text" value="' + esc(e.venue) + '">') + F("venue_address", "Venue address", '<input id="venue_address" type="text" value="' + esc(e.venue_address) + '">') + '</div></div><div id="loc-o"><div class="grid2">' + F("meeting_platform", "Online meeting platform", '<input id="meeting_platform" type="text" value="' + esc(e.meeting_platform) + '">') + F("meeting_url", "Google Meet / meeting URL", '<input id="meeting_url" type="url" placeholder="https://meet.google.com/..." value="' + esc(e.meeting_url) + '">') + "</div></div></section>" +
      '<section class="fs"><h2>Fees and registration</h2><div class="field"><span class="lbl">Event type</span><div class="radios"><label><input type="radio" name="paid" value="0"' + (!e.is_paid ? " checked" : "") + ">Free</label><label><input type=\"radio\" name=\"paid\" value=\"1\"" + (e.is_paid ? " checked" : "") + '>Paid</label></div></div><div id="fee-box" class="grid2">' + F("registration_fee", "Registration fee *", '<input id="registration_fee" type="number" min="0" step="0.01" value="' + esc(e.registration_fee) + '">') + F("currency", "Currency", '<select id="currency">' + currencyOpts + "</select>", "Paystack-supported currencies only") + "</div>" +
      '<div class="grid2">' + F("rd", "Registration deadline", '<input id="rd" type="datetime-local" value="' + (dl.d ? dl.d + "T" + dl.t : "") + '">') + F("max_participants", "Maximum participants", '<input id="max_participants" type="number" min="1" step="1" value="' + esc(e.max_participants || "") + '">') + "</div>" + F("contact_info", "Contact information", '<input id="contact_info" type="text" value="' + esc(e.contact_info) + '">', "Email or phone shown on the event page") + "</section>" +
      '<section class="fs"><h2>Speaker</h2><div class="grid2">' + F("speaker_name", "Speaker name", '<input id="speaker_name" type="text" value="' + esc(e.speaker_name) + '">') + '<div class="field"><span class="lbl">Speaker photograph</span><div class="up"><img id="sp_prev" alt="" ' + (e.speaker_photo_url ? 'src="' + esc(e.speaker_photo_url) + '"' : "hidden") + '><input type="file" id="sp_file" accept="image/*" class="sr"><label for="sp_file" class="btn btn-ghost btn-sm">Upload photo</label></div></div></div>' + F("speaker_bio", "Speaker biography", '<textarea id="speaker_bio" rows="4">' + esc(e.speaker_bio) + "</textarea>") +
      '<div class="field"><span class="lbl">Additional attachments</span><ul class="list" id="att"></ul><input type="file" id="att_file" class="sr"><label for="att_file" class="btn btn-ghost btn-sm" style="align-self:flex-start">Add attachment</label></div></section>' +
      '<section class="fs"><h2>Publication</h2><div class="grid2">' + F("status", "Status", '<select id="status">' + statusOpts + "</select>", isManager() ? "" : "An administrator will review it") + '<div id="pub-box">' + F("pb", "Publish on", '<input id="pb" type="datetime-local" value="' + (pb.d ? pb.d + "T" + pb.t : "") + '">', "Only for Scheduled (event time zone)") + "</div></div>" + (e.source === "google_calendar" ? '<p class="hint">Imported from Google Calendar.</p>' : "") + "</section></fieldset>" +
      (ro ? "" : '<div class="sticky-bar"><a class="btn btn-ghost" href="#/events">Cancel</a><button class="btn btn-primary" id="save">' + (isNew ? "Create event" : "Save changes") + "</button></div>") + "</form>";
    var g = function (x) { return $("#" + x); }, posterUrl = e.poster_url || "", spUrl = e.speaker_photo_url || "";
    function drawAtt() { $("#att").innerHTML = atts.length ? atts.map(function (a, i) { return "<li><span>" + esc(a.name) + '</span><button type="button" class="btn btn-danger btn-sm" data-rm="' + i + '">Remove</button></li>'; }).join("") : '<li><small>No attachments.</small></li>'; }
    function sync() {
      var t = $("input[name=event_type]:checked").value; g("loc-p").hidden = t === "online"; g("loc-o").hidden = t === "physical";
      $("#fee-box").hidden = $("input[name=paid]:checked").value === "0"; g("pub-box").hidden = g("status").value !== "scheduled";
    }
    $$("input[name=event_type],input[name=paid]").forEach(function (r) { r.onchange = sync; }); g("status").onchange = sync; sync(); drawAtt();
    $("#att").onclick = function (ev) { var b = ev.target.closest("[data-rm]"); if (b) { atts.splice(+b.dataset.rm, 1); drawAtt(); } };
    function wireUpload(fileId, prevId, set, urlInput) {
      g(fileId).onchange = async function () { var f = this.files[0]; if (!f) return; try { var r = await API.upload(f); set(r.url); g(prevId).src = r.url; g(prevId).hidden = false; if (urlInput) g(urlInput).value = ""; toast("Uploaded."); } catch (x) { toast(x.message, true); } this.value = ""; };
    }
    wireUpload("poster_file", "poster_prev", function (u) { posterUrl = u; }, "poster_url"); wireUpload("sp_file", "sp_prev", function (u) { spUrl = u; });
    g("poster_url").oninput = function () { posterUrl = this.value.trim(); if (posterUrl) { g("poster_prev").src = posterUrl; g("poster_prev").hidden = false; } };
    g("att_file").onchange = async function () { var f = this.files[0]; if (!f) return; try { var r = await API.upload(f); atts.push({ name: f.name, url: r.url }); drawAtt(); toast("Attachment added."); } catch (x) { toast(x.message, true); } this.value = ""; };

    $("#ef").onsubmit = async function (ev) {
      ev.preventDefault(); if (ro) return;
      var errs = {}, val = function (x) { return g(x).value.trim(); }, type = $("input[name=event_type]:checked").value, paid = $("input[name=paid]:checked").value === "1", z = g("timezone").value, status = g("status").value;
      if (!val("title")) errs.title = "Enter the event title.";
      if (!g("category_id").value) errs.category_id = "Choose a category.";
      if (!val("short_description")) errs.short_description = "Add a short description.";
      if (!val("description")) errs.description = "Add the full description.";
      if (!g("sd").value) errs.sd = "Choose a start date."; if (!g("st").value) errs.st = "Choose a start time."; if (!g("ed").value) errs.ed = "Choose an end date."; if (!g("et").value) errs.et = "Choose an end time.";
      var si = g("sd").value && g("st").value ? zonedToIso(g("sd").value, g("st").value, z) : null, ei = g("ed").value && g("et").value ? zonedToIso(g("ed").value, g("et").value, z) : null;
      if (si && ei && new Date(ei) < new Date(si)) errs.ed = "The end must be after the start.";
      if (type !== "online" && !val("venue")) errs.venue = "Enter the venue.";
      if (type !== "physical" && val("meeting_url") && !validUrl(val("meeting_url"))) errs.meeting_url = "Enter a full link starting with https://";
      if (type !== "physical" && status === "published" && !val("meeting_url") && type === "online") errs.meeting_url = "Add the meeting link before publishing an online event.";
      if (paid && !(parseFloat(g("registration_fee").value) > 0)) errs.registration_fee = "Enter a fee greater than 0, or choose Free.";
      if (paid && supportedCurrencies.indexOf(g("currency").value) < 0) errs.currency = "Choose a currency supported by Paystack.";
      if (val("max_participants") && !(parseInt(val("max_participants"), 10) > 0)) errs.max_participants = "Enter a whole number above 0.";
      if (posterUrl && posterUrl.indexOf("data:") !== 0 && !validUrl(posterUrl)) errs.poster_url = "Enter a valid image link.";
      var rdIso = g("rd").value ? zonedToIso(g("rd").value.split("T")[0], g("rd").value.split("T")[1], z) : null;
      if (rdIso && si && new Date(rdIso) > new Date(si)) errs.rd = "The deadline must be before the event starts.";
      var pbIso = null; if (status === "scheduled") { if (!g("pb").value) errs.pb = "Choose when to publish."; else { pbIso = zonedToIso(g("pb").value.split("T")[0], g("pb").value.split("T")[1], z); if (new Date(pbIso) <= new Date()) errs.pb = "Choose a time in the future."; } }
      $$(".field[data-f]").forEach(function (f) { var m = errs[f.dataset.f]; f.classList.toggle("invalid", !!m); $(".err", f).textContent = m || ""; });
      var firstKey = Object.keys(errs)[0];
      if (firstKey) { var fe = g(firstKey); if (fe) fe.focus(); toast("Please fix the highlighted fields.", true); return; }
      var slug = e.slug || slugify(val("title"));
      if (isNew && cache.events.some(function (x) { return x.slug === slug; })) slug += "-" + Math.random().toString(36).slice(2, 6);
      var obj = Object.assign({}, e, { title: val("title"), slug: slug, category_id: g("category_id").value, organiser: val("organiser"), short_description: val("short_description"), description: g("description").value.trim(), poster_url: posterUrl || null, start_datetime: si, end_datetime: ei, timezone: z, event_type: type, venue: type === "online" ? "" : val("venue"), venue_address: type === "online" ? "" : val("venue_address"), meeting_platform: type === "physical" ? "" : val("meeting_platform"), meeting_url: type === "physical" ? "" : val("meeting_url"), is_paid: paid, registration_fee: paid ? parseFloat(g("registration_fee").value) : 0, currency: g("currency").value, registration_deadline: rdIso, max_participants: val("max_participants") ? parseInt(val("max_participants"), 10) : null, contact_info: val("contact_info"), speaker_name: val("speaker_name"), speaker_bio: val("speaker_bio"), speaker_photo_url: spUrl || null, attachments: atts, status: status, publication_datetime: pbIso });
      if (isNew) obj.created_by = me.id;
      var b = $("#save"); b.disabled = true; b.textContent = "Saving...";
      try { await API.saveEvent(obj, isNew); toast(isNew ? "Event created." : "Event saved."); location.hash = "#/events"; } catch (x) { toast(x.message, true); b.disabled = false; b.textContent = isNew ? "Create event" : "Save changes"; }
    };
  }

  routes.calendar = async function (v) {
    v.innerHTML = header("Calendar", "Google Calendar synchronisation (optional).") +
      '<div class="note warn"><b>Phase 2.</b> Google Calendar import is not switched on yet. It needs a Google Cloud OAuth client and a server-side function that keeps the tokens private. Manual event creation works without it.</div>' +
      '<div class="card"><h2>Connection</h2><p>Status: <span class="badge s-draft">Not connected</span></p><p class="hint">Gmail access is never requested. Imported events will arrive as drafts for review.</p><button class="btn btn-primary" disabled>Connect Google Calendar</button></div>' +
      '<div class="card"><h2>Synchronisation</h2><ul class="list"><li><span>Last synchronisation</span><small>Never</small></li><li><span>Imported events</span><small>' + (cache.events.length ? cache.events.filter(function (e) { return e.source === "google_calendar"; }).length : 0) + "</small></li></ul></div>";
  };

  routes.categories = async function (v) {
    var rows = cache.cats, mg = isManager();
    v.innerHTML = header("Categories", "Group events so visitors can filter them.") + (mg ? '<form class="card" id="cf" novalidate><h2>Add a category</h2><div class="grid2"><div class="field" data-f="cn"><label for="cn">Name *</label><input id="cn" type="text" maxlength="60"><span class="err"></span></div><div class="field"><label for="cd">Description</label><input id="cd" type="text"></div></div><button class="btn btn-primary btn-sm">Add category</button></form>' : '<div class="note">Only Event Administrators can change categories.</div>') +
      (rows.length ? '<div class="tw"><table><thead><tr><th>Name</th><th>Description</th><th>Events</th><th></th></tr></thead><tbody>' + rows.map(function (c) { var n = cache.events.filter(function (e) { return e.category_id === c.id; }).length; return "<tr><td class=\"t\">" + esc(c.name) + "</td><td>" + esc(c.description) + "</td><td>" + n + '</td><td><div class="acts">' + (mg ? '<button class="btn btn-ghost btn-sm" data-ren="' + c.id + '">Rename</button><button class="btn btn-danger btn-sm" data-del="' + c.id + '">Delete</button>' : "") + "</div></td></tr>"; }).join("") + "</tbody></table></div>" : '<div class="card empty"><h3>No categories</h3></div>');
    cache.events = await API.events().catch(function () { return cache.events; });
    var cf = $("#cf"); if (cf) cf.onsubmit = async function (e) {
      e.preventDefault(); var n = $("#cn").value.trim(), f = $("#cn").closest(".field"), bad = !n ? "Enter a name." : rows.some(function (c) { return c.name.toLowerCase() === n.toLowerCase(); }) ? "That category already exists." : "";
      f.classList.toggle("invalid", !!bad); $(".err", f).textContent = bad; if (bad) return;
      try { await API.saveCat({ name: n, description: $("#cd").value.trim() }); toast("Category added."); route_(); } catch (x) { toast(x.message, true); }
    };
    v.onclick = async function (e) {
      var d = e.target.closest("[data-del]"), r = e.target.closest("[data-ren]");
      try {
        if (d) { var c = rows.filter(function (x) { return x.id === d.dataset.del; })[0]; if (!(await confirmBox("Delete category?", "Events in \"" + c.name + "\" become uncategorised.", "Delete", true))) return; await API.deleteCat(c.id); toast("Category deleted."); route_(); }
        if (r) { var c2 = rows.filter(function (x) { return x.id === r.dataset.ren; })[0], nn = prompt("New name for this category", c2.name); if (nn && nn.trim() && nn.trim() !== c2.name) { await API.saveCat(Object.assign({}, c2, { name: nn.trim() })); toast("Category renamed."); route_(); } }
      } catch (x) { toast(x.message, true); }
    };
  };

  routes.media = async function (v) {
    var items = await API.media();
    v.innerHTML = header("Media Library", "Posters, speaker photos and attachments.", '<input type="file" id="mf" class="sr" multiple><label for="mf" class="btn btn-primary">Upload files</label>') +
      (items.length ? '<div class="media-grid">' + items.map(function (m, i) { var img = /^data:image|\.(png|jpe?g|webp|gif|svg)(\?|$)/i.test(m.url) || /\.(png|jpe?g|webp|gif|svg)$/i.test(m.name); return '<div class="mi">' + (img ? '<img src="' + esc(m.url) + '" alt="">' : '<div style="height:120px;display:grid;place-items:center;background:var(--mist);color:var(--muted)">File</div>') + "<div><small title=\"" + esc(m.name) + '">' + esc(m.name) + '</small><span>' + (DEMO ? "" : '<button class="btn btn-ghost btn-sm" data-copy="' + i + '">Copy</button> ') + (isManager() ? '<button class="btn btn-danger btn-sm" data-del="' + i + '">&times;</button>' : "") + "</span></div></div>"; }).join("") + "</div>" : '<div class="card empty"><h3>No files yet</h3>Upload a poster or photo to get started.</div>');
    $("#mf").onchange = async function () { var n = 0; for (var i = 0; i < this.files.length; i++) { try { await API.upload(this.files[i]); n++; } catch (x) { toast(this.files[i].name + ": " + x.message, true); } } if (n) { toast(n + " file(s) uploaded."); route_(); } };
    v.onclick = async function (e) {
      var c = e.target.closest("[data-copy]"), d = e.target.closest("[data-del]");
      if (c) { try { await navigator.clipboard.writeText(items[+c.dataset.copy].url); toast("Link copied."); } catch (x) { toast("Could not copy.", true); } }
      if (d && (await confirmBox("Delete this file?", "Events using it will lose the image.", "Delete", true))) { try { await API.deleteMedia(items[+d.dataset.del]); toast("File deleted."); route_(); } catch (x) { toast(x.message, true); } }
    };
  };

  routes.registrations = async function (v) {
    var rows = await API.regs(), evs = await API.events();
    var payments = [], refunds = [], refundError = "";
    if (isSuper() && !DEMO) {
      try { var data = await Promise.all([API.payments(), API.refunds()]); payments = data[0]; refunds = data[1]; }
      catch (error) { refundError = error.message || "Request failed."; }
    }
    function savedKey(payment) { return "ph_refund_retry_" + me.id + "_" + payment.id; }
    function savedRequest(payment) {
      try { return JSON.parse(sessionStorage.getItem(savedKey(payment)) || "null"); }
      catch (error) { throw new Error("Refund retry storage is unavailable. Refunds cannot be submitted safely."); }
    }
    function amountText(value) {
      var amount = Number(value);
      if (!Number.isSafeInteger(amount) || amount < 0) return "Unavailable";
      var digits = String(amount).padStart(3, "0");
      return digits.slice(0, -2) + "." + digits.slice(-2);
    }
    function paymentMarkup(payment) {
      var history = refunds.filter(function (r) { return r.payment_id === payment.id; });
      var remaining = Number(payment.amount) - history.filter(function (r) { return r.status === "processed"; }).reduce(function (sum, r) { return sum + Number(r.amount); }, 0);
      var pending = history.filter(function (r) { return ["requested", "pending", "processing", "needs_attention"].indexOf(r.status) >= 0; })[0];
      var saved;
      try { saved = savedRequest(payment); } catch (error) { return '<div class="alert bad">' + esc(error.message) + "</div>"; }
      var details = '<div class="s">' + esc(payment.currency) + " " + esc(amountText(payment.amount)) + " &middot; " + esc(payment.status) + "</div>";
      details += history.map(function (r) {
        return '<div class="s">Refund ' + esc(payment.currency) + " " + esc(amountText(r.amount)) + " &middot; " + esc(r.refund_type) + " &middot; " + esc(r.status) + " &middot; " + esc(r.reason) + " &middot; " + esc(fmtDT(r.created_at)) + "</div>";
      }).join("");
      if (saved) {
        return details + '<button type="button" class="btn btn-ghost btn-sm" data-refund-retry="' + esc(payment.id) + '">Retry saved refund request</button>' +
          (pending ? ' <button type="button" class="btn btn-ghost btn-sm" data-refund-sync="' + esc(payment.id) + '" data-reference="' + esc(pending.provider_reference) + '">Refresh refund status</button>' : "");
      }
      if (pending) {
        return details + '<button type="button" class="btn btn-ghost btn-sm" data-refund-sync="' + esc(payment.id) + '" data-reference="' + esc(pending.provider_reference) + '">Refresh refund status</button>';
      }
      if (!payment.verified_at || ["successful", "partially_refunded", "review_required"].indexOf(payment.status) < 0 ||
          !Number.isSafeInteger(remaining) || remaining <= 0) return details;
      return details + '<form data-refund-form="' + esc(payment.id) + '"><div class="field"><label>Refund amount (' + esc(payment.currency) + ')<input name="amount" type="text" inputmode="decimal" value="' + esc(amountText(remaining)) + '" required></label></div><div class="field"><label>Reason<input name="reason" maxlength="1000" required></label></div><button class="btn btn-danger btn-sm">Request refund</button></form>';
    }
    v.innerHTML = header("Registrations", "Participants registered through the event pages.") +
      (refundError ? '<div class="alert bad">Refund details could not be loaded: ' + esc(refundError) + "</div>" : "") +
      (rows.length ? '<div class="tw"><table><thead><tr><th>Participant</th><th>Event</th><th>Status</th><th>Payment</th><th>Date</th>' + (isSuper() ? "<th>Refunds</th>" : "") + '</tr></thead><tbody>' + rows.map(function (r) { var e = evs.filter(function (x) { return x.id === r.event_id; })[0]; return "<tr><td><div class=\"t\">" + esc(r.participant_name) + '</div><div class="s">' + esc(r.email) + " " + esc(r.phone) + "</div></td><td>" + esc(e ? e.title : "-") + "</td><td>" + esc(r.registration_status === "confirmed" ? "Confirmed" : r.registration_status === "pending" && r.payment_status === "pending" ? "Awaiting payment" : r.registration_status) + "</td><td>" + esc(r.payment_status === "not_required" ? "Not required" : r.payment_status) + "</td><td>" + esc(fmtDT(r.created_at)) + "</td>" + (isSuper() ? "<td>" + payments.filter(function (p) { return p.registration_id === r.id; }).map(paymentMarkup).join("") + "</td>" : "") + "</tr>"; }).join("") + "</tbody></table></div>" : '<div class="card empty"><h3>No registrations yet</h3>Registrations submitted from published event pages will appear here.</div>');
    v.addEventListener("submit", async function (event) {
      var form = event.target.closest("[data-refund-form]");
      if (!form) return;
      event.preventDefault();
      var payment = payments.filter(function (p) { return p.id === form.dataset.refundForm; })[0];
      var button = $("button", form);
      if (button.disabled) return;
      button.disabled = true;
      try {
        var amount = form.elements.amount.value.trim(), match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount);
        if (!match) throw new Error("Enter an amount with at most two decimal places.");
        var minor = BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0"));
        if (minor <= 0n || minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Enter a valid refund amount.");
        var remaining = Number(payment.amount) - refunds.filter(function (r) { return r.payment_id === payment.id && r.status === "processed"; }).reduce(function (sum, r) { return sum + Number(r.amount); }, 0);
        if (!Number.isSafeInteger(remaining) || minor > BigInt(remaining)) throw new Error("Refund exceeds the remaining balance.");
        var reason = form.elements.reason.value.trim();
        if (!reason) throw new Error("Enter a refund reason.");
        if (!(await confirmBox("Request refund?", "Request " + payment.currency + " " + amountText(Number(minor)) + "? The ticket remains valid unless a full refund is processed.", "Request refund", true))) { button.disabled = false; return; }
        if (!window.crypto || !window.crypto.randomUUID) throw new Error("Secure refund references are unavailable in this browser.");
        var payload = { action: "request", payment_id: payment.id, amount: Number(minor), reason: reason, reference: "rf-" + window.crypto.randomUUID() };
        try {
          sessionStorage.setItem(savedKey(payment), JSON.stringify(payload));
          if (!sessionStorage.getItem(savedKey(payment))) throw new Error("Could not save refund retry.");
        } catch (error) { throw new Error("Refund retry storage is unavailable. Refunds cannot be submitted safely."); }
        var result = await API.refund(payload);
        sessionStorage.removeItem(savedKey(payment));
        toast("Refund status: " + result.status + ".");
        route_();
      } catch (error) {
        toast(error.message || "Refund outcome could not be confirmed.", true);
        button.disabled = false;
        route_();
      }
    });
    v.addEventListener("click", async function (event) {
      var button = event.target.closest("[data-refund-retry], [data-refund-sync]");
      if (!button) return;
      var payment = payments.filter(function (p) { return p.id === (button.dataset.refundRetry || button.dataset.refundSync); })[0];
      button.disabled = true;
      try {
        var payload = button.dataset.refundRetry ? savedRequest(payment) : { action: "reconcile", payment_id: payment.id, reference: button.dataset.reference };
        if (!payload) throw new Error("The saved refund request is unavailable. Refresh the registration list.");
        var result = await API.refund(payload);
        if (button.dataset.refundRetry) sessionStorage.removeItem(savedKey(payment));
        toast("Refund status: " + result.status + ".");
        route_();
      } catch (error) { toast(error.message || "Refund outcome could not be confirmed.", true); button.disabled = false; }
    });
  };

  routes.consultations = async function (v, args) {
    if (!isManager()) { v.innerHTML = '<div class="alert bad">You are not authorised to manage consultation bookings.</div>'; return; }
    function settle(request) {
      return request.then(function (value) { return { value: value }; }, function (error) { return { error: error }; });
    }
    var result = await Promise.all([
      settle(API.consultation("bookings")),
      settle(API.consultation("types")),
      settle(API.consultation("availability")),
      settle(API.consultation("settings"))
    ]);
    if (result[0].error) {
      v.innerHTML = header("Consultations", "Review booking requests, manage appointments and configure availability.") +
        '<div class="alert bad">Could not load consultation bookings: ' + esc(result[0].error.message || "Request failed.") + '</div>';
      return;
    }
    var bookings = result[0].value || [], types = result[1].value || [], hours = result[2].value || [], settings = result[3].value || {};
    var typesError = result[1].error ? '<div class="alert bad">Could not load consultation types: ' + esc(result[1].error.message || "Request failed.") + '</div>' : "";
    var availabilityError = result[2].error ? '<div class="alert bad">Could not load availability: ' + esc(result[2].error.message || "Request failed.") + '</div>' : "";
    var settingsError = result[3].error ? '<div class="alert bad">Could not load booking settings: ' + esc(result[3].error.message || "Request failed.") + '</div>' : "";
    var weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var typeForms = types.map(function (item) {
      return '<form class="card consult-type-form" data-id="' + esc(item.id) + '"><div class="grid2"><div class="field"><label>Name</label><input name="name" value="' + esc(item.name) + '" maxlength="100" required></div><div class="field"><label>Duration</label><select name="duration_minutes">' + [15,30,45,60,90,120,180,240].map(function (n) { return '<option value="' + n + '"' + (+item.duration_minutes === n ? " selected" : "") + ">" + n + " minutes</option>"; }).join("") + '</select></div></div><div class="field"><label>Description</label><textarea name="description" rows="2" maxlength="500">' + esc(item.description) + '</textarea></div><label class="consult-inline"><input type="checkbox" name="active" ' + (item.active ? "checked" : "") + '> Available to book</label> <button class="btn btn-ghost btn-sm">Save type</button></form>';
    }).join("");
    var hoursHtml = hours.map(function (item) {
      return '<div class="consult-hour"><span><b>' + esc(item.specific_date || weekdays[Number(item.day_of_week)]) + (item.specific_date ? " (date override)" : "") + '</b><small>' + (item.is_available ? esc(String(item.start_time).slice(0, 5) + "–" + String(item.end_time).slice(0, 5)) : "Closed") + '</small></span><button type="button" class="btn btn-danger btn-sm" data-hour-delete="' + esc(item.id) + '">Remove</button></div>';
    }).join("");
    var bookingPageUrl = "https://naby-s.github.io/psalmshouse-website/book-consultation.html";
    v.innerHTML = header("Consultations", "Review booking requests, manage appointments and configure availability.") +
      '<section class="card"><div class="consult-section-head"><div><h2>Booking requests</h2><p>Appointment times are shown in Africa/Accra.</p></div><a class="btn btn-ghost btn-sm" href="' + esc(bookingPageUrl) + '" target="_blank" rel="noopener">Open booking page</a></div><div class="tools"><label>Status <select id="consult-status"><option value="">All statuses</option>' + ["pending","confirmed","rescheduled","cancelled","completed","rejected"].map(function (s) { return '<option value="' + s + '">' + s.charAt(0).toUpperCase() + s.slice(1) + "</option>"; }).join("") + '</select></label><label>Date <input id="consult-date" type="date"></label><span id="consult-count"></span></div><div id="consult-bookings"></div></section>' +
      '<section class="card"><h2>Consultation types</h2><p class="hint">Update existing types or add a new consultation.</p>' + typesError + typeForms + '<form class="card consult-type-form" data-id=""><h3>Add a consultation type</h3><div class="grid2"><div class="field"><label>Name</label><input name="name" maxlength="100" required></div><div class="field"><label>Duration</label><select name="duration_minutes">' + [15,30,45,60,90,120,180,240].map(function (n) { return '<option value="' + n + '"' + (n === 30 ? " selected" : "") + ">" + n + " minutes</option>"; }).join("") + '</select></div></div><div class="field"><label>Description</label><textarea name="description" rows="2" maxlength="500"></textarea></div><button class="btn btn-primary btn-sm">Add consultation type</button></form></section>' +
      '<section class="card"><h2>Working hours and date overrides</h2><p class="hint">A date-specific entry overrides recurring weekly availability for that date.</p>' + availabilityError + '<form id="consult-hours-form"><div class="grid3"><div class="field"><label>Weekly day</label><select name="day_of_week">' + weekdays.map(function (day, index) { return '<option value="' + index + '">' + day + "</option>"; }).join("") + '</select></div><div class="field"><label>Start time</label><input name="start_time" type="time" value="09:00"></div><div class="field"><label>End time</label><input name="end_time" type="time" value="17:00"></div></div><div class="grid2"><div class="field"><label>Specific date (optional)</label><input name="specific_date" type="date"></div><div class="field"><label>Availability</label><select name="closed"><option value="false">Available during these hours</option><option value="true">Closed all day</option></select></div></div><button class="btn btn-primary btn-sm">Add availability</button></form><div class="consult-hours-list">' + (hoursHtml || '<p class="hint">No availability configured.</p>') + '</div></section>' +
      '<section class="card"><h2>Booking settings</h2>' + (settingsError || '<form id="consult-settings-form"><div class="grid3"><div class="field"><label>Minimum notice (hours)</label><input name="booking_notice_hours" type="number" min="0" max="720" value="' + esc(settings.booking_notice_hours) + '" required></div><div class="field"><label>Booking window (days)</label><input name="booking_window_days" type="number" min="1" max="365" value="' + esc(settings.booking_window_days) + '" required></div><div class="field"><label>Buffer (minutes)</label><input name="buffer_minutes" type="number" min="0" max="240" value="' + esc(settings.buffer_minutes) + '" required></div></div><div class="field"><label>Administrator notification email</label><input name="administrator_email" type="email" value="' + esc(settings.administrator_email) + '" required></div><p class="hint">Timezone: Africa/Accra · Approval: manual</p><button class="btn btn-primary btn-sm">Save settings</button></form>') + '</section>';

    function renderBookings() {
      var selectedStatus = $("#consult-status").value, selectedDate = $("#consult-date").value;
      var rows = bookings.filter(function (booking) {
        return (!selectedStatus || booking.status === selectedStatus) &&
          (!selectedDate || isoToZoned(booking.starts_at, "Africa/Accra").d === selectedDate);
      });
      $("#consult-count").textContent = rows.length + (rows.length === 1 ? " booking" : " bookings");
      $("#consult-bookings").innerHTML = rows.length ? rows.map(function (booking) {
        var typeName = booking.consultation_types ? booking.consultation_types.name : "Consultation";
        var buttons = "";
        if (["pending","rescheduled"].indexOf(booking.status) >= 0) buttons += '<button type="button" class="btn btn-primary btn-sm" data-consult-action="approve" data-id="' + esc(booking.id) + '">Approve</button>';
        if (booking.status === "pending") buttons += '<button type="button" class="btn btn-danger btn-sm" data-consult-action="reject" data-id="' + esc(booking.id) + '">Reject</button>';
        if (["pending","confirmed","rescheduled"].indexOf(booking.status) >= 0) buttons += '<button type="button" class="btn btn-ghost btn-sm" data-consult-action="reschedule" data-id="' + esc(booking.id) + '">Reschedule</button><button type="button" class="btn btn-danger btn-sm" data-consult-action="cancel" data-id="' + esc(booking.id) + '">Cancel</button>';
        if (["confirmed","rescheduled"].indexOf(booking.status) >= 0) buttons += '<button type="button" class="btn btn-ghost btn-sm" data-consult-action="complete" data-id="' + esc(booking.id) + '">Complete</button>';
        if (["cancelled","completed"].indexOf(booking.status) >= 0) buttons += '<button type="button" class="btn btn-danger btn-sm" data-consult-action="delete" data-id="' + esc(booking.id) + '">Delete</button>';
        buttons += '<button type="button" class="btn btn-ghost btn-sm" data-consult-action="meeting" data-id="' + esc(booking.id) + '">Meeting link</button><button type="button" class="btn btn-ghost btn-sm" data-consult-action="notes" data-id="' + esc(booking.id) + '">Private notes</button>';
        return '<article class="card consult-booking" data-booking-id="' + esc(booking.id) + '"><div class="consult-booking-top"><div><h3>' + esc(booking.full_name) + '</h3><span>' + esc(booking.email) + " · " + esc(booking.phone) + '</span></div><span class="badge s-' + esc(booking.status) + '">' + esc(booking.status) + '</span></div><div class="consult-booking-meta"><span><b>' + esc(typeName) + '</b></span><span>' + esc(fmtDT(booking.starts_at, "Africa/Accra")) + ' · ' + esc(booking.duration_minutes) + ' min</span><span>Topic: ' + esc(booking.topic) + '</span>' + (booking.organization ? '<span>Organization: ' + esc(booking.organization) + '</span>' : "") + '</div><details><summary>Request details and private notes</summary><p>' + esc(booking.description) + '</p><p><b>Private notes:</b> ' + esc(booking.admin_notes || "None") + '</p>' + (booking.meeting_url ? '<p><a href="' + esc(booking.meeting_url) + '" target="_blank" rel="noopener">Open meeting link</a></p>' : "") + '</details><div class="acts">' + buttons + '</div></article>';
      }).join("") : '<div class="card empty"><h3>No matching bookings</h3>Try a different status or date filter.</div>';
    }
    renderBookings();
    if (args && args[0]) {
      var bookingExists = bookings.some(function (item) { return item.id === args[0]; });
      if (bookingExists) {
        window.requestAnimationFrame(function () {
          var cards = Array.prototype.slice.call($("#consult-bookings").querySelectorAll("[data-booking-id]"));
          var card = cards.filter(function (item) { return item.dataset.bookingId === args[0]; })[0];
          if (card) { card.classList.add("notification-focus"); card.scrollIntoView({ behavior: "smooth", block: "center" }); }
        });
      } else {
        toast("That booking is no longer available in the dashboard.", true);
      }
    }
    $("#consult-status").onchange = renderBookings;
    $("#consult-date").onchange = renderBookings;

    v.addEventListener("submit", async function (event) {
      var form = event.target.closest(".consult-type-form, #consult-hours-form, #consult-settings-form");
      if (!form) return;
      event.preventDefault();
      var values = new FormData(form), payload;
      try {
        if (form.matches(".consult-type-form")) {
          payload = { action: "save_type", id: form.dataset.id || null, name: String(values.get("name") || "").trim(), description: String(values.get("description") || "").trim(), duration_minutes: Number(values.get("duration_minutes")), active: form.dataset.id ? values.has("active") : true };
        } else if (form.id === "consult-hours-form") {
          payload = { action: "add_availability", day_of_week: Number(values.get("day_of_week")), specific_date: String(values.get("specific_date") || "") || null, is_available: values.get("closed") !== "true", start_time: values.get("start_time"), end_time: values.get("end_time") };
        } else {
          payload = { action: "save_settings", booking_notice_hours: Number(values.get("booking_notice_hours")), booking_window_days: Number(values.get("booking_window_days")), buffer_minutes: Number(values.get("buffer_minutes")), administrator_email: String(values.get("administrator_email") || "").trim() };
        }
        await API.consultation(null, payload);
        toast("Consultation settings saved.");
        route_();
      } catch (error) { toast(error.message, true); }
    });
    v.addEventListener("click", async function (event) {
      var remove = event.target.closest("[data-hour-delete]");
      if (remove) {
        if (!(await confirmBox("Remove availability?", "Clients will no longer be able to book this period.", "Remove", true))) return;
        try { await API.consultation(null, { action: "delete_availability", id: remove.dataset.hourDelete }); toast("Availability removed."); route_(); }
        catch (error) { toast(error.message, true); }
        return;
      }
      var button = event.target.closest("[data-consult-action]");
      if (!button) return;
      var booking = bookings.find(function (item) { return item.id === button.dataset.id; });
      if (!booking) return;
      var action = button.dataset.consultAction, payload = { action: action, booking_id: booking.id };
      if (action === "reschedule") {
        var local = isoToZoned(booking.starts_at, "Africa/Accra");
        var value = prompt("New appointment date and time in Accra (YYYY-MM-DDTHH:mm):", local.d + "T" + local.t);
        if (!value) return;
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) { toast("Use YYYY-MM-DDTHH:mm.", true); return; }
        payload.starts_at = zonedToIso(value.slice(0, 10), value.slice(11), "Africa/Accra");
      } else if (action === "notes") {
        payload.admin_notes = prompt("Private administrative notes:", booking.admin_notes || "");
        if (payload.admin_notes === null) return;
      } else if (action === "meeting") {
        payload.meeting_url = prompt("HTTPS meeting link:", booking.meeting_url || "");
        if (payload.meeting_url === null) return;
      } else if (action === "delete") {
        var typeName = booking.consultation_types ? booking.consultation_types.name : "Consultation";
        var description = "Delete " + booking.full_name + "'s " + typeName + " on " + fmtDT(booking.starts_at, "Africa/Accra") + " (" + booking.status + ")? This permanently removes the booking record only; it will not delete a Google Calendar event.";
        if (!(await confirmBox("Delete consultation booking?", description, "Delete booking", true))) return;
        payload.action = "delete_booking";
      } else {
        var labels = { approve: "Approve this request?", reject: "Reject this request?", cancel: "Cancel this appointment?", complete: "Mark this consultation completed?" };
        if (!(await confirmBox("Update consultation", labels[action], "Continue", action === "reject" || action === "cancel"))) return;
      }
      button.disabled = true;
      try {
        var result = await API.consultation(null, payload);
        if (action === "delete") {
          toast("Consultation booking deleted.");
        } else {
          (result.warnings || []).forEach(function (warning) { toast(warning, true); });
          if (!result.warnings || !result.warnings.length) toast("Consultation updated.");
        }
        route_();
      } catch (error) { toast(error.message, true); button.disabled = false; }
    });
  };

  routes.notifications = async function (v) {
    var items = cache.notifications = await API.notifications();
    renderNotificationBell(items, "");
    v.innerHTML = header("Notifications", "Review recent consultations, contact enquiries and important system activity.",
      '<button type="button" class="btn btn-ghost btn-sm" data-notification-mark-all ' + (items.some(function (item) { return !item.read_at; }) ? "" : "disabled") + '>Mark all as read</button>') +
      (items.length ? '<div class="notification-history">' + items.map(function (item) { return notificationMarkup(item, false); }).join("") + '</div>' : '<div class="card empty"><h3>No notifications yet</h3>New consultation bookings and contact enquiries will appear here.</div>');
    v.addEventListener("click", async function (event) {
      var markAll = event.target.closest("[data-notification-mark-all]");
      if (markAll) {
        markAll.disabled = true;
        try { await API.markAllNotificationsRead(); await refreshNotificationBell(); route_(); }
        catch (error) { toast(error.message, true); markAll.disabled = false; }
        return;
      }
      var markOne = event.target.closest("[data-notification-mark-one]");
      if (markOne) {
        markOne.disabled = true;
        try { await API.markNotificationRead(markOne.dataset.notificationMarkOne); await refreshNotificationBell(); route_(); }
        catch (error) { toast(error.message, true); markOne.disabled = false; }
        return;
      }
      var notification = event.target.closest("[data-notification-id]");
      if (!notification) return;
      event.preventDefault();
      var target = notification.getAttribute("href");
      try { await API.markNotificationRead(notification.dataset.notificationId); await refreshNotificationBell(); }
      catch (error) { toast(error.message, true); }
      location.hash = target;
    });
  };

  routes.enquiries = async function (v, args) {
    var enquiryId = args && args[0];
    if (enquiryId) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(enquiryId)) {
        v.innerHTML = header("Contact enquiry", "", '<a class="btn btn-ghost btn-sm" href="#/enquiries">Back to enquiries</a>') +
          '<div class="alert bad">This enquiry link is invalid.</div>';
        return;
      }
      var enquiry = await API.contactEnquiry(enquiryId);
      if (!enquiry) {
        v.innerHTML = header("Contact enquiry", "", '<a class="btn btn-ghost btn-sm" href="#/enquiries">Back to enquiries</a>') +
          '<div class="alert bad">This enquiry could not be found.</div>';
        return;
      }
      v.innerHTML = header("Contact enquiry", notificationTimestamp(enquiry.submitted_at),
        '<a class="btn btn-ghost btn-sm" href="#/enquiries">Back to enquiries</a>') +
        '<article class="card enquiry-detail"><h2>' + esc(enquiry.subject) + '</h2><p><b>From:</b> ' + esc(enquiry.sender_name) + '</p><p><b>Email:</b> <a href="mailto:' + esc(enquiry.email) + '">' + esc(enquiry.email) + '</a></p>' +
        (enquiry.phone ? '<p><b>Phone:</b> ' + esc(enquiry.phone) + '</p>' : "") +
        (enquiry.organization ? '<p><b>Organization:</b> ' + esc(enquiry.organization) + '</p>' : "") +
        '<p><b>Service:</b> ' + esc(enquiry.service) + '</p><hr><p class="enquiry-message">' + esc(enquiry.message) + '</p></article>';
      return;
    }

    var enquiries = await API.contactEnquiries();
    v.innerHTML = header("Contact Enquiries", "Website messages successfully delivered to the team.") +
      (enquiries.length ? '<div class="enquiry-list">' + enquiries.map(function (item) {
        return '<a class="card enquiry-card" href="#/enquiries/' + esc(item.id) + '"><span class="enquiry-card-top"><b>' + esc(item.sender_name) + '</b><time datetime="' + esc(item.submitted_at) + '">' + esc(notificationTimestamp(item.submitted_at)) + '</time></span><strong>' + esc(item.subject) + '</strong><span>' + esc(item.email) + ' · ' + esc(item.service) + '</span><p>' + esc(item.message) + '</p></a>';
      }).join("") + '</div>' : '<div class="card empty"><h3>No contact enquiries yet</h3>Successfully submitted website messages will appear here.</div>');
  };

  routes.administrators = async function (v) {
    var rows = await API.users();
    v.innerHTML = header("Administrators", "Manage who can use this dashboard and what they can do.") +
      '<div class="note"><b>Adding someone:</b> ' + (DEMO ? "in the live system, invite them from Supabase (Authentication, Users, Invite). They appear here as Editors and you promote them." : "invite them from Supabase (Authentication, Users, Invite). They appear here as Editors and you can promote them.") + "</div>" +
      '<div class="tw"><table><thead><tr><th>Name</th><th>Role</th><th>Active</th><th></th></tr></thead><tbody>' + rows.map(function (u) { var self = u.id === me.id; return '<tr><td><div class="t">' + esc(u.full_name) + (self ? " (you)" : "") + '</div><div class="s">' + esc(u.email) + '</div></td><td><select data-role="' + u.id + '" ' + (self ? "disabled" : "") + ">" + Object.keys(ROLES).map(function (k) { return '<option value="' + k + '"' + (u.role === k ? " selected" : "") + ">" + ROLES[k] + "</option>"; }).join("") + '</select></td><td><label class="radios"><label><input type="checkbox" data-act="' + u.id + '" ' + (u.active ? "checked" : "") + " " + (self ? "disabled" : "") + '> Active</label></label></td><td><div class="acts">' + (self ? "" : '<button class="btn btn-danger btn-sm" data-del="' + u.id + '">Remove</button>') + "</div></td></tr>"; }).join("") + "</tbody></table></div>" +
      '<div class="card" style="margin-top:1.3rem"><h2>What each role can do</h2><ul class="list"><li><span><b>Super Administrator</b></span><small>Everything, including administrators and settings</small></li><li><span><b>Event Administrator</b></span><small>Create, edit, publish, cancel and delete events; categories; media</small></li><li><span><b>Editor</b></span><small>Create drafts, edit drafts, submit for approval</small></li></ul></div>';
    v.onchange = async function (e) { var r = e.target.closest("[data-role]"), a = e.target.closest("[data-act]"); try { if (r) { await API.updateUser(r.dataset.role, { role: r.value }); toast("Role updated."); } if (a) { await API.updateUser(a.dataset.act, { active: a.checked }); toast(a.checked ? "Account activated." : "Account deactivated."); } } catch (x) { toast(x.message, true); route_(); } };
    v.onclick = async function (e) { var d = e.target.closest("[data-del]"); if (d && (await confirmBox("Remove this administrator?", "They will lose access to the dashboard immediately.", "Remove", true))) { try { await API.deleteUser(d.dataset.del); toast("Administrator removed."); route_(); } catch (x) { toast(x.message, true); } } };
  };

  routes.logs = async function (v) {
    var rows = await API.logs();
    v.innerHTML = header("Activity Logs", "Who changed what, and when.") + '<div class="tools"><input class="grow" id="lq" type="search" placeholder="Filter activity" aria-label="Filter activity"></div><div id="lt"></div>';
    function draw() { var q = $("#lq").value.toLowerCase(), l = rows.filter(function (r) { return !q || (r.who + r.action + r.entity_type + r.details).toLowerCase().indexOf(q) >= 0; }); $("#lt").innerHTML = l.length ? '<div class="tw"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead><tbody>' + l.map(function (r) { return "<tr><td>" + esc(fmtDT(r.timestamp)) + "</td><td>" + esc(r.who || "System") + "</td><td>" + esc(r.action) + " " + esc(r.entity_type) + "</td><td>" + esc(r.details) + "</td></tr>"; }).join("") + "</tbody></table></div>" : '<div class="card empty"><h3>No activity</h3></div>'; }
    $("#lq").oninput = draw; draw();
  };

  routes.settings = async function (v) {
    v.innerHTML = header("Settings", "Connection, defaults and your account.") +
      '<div class="card"><h2>Connection</h2><ul class="list"><li><span>Database</span>' + (LIVE ? '<span class="badge s-published">Connected</span>' : '<span class="badge s-pending">Demo mode</span>') + '</li><li><span>Default time zone</span><small>Africa/Accra</small></li><li><span>Default currency</span><small>GHS</small></li><li><span>Public events page</span><a href="' + esc(PUB()) + '" target="_blank" rel="noopener">Open</a></li></ul></div>' +
      '<form class="card" id="pf" novalidate><h2>Change your password</h2>' + (LIVE ? '<div class="field" data-f="p1"><label for="p1">New password</label><input id="p1" type="password" autocomplete="new-password"><span class="err"></span></div><div class="field" data-f="p2"><label for="p2">Repeat new password</label><input id="p2" type="password" autocomplete="new-password"><span class="err"></span></div><button class="btn btn-primary btn-sm">Update password</button>' : "<p>Available once the database is connected.</p>") + "</form>";
    var pf = $("#pf"); if (pf && LIVE) pf.onsubmit = async function (e) {
      e.preventDefault(); var a = $("#p1").value, b = $("#p2").value, m1 = a.length < 10 ? "Use at least 10 characters." : "", m2 = a !== b ? "The passwords do not match." : "";
      [["p1", m1], ["p2", m2]].forEach(function (x) { var f = $("#" + x[0]).closest(".field"); f.classList.toggle("invalid", !!x[1]); $(".err", f).textContent = x[1]; }); if (m1 || m2) return;
      try { await API.setPassword(a); toast("Password updated."); pf.reset(); } catch (x) { toast(x.message, true); }
    };
  };

  /* ================= start ================= */
  (async function () {
    try { me = await API.restore(); } catch (e) { me = null; }
    if (/type=recovery/.test(location.hash)) return loginView("login");
    if (!location.hash) location.hash = "#/overview";
    route_();
  })();
})();
