/* PsalmsHouse Consultancy: public PHC Research Institute (listing + detail) */
(function () {
  "use strict";
  var CFG = window.PH_CONFIG || {};
  var LIVE = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
  var DEMO = !LIVE && !!CFG.DEMO;
  var KEY = "ph_demo_db_v1";
  var mem = null;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function $(s, r) { return (r || document).querySelector(s); }
  function functionError(error, name) {
    if (error instanceof TypeError && /fetch/i.test(error.message)) {
      return "Could not reach the Supabase " + name + " function. Confirm it is deployed to the project configured for this website and that ALLOWED_ORIGIN matches this site's exact URL.";
    }
    return error.message || "The request could not be completed. Please try again.";
  }
  function createRegistrationSuccessDialog() {
    var dialog = document.createElement("dialog");
    dialog.className = "registration-success-dialog";
    dialog.setAttribute("aria-labelledby", "registration-success-title");
    dialog.setAttribute("aria-describedby", "registration-success-message");
    dialog.innerHTML = '<div class="registration-success-icon" aria-hidden="true"><svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="22" stroke="currentColor" stroke-width="3"/><path d="m14 24 7 7 14-15" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg></div><h2 id="registration-success-title">Registration done!</h2><p id="registration-success-message"></p><button class="btn btn-brand" type="button">Close</button>';
    document.body.appendChild(dialog);
    var heading = $(".ev-detail h1");
    dialog.querySelector("button").addEventListener("click", function () { dialog.close(); });
    dialog.addEventListener("close", function () {
      if (heading) {
        heading.setAttribute("tabindex", "-1");
        heading.focus();
      }
    });
    return {
      dialog: dialog,
      message: $("#registration-success-message", dialog)
    };
  }

  /* ---------- demo database (sample data, kept in this browser only) ---------- */
  function seed() {
    var d = 864e5, now = Date.now(), at = function (days, h, m) { var t = new Date(now + days * d); t.setUTCHours(h, m || 0, 0, 0); return t.toISOString(); };
    var cats = ["Workshops", "Masterclasses", "Webinars", "Professional Briefings", "Training Programmes", "Conferences", "Other Events"].map(function (n, i) { return { id: "c" + (i + 1), name: n, description: "" }; });
    function ev(i, o) {
      return Object.assign({ id: "e" + i, description: "", short_description: "", category_id: "c2", poster_url: null, organiser: "PsalmsHouse Consultancy", timezone: "Africa/Accra", event_type: "online", venue: "", venue_address: "", meeting_platform: "Google Meet", meeting_url: "https://meet.google.com/", is_paid: false, registration_fee: 0, currency: "GHS", registration_url: "", registration_deadline: null, max_participants: null, contact_info: "info@psalmshouse.com", speaker_name: "", speaker_bio: "", speaker_photo_url: null, attachments: [], status: "published", publication_datetime: null, source: "manual", google_calendar_event_id: null, created_by: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }, o);
    }
    return {
      categories: cats,
      events: [
        ev(1, { title: "Sample: Corporate Governance Masterclass", slug: "sample-corporate-governance-masterclass", short_description: "A sample upcoming event showing how a published event appears on the website.", description: "This is sample content created in demo mode.\n\nReplace it by connecting the database and publishing real events from the admin dashboard.", start_datetime: at(12, 10), end_datetime: at(12, 15), is_paid: true, registration_fee: 350, registration_url: "https://example.com/register", speaker_name: "Sample Speaker", speaker_bio: "Sample biography.", category_id: "c2" }),
        ev(2, { title: "Sample: Financial Reporting Briefing", slug: "sample-financial-reporting-briefing", short_description: "A sample hybrid briefing.", description: "Sample content.", start_datetime: at(26, 9), end_datetime: at(26, 12), event_type: "hybrid", venue: "Cantonments, Accra", venue_address: "P. O. Box CT 10898, Cantonments, Accra", category_id: "c4" }),
        ev(3, { title: "Sample: Risk Management Webinar", slug: "sample-risk-management-webinar", short_description: "A sample past webinar.", description: "Sample content.", start_datetime: at(-20, 18), end_datetime: at(-20, 19), category_id: "c3" }),
        ev(4, { title: "Sample: Draft Workshop (not public)", slug: "sample-draft-workshop", status: "draft", start_datetime: at(40, 9), end_datetime: at(40, 13), category_id: "c1" })
      ],
      registrations: [], logs: [], users: []
    };
  }
  function db() {
    if (mem) return mem;
    try { var s = JSON.parse(localStorage.getItem(KEY)); if (s && s.events) return (mem = s); } catch (e) {}
    mem = seed();
    try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch (e) {}
    return mem;
  }

  /* ---------- rules ---------- */
  function visible(e) {
    var n = Date.now();
    return e.status === "published" || e.status === "cancelled" || (e.status === "scheduled" && e.publication_datetime && new Date(e.publication_datetime).getTime() <= n);
  }
  function phase(e) {
    if (e.status === "cancelled") return "cancelled";
    var n = Date.now();
    if (n < new Date(e.start_datetime).getTime()) return "upcoming";
    if (n <= new Date(e.end_datetime).getTime()) return "ongoing";
    return "past";
  }
  var PHASE_LABEL = { upcoming: "Upcoming", ongoing: "Happening now", past: "Past event", cancelled: "Cancelled" };

  function fetchEvents() {
    if (LIVE) {
      return fetch(CFG.SUPABASE_URL + "/rest/v1/events?select=*,categories(name)&order=start_datetime.asc", { headers: { apikey: CFG.SUPABASE_ANON_KEY, Authorization: "Bearer " + CFG.SUPABASE_ANON_KEY } })
        .then(function (r) { if (!r.ok) throw new Error("load"); return r.json(); })
        .then(function (rows) { return rows.map(function (r) { r.category = r.categories ? r.categories.name : "Other Events"; return r; }); });
    }
    if (DEMO) {
      var d = db(), names = {}; d.categories.forEach(function (c) { names[c.id] = c.name; });
      return Promise.resolve(d.events.filter(visible).map(function (e) { return Object.assign({}, e, { category: names[e.category_id] || "Other Events" }); }));
    }
    return Promise.resolve([]);
  }

  /* ---------- formatting (always in the event's own time zone) ---------- */
  function fmt(iso, tz, o) { try { return new Intl.DateTimeFormat("en-GB", Object.assign({ timeZone: tz }, o)).format(new Date(iso)); } catch (e) { return new Date(iso).toUTCString(); } }
  function dayKey(iso, tz) { return fmt(iso, tz, { year: "numeric", month: "2-digit", day: "2-digit" }); }
  function when(e) {
    var tz = e.timezone || "Africa/Accra", D = { weekday: "short", day: "numeric", month: "short", year: "numeric" }, T = { hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short" };
    var t = function (i) { return fmt(i, tz, T).replace(/\b(am|pm)\b/, function (m) { return m.toUpperCase(); }); };
    if (dayKey(e.start_datetime, tz) === dayKey(e.end_datetime, tz)) return fmt(e.start_datetime, tz, D) + ", " + t(e.start_datetime).replace(/ [A-Z+0-9:]+$/, "") + " – " + t(e.end_datetime);
    return fmt(e.start_datetime, tz, D) + " – " + fmt(e.end_datetime, tz, D);
  }
  function where(e) {
    var p = e.meeting_platform || "Online";
    if (e.event_type === "physical") return e.venue || "To be announced";
    if (e.event_type === "hybrid") return (e.venue || "Venue to be announced") + " · Online";
    return "Online · " + p;
  }
  function fee(e) { return e.is_paid && Number(e.registration_fee) > 0 ? e.currency + " " + Number(e.registration_fee).toLocaleString("en-GB") : "Free"; }
  function poster(e) {
    if (e.poster_url) return e.poster_url;
    var words = String(e.title).split(" "), lines = [], cur = "";
    words.forEach(function (w) { if ((cur + " " + w).trim().length > 20) { lines.push(cur); cur = w; } else cur = (cur + " " + w).trim(); });
    if (cur) lines.push(cur);
    var t = lines.slice(0, 4).map(function (l, i) { return '<text x="60" y="' + (520 + i * 64) + '" font-family="Arial,sans-serif" font-weight="800" font-size="52" fill="#fff">' + esc(l) + "</text>"; }).join("");
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 1000"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0D0066"/><stop offset="1" stop-color="#1800AC"/></linearGradient></defs><rect width="800" height="1000" fill="url(#g)"/><path d="M60 330H110V280H160V230H210V420H60Z" fill="#fff"/><rect x="72" y="350" width="26" height="58" fill="#F07CD8"/><rect x="122" y="304" width="26" height="104" fill="#46C7F7"/><rect x="172" y="256" width="26" height="152" fill="#46C7F7"/><text x="60" y="470" font-family="Arial,sans-serif" font-weight="700" font-size="30" fill="#46C7F7">' + esc((e.category || "").toUpperCase()) + "</text>" + t + '<rect x="60" y="900" width="140" height="8" fill="#F07CD8"/><rect x="200" y="900" width="140" height="8" fill="#46C7F7"/></svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }
  function detailHref(e) { return "event.html?e=" + encodeURIComponent(e.slug); }
  var ICON = {
    cal: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
    pin: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s7-6.2 7-11.5A7 7 0 005 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>',
    arrow: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7M8 7h9v9"/></svg>'
  };

  /* ---------- listing page ---------- */
  function listPage() {
    var root = $("#ev-list"); if (!root) return;
    var state = { cat: "all", q: "", sort: "upcoming", time: "upcoming", view: "list" };
    try { state.view = localStorage.getItem("ph_ev_view") || "list"; } catch (e) {}
    var all = [];

    function counts() {
      var up = all.filter(function (e) { var p = phase(e); return p === "upcoming" || p === "ongoing"; }).length;
      var past = all.filter(function (e) { return phase(e) === "past"; }).length;
      var cats = {}; all.forEach(function (e) { cats[e.category] = 1; });
      $("#st-up").textContent = up; $("#st-cat").textContent = Object.keys(cats).length; $("#st-past").textContent = past;
      return { up: up, past: past };
    }
    function chips() {
      var by = {}; all.forEach(function (e) { by[e.category] = (by[e.category] || 0) + 1; });
      var html = '<button type="button" class="chip' + (state.cat === "all" ? " is-on" : "") + '" data-cat="all">All <b>' + all.length + "</b></button>";
      Object.keys(by).sort().forEach(function (c) { html += '<button type="button" class="chip' + (state.cat === c ? " is-on" : "") + '" data-cat="' + esc(c) + '">' + esc(c) + " <b>" + by[c] + "</b></button>"; });
      $("#ev-chips").innerHTML = html;
    }
    function visibleList() {
      var q = state.q.trim().toLowerCase(), list = all.filter(function (e) {
        var p = phase(e);
        if (state.cat !== "all" && e.category !== state.cat) return false;
        if (state.time === "upcoming" && !(p === "upcoming" || p === "ongoing" || (p === "cancelled" && new Date(e.end_datetime) >= new Date()))) return false;
        if (state.time === "past" && !(p === "past" || (p === "cancelled" && new Date(e.end_datetime) < new Date()))) return false;
        if (q && (e.title + " " + e.description + " " + e.short_description).toLowerCase().indexOf(q) < 0) return false;
        return true;
      });
      var s = function (e) { return new Date(e.start_datetime).getTime(); };
      if (state.sort === "newest") list.sort(function (a, b) { return s(b) - s(a); });
      else if (state.sort === "oldest") list.sort(function (a, b) { return s(a) - s(b); });
      else {
        var now = Date.now();
        list.sort(function (a, b) { var ap = new Date(a.end_datetime) >= now, bp = new Date(b.end_datetime) >= now; if (ap !== bp) return ap ? -1 : 1; return ap ? s(a) - s(b) : s(b) - s(a); });
      }
      return list;
    }
    function card(e) {
      var p = phase(e), tz = e.timezone || "Africa/Accra";
      var badge = '<span class="badge b-' + p + '">' + PHASE_LABEL[p] + "</span>";
      var img = '<img src="' + esc(poster(e)) + '" alt="" loading="lazy">';
      return '<a class="evc ' + (p === "past" || p === "cancelled" ? "is-dim" : "") + '" href="' + esc(detailHref(e)) + '">' +
        '<div class="evc-date"><b>' + fmt(e.start_datetime, tz, { day: "numeric" }) + "</b><span>" + fmt(e.start_datetime, tz, { month: "short" }).toUpperCase() + "</span></div>" +
        '<div class="evc-body"><p class="evc-kicker">' + esc(e.category) + " " + badge + "</p><h3>" + esc(e.title) + "</h3>" +
        '<ul class="evc-meta"><li>' + ICON.cal + esc(when(e)) + "</li><li>" + ICON.pin + esc(where(e)) + '</li><li class="fee">' + esc(fee(e)) + "</li></ul></div>" +
        '<div class="evc-img">' + img + '</div><span class="evc-go">' + ICON.arrow + "</span></a>";
    }
    function draw() {
      var c = counts(); chips();
      var list = visibleList(), box = $("#ev-list");
      box.className = "ev-list " + (state.view === "grid" ? "is-grid" : "is-list");
      document.querySelectorAll(".vt button").forEach(function (b) { b.classList.toggle("is-on", b.dataset.view === state.view); b.setAttribute("aria-pressed", b.dataset.view === state.view); });
      document.querySelectorAll(".seg button").forEach(function (b) { b.classList.toggle("is-on", b.dataset.time === state.time); b.setAttribute("aria-pressed", b.dataset.time === state.time); });
      if (!list.length) {
        var extra = state.time === "upcoming" && c.past ? '<button type="button" class="btn btn-ghost-dark" id="show-past">Show past events (' + c.past + ")</button>" : "";
        box.innerHTML = '<div class="ev-empty"><p class="k">Nothing here yet.</p><p>' + (state.q || state.cat !== "all" ? "No events match your search or filter." : "New events are announced here. Check back soon.") + "</p>" + extra + "</div>";
        var sp = $("#show-past"); if (sp) sp.addEventListener("click", function () { state.time = "past"; draw(); });
        return;
      }
      box.innerHTML = list.map(card).join("");
    }

    $("#ev-chips").addEventListener("click", function (e) { var b = e.target.closest("[data-cat]"); if (b) { state.cat = b.dataset.cat; draw(); } });
    $("#ev-q").addEventListener("input", function (e) { state.q = e.target.value; draw(); });
    $("#ev-sort").addEventListener("change", function (e) { state.sort = e.target.value; draw(); });
    document.querySelector(".seg").addEventListener("click", function (e) { var b = e.target.closest("[data-time]"); if (b) { state.time = b.dataset.time; draw(); } });
    document.querySelector(".vt").addEventListener("click", function (e) { var b = e.target.closest("[data-view]"); if (b) { state.view = b.dataset.view; try { localStorage.setItem("ph_ev_view", state.view); } catch (x) {} draw(); } });

    if (DEMO) $("#demo-note").hidden = false;
    fetchEvents().then(function (rows) { all = rows; draw(); }).catch(function () {
      $("#ev-list").innerHTML = '<div class="ev-empty"><p class="k">We could not load events.</p><p>Please refresh the page or try again shortly.</p></div>';
    });
  }

  /* ---------- detail page ---------- */
  function detailPage() {
    var root = $("#ev-detail"); if (!root) return;
    var slug = new URLSearchParams(location.search).get("e");
    if (DEMO) $("#demo-note").hidden = false;
    function missing() { root.innerHTML = '<div class="ev-empty"><p class="k">Event not found.</p><p>It may have been unpublished or the link is incorrect.</p><a class="btn btn-brand" href="events.html">View all events</a></div>'; }
    if (!slug) return missing();
    fetchEvents().then(function (rows) {
      var e = rows.filter(function (r) { return r.slug === slug; })[0];
      if (!e) return missing();
      var p = phase(e), tz = e.timezone || "Africa/Accra", live = p === "upcoming" || p === "ongoing";
      document.title = e.title + " | PsalmsHouse Consultancy";
      var paras = String(e.description || e.short_description || "").split(/\n{2,}/).map(function (t) { return "<p>" + esc(t).replace(/\n/g, "<br>") + "</p>"; }).join("");
      var deadlinePassed = e.registration_deadline && new Date(e.registration_deadline) < new Date();
      var paidEvent = e.is_paid && Number(e.registration_fee) > 0;
      var registerLabel = paidEvent ? "Register & pay " + fee(e) : "Complete registration";
      var reg = "";
      if (p === "cancelled") reg = '<p class="notice bad">This event has been cancelled.</p>';
      else if (!live) reg = '<p class="notice">This event has ended.</p>';
      else if (deadlinePassed) reg = '<p class="notice">Registration for this event has closed.</p>';
      else if (DEMO) reg = '<p class="notice">Online registration will be available when the live database and Supabase functions are deployed.</p>';
      else if (!LIVE) reg = '<p class="notice bad">Online registration is not configured. Please contact the event organiser.</p>';
      else reg = '<form class="registration-form" id="registration-form" novalidate><h2>Register for this event</h2>' +
        '<div class="field"><label for="reg-name">Full name *</label><input id="reg-name" name="name" type="text" autocomplete="name" maxlength="160" required></div>' +
        '<div class="field"><label for="reg-email">Email *</label><input id="reg-email" name="email" type="email" autocomplete="email" maxlength="254" required></div>' +
        '<div class="field"><label for="reg-phone">Phone *</label><input id="reg-phone" name="phone" type="tel" autocomplete="tel" maxlength="40" required></div>' +
        '<p class="registration-message" id="registration-message" aria-live="polite"></p>' +
        (paidEvent ? '<p class="registration-payment-note">You will continue to secure Paystack checkout after submitting your details.</p>' : "") +
        '<button class="btn btn-brand btn-lg" type="submit" id="registration-submit">' + esc(registerLabel) + '</button></form>';
      var gcal = "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" + encodeURIComponent(e.title) + "&dates=" + new Date(e.start_datetime).toISOString().replace(/[-:]|\.\d{3}/g, "") + "/" + new Date(e.end_datetime).toISOString().replace(/[-:]|\.\d{3}/g, "") + "&details=" + encodeURIComponent(e.short_description || "") + "&location=" + encodeURIComponent(where(e));
      var meet = (e.event_type !== "physical" && live && e.meeting_url) ? '<li><span>Join online</span><a href="' + esc(e.meeting_url) + '" target="_blank" rel="noopener">' + esc(e.meeting_platform || "Meeting link") + "</a></li>" : "";
      var speaker = e.speaker_name ? '<section class="ev-speaker"><h2>Speaker</h2><div class="sp">' + (e.speaker_photo_url ? '<img src="' + esc(e.speaker_photo_url) + '" alt="' + esc(e.speaker_name) + '" loading="lazy">' : '<span class="sp-init" aria-hidden="true">' + esc(e.speaker_name.charAt(0)) + "</span>") + "<div><h3>" + esc(e.speaker_name) + "</h3><p>" + esc(e.speaker_bio) + "</p></div></div></section>" : "";
      var attach = (e.attachments || []).length ? '<section class="ev-speaker"><h2>Downloads</h2><ul class="files">' + e.attachments.map(function (a) { return '<li><a href="' + esc(a.url) + '" target="_blank" rel="noopener">' + esc(a.name || "Attachment") + "</a></li>"; }).join("") + "</ul></section>" : "";
      var contact = e.contact_info ? '<li><span>Contact</span>' + (/@/.test(e.contact_info) ? '<a href="mailto:' + esc(e.contact_info) + '">' + esc(e.contact_info) + "</a>" : esc(e.contact_info)) + "</li>" : "";
      root.innerHTML =
        '<a class="back" href="events.html">&larr; All events</a>' +
        '<p class="evc-kicker">' + esc(e.category) + ' <span class="badge b-' + p + '">' + PHASE_LABEL[p] + "</span></p>" +
        "<h1>" + esc(e.title) + "</h1>" + (e.short_description ? '<p class="lede">' + esc(e.short_description) + "</p>" : "") +
        '<div class="ev-cols"><div class="ev-main"><img class="ev-poster" src="' + esc(poster(e)) + '" alt="' + esc(e.title) + ' poster"><div class="prose">' + paras + "</div>" + speaker + attach + "</div>" +
        '<aside class="ev-side"><ul class="facts"><li><span>When</span>' + esc(when(e)) + "</li><li><span>Where</span>" + esc(where(e)) + "</li>" +
        (e.event_type !== "online" && e.venue_address ? "<li><span>Address</span>" + esc(e.venue_address) + "</li>" : "") +
        "<li><span>Format</span>" + esc(e.event_type.charAt(0).toUpperCase() + e.event_type.slice(1)) + "</li>" + meet +
        '<li><span>Fee</span><b class="fee-big">' + esc(fee(e)) + "</b></li>" +
        (e.registration_deadline ? "<li><span>Register by</span>" + esc(fmt(e.registration_deadline, tz, { day: "numeric", month: "short", year: "numeric" })) + "</li>" : "") +
        (e.max_participants ? "<li><span>Capacity</span>" + esc(e.max_participants) + " participants</li>" : "") +
        "<li><span>Organiser</span>" + esc(e.organiser) + "</li>" + contact + "</ul>" + reg +
        (live ? '<a class="addcal" href="' + esc(gcal) + '" target="_blank" rel="noopener">' + ICON.cal + " Add to Google Calendar</a>" : "") + "</aside></div>";
      var registrationForm = $("#registration-form"), registrationMessage = $("#registration-message");
      var registrationSuccessDialog = createRegistrationSuccessDialog();
      function showRegistrationMessage(message, state) {
        if (!registrationMessage) return;
        registrationMessage.textContent = message;
        registrationMessage.className = "registration-message" + (state === true ? " is-error" : state === "warning" ? " is-warning" : " is-success");
      }
      function showRegistrationSuccess(message) {
        registrationSuccessDialog.message.textContent = message;
        registrationSuccessDialog.dialog.showModal();
      }
      if (registrationForm) registrationForm.onsubmit = async function (event) {
        event.preventDefault();
        var submit = $("#registration-submit"), name = $("#reg-name").value.trim(), email = $("#reg-email").value.trim(), phone = $("#reg-phone").value.trim();
        if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !phone || phone.length > 40) {
          showRegistrationMessage("Enter your name, a valid email address, and phone number.", true);
          return;
        }
        submit.disabled = true;
        submit.textContent = paidEvent ? "Starting payment..." : "Submitting...";
        showRegistrationMessage("");
        try {
          var response = await fetch(CFG.SUPABASE_URL.replace(/\/$/, "") + "/functions/v1/register-event", {
            method: "POST",
            headers: { apikey: CFG.SUPABASE_ANON_KEY, Authorization: "Bearer " + CFG.SUPABASE_ANON_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({ event_id: e.id, event_slug: e.slug, name: name, email: email, phone: phone })
          });
          var result = await response.json();
          if (!response.ok) throw new Error(result.error || "Registration could not be completed.");
          if (result.authorization_url) { location.assign(result.authorization_url); return; }
          showRegistrationMessage(result.message || "Your registration is confirmed.", result.email_sent ? false : "warning");
          submit.textContent = "Registration complete";
          registrationForm.querySelectorAll("input,button").forEach(function (field) { field.disabled = true; });
          showRegistrationSuccess(result.message || "Your registration is confirmed.");
        } catch (error) {
          showRegistrationMessage(functionError(error, "register-event"), true);
          submit.disabled = false;
          submit.textContent = registerLabel;
        }
      };
      var paymentStatus = new URLSearchParams(location.search);
      var paymentReference = paymentStatus.get("reference") || paymentStatus.get("trxref");
      if (paymentStatus.get("payment") === "verify" && paymentReference) {
        showRegistrationMessage("Checking your payment with Paystack...");
        fetch(CFG.SUPABASE_URL.replace(/\/$/, "") + "/functions/v1/verify-payment", {
          method: "POST",
          headers: { apikey: CFG.SUPABASE_ANON_KEY, Authorization: "Bearer " + CFG.SUPABASE_ANON_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ reference: paymentReference })
        }).then(function (response) {
          return response.json().then(function (result) {
            if (!response.ok) throw new Error(result.error || "Payment could not be confirmed.");
            showRegistrationMessage(result.email_sent ? "Payment confirmed. Your registration and event details have been emailed to you." : result.email_pending ? "Payment confirmed. Your event confirmation email is being sent." : "Payment confirmed. Your registration is complete.");
            showRegistrationSuccess(result.email_sent ? "Your payment is confirmed, and your registration details have been emailed to you." : result.email_pending ? "Your payment is confirmed. Your confirmation email is being sent." : "Your payment is confirmed, and your registration is complete.");
            if (registrationForm) {
              registrationForm.querySelectorAll("input,button").forEach(function (field) { field.disabled = true; });
              $("#registration-submit").textContent = "Payment confirmed";
              $(".registration-payment-note", registrationForm).hidden = true;
            }
            var cleanUrl = new URL(location.href);
            cleanUrl.searchParams.delete("payment");
            cleanUrl.searchParams.delete("reference");
            cleanUrl.searchParams.delete("trxref");
            history.replaceState(null, "", cleanUrl.pathname + cleanUrl.search);
          });
        }).catch(function (error) {
          showRegistrationMessage(functionError(error, "verify-payment"), true);
        });
      } else if (paymentStatus.get("payment") === "verify") {
        showRegistrationMessage("We could not find a Paystack payment reference. Please contact the event organiser.", true);
      }
    }).catch(function () { missing(); });
  }

  listPage(); detailPage();
})();
