(function () {
  "use strict";
  var cfg = window.PH_CONFIG || {};
  var base = (cfg.SUPABASE_URL || "").replace(/\/$/, "");
  var apiKey = cfg.SUPABASE_ANON_KEY || "";
  var apiUrl = base + "/functions/v1/consultation-api";
  var $ = function (selector) { return document.querySelector(selector); };
  function dateInTimezone(date, timezone) {
    var parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(date);
    var values = {};
    parts.forEach(function (part) { values[part.type] = Number(part.value); });
    return new Date(Date.UTC(values.year, values.month - 1, values.day));
  }
  var todayInAccra = dateInTimezone(new Date(), "Africa/Accra");
  var state = {
    types: [], selectedType: null, days: [], selectedDate: "", slots: [],
    selectedSlot: null,
    month: new Date(Date.UTC(todayInAccra.getUTCFullYear(), todayInAccra.getUTCMonth(), 1)),
    settings: { timezone: "Africa/Accra" },
    formData: null, review: false, submitting: false,
  };
  var alertBox = $("#booking-alert");

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
    });
  }
  function dayString(year, month, day) {
    return year + "-" + String(month + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
  }
  function monthString(date) { return dayString(date.getUTCFullYear(), date.getUTCMonth(), 1); }
  function showError(message) {
    alertBox.textContent = message;
    alertBox.hidden = !message;
    if (message) alertBox.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  function clearError() { showError(""); }
  async function request(url, body) {
    if (!base || !apiKey) throw new Error("Online booking is not connected yet. Please contact our team directly.");
    var response;
    try {
      response = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: { apikey: apiKey, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error("We could not reach the booking service. Check your connection or contact our team for help.");
      }
      throw error;
    }
    var result = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "We could not complete that request. Please try again.");
    return result;
  }
  function query(resource, values) {
    var search = new URLSearchParams(Object.assign({ resource: resource }, values || {}));
    return apiUrl + "?" + search.toString();
  }
  function formatDate(date) {
    return new Intl.DateTimeFormat("en-GH", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: state.settings.timezone }).format(new Date(date + "T12:00:00Z"));
  }
  function formatTime(iso) {
    return new Intl.DateTimeFormat("en-GH", { hour: "2-digit", minute: "2-digit", timeZone: state.settings.timezone, hourCycle: "h23" }).format(new Date(iso));
  }
  function renderTypes() {
    $("#consultation-types").innerHTML = state.types.map(function (item) {
      return '<button type="button" class="consultation-type' + (state.selectedType && state.selectedType.id === item.id ? " is-selected" : "") + '" data-type="' + escapeHtml(item.id) + '" aria-pressed="' + Boolean(state.selectedType && state.selectedType.id === item.id) + '">' +
        "<strong>" + escapeHtml(item.name) + "</strong><small>" + escapeHtml(item.description) + '</small><span class="type-duration">' + escapeHtml(item.duration_minutes) + " minutes</span></button>";
    }).join("") || '<div class="booking-empty">Consultations are not available to book online at the moment. Please contact our team.</div>';
  }
  function updateSummary() {
    $("#summary-type").textContent = state.selectedType ? state.selectedType.name : "Choose a consultation";
    $("#summary-description").textContent = state.selectedType ? state.selectedType.description : "Select a service, date and time to see your booking summary here.";
    $("#summary-duration").textContent = state.selectedType ? state.selectedType.duration_minutes + " minutes" : "—";
    $("#summary-date").textContent = state.selectedDate ? formatDate(state.selectedDate) : "—";
    $("#summary-time").textContent = state.selectedSlot ? formatTime(state.selectedSlot.starts_at) : "—";
  }
  function updateSteps(current) {
    document.querySelectorAll("[data-step-indicator]").forEach(function (item) {
      var index = Number(item.dataset.stepIndicator);
      item.classList.toggle("is-current", index === current);
      item.classList.toggle("is-done", index < current);
    });
  }
  function renderCalendar() {
    var year = state.month.getUTCFullYear(), month = state.month.getUTCMonth();
    var title = new Intl.DateTimeFormat("en-GH", { month: "long", year: "numeric", timeZone: "UTC" }).format(state.month);
    $("#calendar-month").textContent = title;
    var monthStart = new Date(Date.UTC(year, month, 1));
    var offset = (monthStart.getUTCDay() + 6) % 7;
    var count = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    var days = new Map(state.days.map(function (item) { return [item.bookable_date, Number(item.slots_count)]; }));
    var today = dateInTimezone(new Date(), state.settings.timezone || "Africa/Accra");
    var cells = [];
    for (var blank = 0; blank < offset; blank++) cells.push("<span></span>");
    for (var day = 1; day <= count; day++) {
      var date = dayString(year, month, day);
      var available = days.has(date) && new Date(Date.UTC(year, month, day)) >= today;
      var attributes = available
        ? ' class="is-available' + (state.selectedDate === date ? " is-selected" : "") + '" aria-label="' + escapeHtml(formatDate(date) + ", " + days.get(date) + " available times") + '" aria-pressed="' + (state.selectedDate === date) + '"'
        : ' disabled aria-label="' + date + ', unavailable"';
      cells.push('<button type="button" data-date="' + date + '"' + attributes + ">" + day + "</button>");
    }
    $("#calendar-days").innerHTML = cells.join("");
    $("#calendar-empty").hidden = !state.selectedType || state.days.length > 0;
    $("#month-prev").disabled = monthStart <= new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    var maxDate = new Date(Date.UTC(
      today.getUTCFullYear(), today.getUTCMonth(),
      today.getUTCDate() + Number(state.settings.booking_window_days || 60)
    ));
    $("#month-next").disabled = monthStart >= new Date(Date.UTC(maxDate.getUTCFullYear(), maxDate.getUTCMonth(), 1));
  }
  async function loadCalendar() {
    if (!state.selectedType) {
      state.days = [];
      renderCalendar();
      return;
    }
    state.days = [];
    $("#calendar-empty").hidden = true;
    $("#calendar-days").innerHTML = '<span class="booking-loading">Checking availability&hellip;</span>';
    var items;
    try {
      items = await request(query("calendar", { type_id: state.selectedType.id, month: monthString(state.month) }));
    } catch (error) {
      renderCalendar();
      $("#calendar-empty").hidden = true;
      $("#calendar-days").innerHTML = '<span class="booking-empty">Availability could not be loaded. Please try again.</span>';
      throw error;
    }
    state.days = items;
    if (state.selectedDate && !items.some(function (item) { return item.bookable_date === state.selectedDate; })) {
      state.selectedDate = "";
      state.selectedSlot = null;
      state.slots = [];
      $("#client-form").hidden = true;
    }
    renderCalendar();
    updateSummary();
  }
  async function loadSlots(date) {
    state.selectedDate = date;
    state.selectedSlot = null;
    state.slots = [];
    renderCalendar();
    $("#slot-list").innerHTML = '<span class="booking-loading">Loading times&hellip;</span>';
    $("#slots-title").textContent = formatDate(date);
    $("#slots-hint").textContent = "Choose a time in Africa/Accra.";
    $("#client-form").hidden = true;
    $("#review-panel").hidden = true;
    state.review = false;
    updateSteps(1);
    updateSummary();
    var result = await request(query("slots", { type_id: state.selectedType.id, date: date }));
    state.slots = result;
    renderSlots();
  }
  function renderSlots() {
    var list = $("#slot-list");
    if (!state.slots.length) {
      list.innerHTML = '<span class="booking-empty">No times are available on this date. Please choose another day.</span>';
      $("#slots-hint").textContent = "Choose another available date to see appointment times.";
      return;
    }
    list.innerHTML = state.slots.map(function (slot, index) {
      return '<button class="slot-button' + (state.selectedSlot && state.selectedSlot.starts_at === slot.starts_at ? " is-selected" : "") + '" type="button" data-slot="' + index + '" aria-pressed="' + Boolean(state.selectedSlot && state.selectedSlot.starts_at === slot.starts_at) + '">' + escapeHtml(formatTime(slot.starts_at)) + "</button>";
    }).join("");
  }
  function summaryItem(label, value) {
    return '<div class="review-item"><span>' + escapeHtml(label) + "</span><b>" + escapeHtml(value) + "</b></div>";
  }
  function showReview() {
    var data = state.formData;
    $("#review-details").innerHTML =
      summaryItem("Consultation", state.selectedType.name + " · " + state.selectedType.duration_minutes + " minutes") +
      summaryItem("Date and time", formatDate(state.selectedDate) + " at " + formatTime(state.selectedSlot.starts_at) + " (Africa/Accra)") +
      summaryItem("Name", data.full_name) + summaryItem("Email", data.email) +
      summaryItem("Phone", data.phone) + summaryItem("Organization", data.organization || "Not provided") +
      summaryItem("Topic", data.topic) + summaryItem("Description", data.description);
    $("#client-form").hidden = true;
    $("#review-panel").hidden = false;
    updateSteps(3);
    $("#review-panel").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  async function init() {
    document.getElementById("yr").textContent = new Date().getFullYear();
    $("#description").addEventListener("input", function () { $("#description-count").textContent = this.value.length + " / 3000"; });
    $("#consultation-types").addEventListener("click", async function (event) {
      var button = event.target.closest("[data-type]");
      if (!button) return;
      clearError();
      state.selectedType = state.types.find(function (item) { return item.id === button.dataset.type; }) || null;
      state.selectedDate = "";
      state.selectedSlot = null;
      state.slots = [];
      $("#slot-list").innerHTML = "";
      $("#slots-hint").textContent = "Choose an available date to see appointment times.";
      $("#slots-title").textContent = "Available times";
      $("#client-form").hidden = true;
      $("#review-panel").hidden = true;
      renderTypes();
      updateSummary();
      try { await loadCalendar(); } catch (error) { showError(error.message); }
    });
    $("#month-prev").addEventListener("click", async function () {
      state.month.setUTCMonth(state.month.getUTCMonth() - 1);
      try { await loadCalendar(); } catch (error) { showError(error.message); }
    });
    $("#month-next").addEventListener("click", async function () {
      state.month.setUTCMonth(state.month.getUTCMonth() + 1);
      try { await loadCalendar(); } catch (error) { showError(error.message); }
    });
    $("#calendar-days").addEventListener("click", async function (event) {
      var button = event.target.closest("[data-date]");
      if (!button || button.disabled || !state.selectedType) return;
      clearError();
      try { await loadSlots(button.dataset.date); } catch (error) {
        showError(error.message);
        $("#slot-list").innerHTML = "";
        $("#slots-hint").textContent = "We could not load times for this date. Please try again or choose another date.";
      }
    });
    $("#slot-list").addEventListener("click", function (event) {
      var button = event.target.closest("[data-slot]");
      if (!button) return;
      state.selectedSlot = state.slots[Number(button.dataset.slot)];
      renderSlots();
      updateSummary();
      $("#client-form").hidden = false;
      $("#review-panel").hidden = true;
      updateSteps(2);
      $("#client-form").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    $("#client-form").addEventListener("submit", function (event) {
      event.preventDefault();
      clearError();
      if (!state.selectedType || !state.selectedDate || !state.selectedSlot) {
        showError("Choose a consultation type, date and time before continuing.");
        return;
      }
      if (!this.reportValidity()) return;
      var form = new FormData(this);
      state.formData = {
        full_name: String(form.get("full_name") || "").trim(),
        email: String(form.get("email") || "").trim(),
        phone: String(form.get("phone") || "").trim(),
        organization: String(form.get("organization") || "").trim(),
        topic: String(form.get("topic") || "").trim(),
        description: String(form.get("description") || "").trim(),
        website: String(form.get("website") || ""),
      };
      showReview();
    });
    $("#back-to-time").addEventListener("click", function () {
      $("#client-form").hidden = true;
      updateSteps(1);
      $("#calendar-days").scrollIntoView({ behavior: "smooth", block: "center" });
    });
    $("#edit-request").addEventListener("click", function () {
      $("#review-panel").hidden = true;
      $("#client-form").hidden = false;
      updateSteps(2);
      $("#client-form").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    $("#submit-request").addEventListener("click", async function () {
      if (state.submitting || !state.formData || !state.selectedSlot) return;
      state.submitting = true;
      this.disabled = true;
      this.textContent = "Sending request…";
      clearError();
      try {
        var result = await request(apiUrl, {
          consultation_type_id: state.selectedType.id,
          starts_at: state.selectedSlot.starts_at,
          full_name: state.formData.full_name,
          email: state.formData.email,
          phone: state.formData.phone,
          organization: state.formData.organization,
          topic: state.formData.topic,
          description: state.formData.description,
          website: state.formData.website,
        });
        $("#choose-panel").hidden = true;
        $("#confirmation-summary").innerHTML = "<p><b>" + escapeHtml(state.selectedType.name) + "</b></p><p>" + escapeHtml(formatDate(state.selectedDate)) + " at " + escapeHtml(formatTime(state.selectedSlot.starts_at)) + " (Africa/Accra)</p><p>We will reply to " + escapeHtml(state.formData.email) + " after reviewing your request.</p>" +
          (result.warnings && result.warnings.length ? '<p class="booking-alert">' + escapeHtml(result.warnings.join(" ")) + "</p>" : "");
        $("#confirmation-panel").hidden = false;
        document.querySelector(".booking-sidebar").hidden = true;
        updateSteps(3);
        window.scrollTo({ top: document.querySelector(".booking-section").offsetTop, behavior: "smooth" });
      } catch (error) {
        showError(error.message);
        this.disabled = false;
        this.innerHTML = 'Send consultation request <span aria-hidden="true">&rarr;</span>';
      } finally {
        state.submitting = false;
      }
    });

    renderCalendar();
    try {
      var values = await Promise.all([
        request(query("types")),
        request(query("settings")),
      ]);
      state.types = values[0];
      state.settings = Object.assign(state.settings, values[1] || {});
      renderTypes();
      renderCalendar();
      if (!state.types.length) showError("Consultations are not available to book online at the moment. Please contact our team.");
    } catch (error) {
      $("#consultation-types").innerHTML = '<div class="booking-empty">We could not load booking options. Please refresh the page or contact our team.</div>';
      showError(error.message);
    }
  }
  init();
})();
