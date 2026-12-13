(function () {
  "use strict";
  var cfg = window.PH_CONFIG || {};
  var base = (cfg.SUPABASE_URL || "").replace(/\/$/, "");
  var apiKey = cfg.SUPABASE_ANON_KEY || "";
  var apiUrl = base + "/functions/v1/consultation-api";
  var $ = function (selector) { return document.querySelector(selector); };
  var state = {
    types: [], selectedType: null, days: [], selectedDate: "", slots: [],
    selectedSlot: null, month: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    settings: { timezone: "Africa/Accra" }, formData: null, submitting: false,
    currentStep: 1, calendarRequestId: 0, slotRequestId: 0,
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
  function monthString(date) { return dayString(date.getFullYear(), date.getMonth(), 1); }
  function showError(message) {
    alertBox.textContent = message;
    alertBox.hidden = !message;
    if (message) alertBox.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  function clearError() { showError(""); }
  async function request(url, body) {
    if (!base || !apiKey) throw new Error("Online booking is not connected yet. Please contact our team directly.");
    var response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { apikey: apiKey, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    var result = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(result.error || "We could not complete that request. Please try again.");
    return result;
  }
  function query(resource, values) {
    var search = new URLSearchParams(Object.assign({ resource: resource }, values || {}));
    return apiUrl + "?" + search.toString();
  }
  function formatDate(date) {
    return new Intl.DateTimeFormat("en-GH", {
      weekday: "long", day: "numeric", month: "long", year: "numeric",
      timeZone: state.settings.timezone,
    }).format(new Date(date + "T12:00:00Z"));
  }
  function formatTime(iso) {
    return new Intl.DateTimeFormat("en-GH", {
      hour: "2-digit", minute: "2-digit", timeZone: state.settings.timezone, hourCycle: "h23",
    }).format(new Date(iso));
  }
  function updateSummary() {
    $("#summary-type").textContent = state.selectedType ? state.selectedType.name : "Choose a consultation";
    $("#summary-description").textContent = state.selectedType ? state.selectedType.description : "Select a consultation, date and time to see your booking summary here.";
    $("#summary-duration").textContent = state.selectedType ? state.selectedType.duration_minutes + " minutes" : "—";
    $("#summary-date").textContent = state.selectedDate ? formatDate(state.selectedDate) : "—";
    $("#summary-time").textContent = state.selectedSlot ? formatTime(state.selectedSlot.starts_at) : "—";
  }
  function updateActionAvailability() {
    $("#type-continue").disabled = !state.selectedType;
    $("#date-continue").disabled = !state.selectedType || !state.selectedDate;
    $("#time-continue").disabled = !state.selectedSlot;
  }
  function updateStepViewport() {
    var viewport = $("#booking-step-viewport");
    var activePanel = $('[data-step-panel="' + state.currentStep + '"]');
    if (viewport && activePanel && !viewport.hidden) viewport.style.height = activePanel.offsetHeight + "px";
  }
  function setStep(step, focusHeading) {
    state.currentStep = step;
    $("#booking-step-track").style.transform = "translateX(-" + ((step - 1) * 20) + "%)";
    document.querySelectorAll("[data-step-panel]").forEach(function (panel) {
      var active = Number(panel.dataset.stepPanel) === step;
      panel.classList.toggle("is-active", active);
      panel.setAttribute("aria-hidden", String(!active));
      panel.inert = !active;
    });
    document.querySelectorAll("[data-step-indicator]").forEach(function (indicator) {
      var index = Number(indicator.dataset.stepIndicator);
      indicator.classList.toggle("is-current", index === step);
      indicator.classList.toggle("is-done", index < step);
      if (index === step) indicator.setAttribute("aria-current", "step");
      else indicator.removeAttribute("aria-current");
    });
    updateActionAvailability();
    requestAnimationFrame(function () {
      updateStepViewport();
      if (focusHeading) {
        var heading = $('[data-step-panel="' + step + '"] h2');
        if (heading) heading.focus({ preventScroll: true });
      }
    });
    var viewportTop = $("#booking-step-viewport").getBoundingClientRect().top;
    if (viewportTop < 0 || viewportTop > window.innerHeight * 0.8) {
      $("#booking-progress").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }
  function renderTypes() {
    $("#consultation-types").innerHTML = state.types.map(function (item) {
      var selected = state.selectedType && state.selectedType.id === item.id;
      return '<button type="button" class="consultation-type' + (selected ? " is-selected" : "") + '" data-type="' + escapeHtml(item.id) + '" aria-pressed="' + Boolean(selected) + '">' +
        "<strong>" + escapeHtml(item.name) + "</strong><small>" + escapeHtml(item.description) + '</small><span class="type-duration">' + escapeHtml(item.duration_minutes) + " minutes</span></button>";
    }).join("") || '<div class="booking-empty">Consultations are not available to book online at the moment. Please contact our team.</div>';
    updateStepViewport();
  }
  function renderCalendar() {
    var year = state.month.getFullYear(), month = state.month.getMonth();
    var title = new Intl.DateTimeFormat("en-GH", { month: "long", year: "numeric" }).format(state.month);
    $("#calendar-month").textContent = title;
    var monthStart = new Date(Date.UTC(year, month, 1));
    var offset = (monthStart.getUTCDay() + 6) % 7;
    var count = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    var days = new Map(state.days.map(function (item) { return [item.bookable_date, Number(item.slots_count)]; }));
    var cells = [];
    for (var blank = 0; blank < offset; blank++) cells.push('<span class="calendar-spacer" aria-hidden="true"></span>');
    for (var day = 1; day <= count; day++) {
      var date = dayString(year, month, day), available = days.has(date);
      var attributes = available
        ? ' class="calendar-day is-available' + (state.selectedDate === date ? " is-selected" : "") + '" aria-label="' + escapeHtml(formatDate(date) + ", " + days.get(date) + " available times") + '" aria-pressed="' + (state.selectedDate === date) + '"'
        : ' class="calendar-day" disabled aria-label="' + date + ", unavailable" + '"';
      cells.push('<button type="button" data-date="' + date + '"' + attributes + ">" + day + "</button>");
    }
    $("#calendar-days").innerHTML = cells.join("");
    $("#calendar-empty").hidden = !state.selectedType || state.days.length > 0;
    $("#month-prev").disabled = monthStart <= new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth(), 1));
    var maxMonth = new Date();
    maxMonth.setDate(1);
    maxMonth.setMonth(maxMonth.getMonth() + Number(state.settings.booking_window_days || 60));
    $("#month-next").disabled = new Date(Date.UTC(year, month, 1)) >= new Date(Date.UTC(maxMonth.getFullYear(), maxMonth.getMonth(), 1));
    updateStepViewport();
  }
  async function loadCalendar() {
    var requestId = ++state.calendarRequestId;
    if (!state.selectedType) {
      state.days = [];
      renderCalendar();
      return;
    }
    var typeId = state.selectedType.id;
    var requestedMonth = monthString(state.month);
    if (state.selectedDate && state.selectedDate.slice(0, 7) !== requestedMonth.slice(0, 7)) {
      state.selectedDate = "";
      state.selectedSlot = null;
      state.slots = [];
      state.formData = null;
      $("#slot-list").innerHTML = "";
      updateSummary();
      updateActionAvailability();
    }
    state.days = [];
    $("#calendar-days").innerHTML = '<span class="booking-loading">Checking availability&hellip;</span>';
    $("#calendar-empty").hidden = true;
    try {
      var items = await request(query("calendar", { type_id: typeId, month: requestedMonth }));
      if (requestId !== state.calendarRequestId || !state.selectedType || typeId !== state.selectedType.id || requestedMonth !== monthString(state.month)) return;
      state.days = items;
      if (state.selectedDate && !items.some(function (item) { return item.bookable_date === state.selectedDate; })) {
        state.selectedDate = "";
        state.selectedSlot = null;
        state.slots = [];
        state.formData = null;
        $("#slot-list").innerHTML = "";
      }
      renderCalendar();
      updateSummary();
      updateActionAvailability();
    } catch (error) {
      if (requestId === state.calendarRequestId) throw error;
    }
  }
  async function loadSlots(date) {
    var requestId = ++state.slotRequestId;
    var typeId = state.selectedType.id;
    state.selectedSlot = null;
    state.slots = [];
    $("#slot-list").innerHTML = '<span class="booking-loading">Loading available times&hellip;</span>';
    $("#slots-title").textContent = formatDate(date);
    $("#slots-hint").textContent = "Times are shown in Africa/Accra.";
    updateSummary();
    try {
      var result = await request(query("slots", { type_id: typeId, date: date }));
      if (requestId !== state.slotRequestId || !state.selectedType || typeId !== state.selectedType.id || date !== state.selectedDate) return false;
      state.slots = result;
      renderSlots();
      return true;
    } catch (error) {
      if (requestId !== state.slotRequestId) return false;
      throw error;
    }
  }
  function renderSlots() {
    var list = $("#slot-list");
    if (!state.slots.length) {
      list.innerHTML = '<div class="booking-empty">No times are available on this date. Go back and choose another day.</div>';
      updateStepViewport();
      return;
    }
    list.innerHTML = state.slots.map(function (slot, index) {
      var selected = state.selectedSlot === slot;
      return '<button type="button" class="slot-button' + (selected ? " is-selected" : "") + '" data-slot-index="' + index + '" aria-pressed="' + Boolean(selected) + '">' + escapeHtml(formatTime(slot.starts_at)) + "</button>";
    }).join("");
    updateStepViewport();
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
    setStep(5, true);
  }
  function collectFormData(form) {
    var values = new FormData(form);
    return {
      full_name: String(values.get("full_name") || "").trim(),
      email: String(values.get("email") || "").trim(),
      phone: String(values.get("phone") || "").trim(),
      organization: String(values.get("organization") || "").trim(),
      topic: String(values.get("topic") || "").trim(),
      description: String(values.get("description") || "").trim(),
      website: String(values.get("website") || ""),
    };
  }
  async function submitRequest(button) {
    if (state.submitting || !state.formData || !state.selectedType || !state.selectedSlot) return;
    state.submitting = true;
    button.disabled = true;
    button.textContent = "Sending request…";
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
      $("#booking-progress").hidden = true;
      $("#booking-step-viewport").hidden = true;
      var warnings = result.warnings || [];
      var visibleWarnings = result.cancellation_url
        ? warnings.filter(function (warning) {
          return warning !== "Your request is saved, but its acknowledgement email could not be sent.";
        })
        : warnings;
      var cancellationFallback = result.cancellation_url
        ? '<p class="booking-alert">Your confirmation email could not be sent. You can still cancel your request using this secure link: <a href="' + escapeHtml(result.cancellation_url) + '">Cancel My Consultation</a>.</p>'
        : "";
      $("#confirmation-summary").innerHTML = "<p><b>" + escapeHtml(state.selectedType.name) + "</b></p><p>" + escapeHtml(formatDate(state.selectedDate)) + " at " + escapeHtml(formatTime(state.selectedSlot.starts_at)) + " (Africa/Accra)</p><p>We will reply to " + escapeHtml(state.formData.email) + " after reviewing your request.</p>" +
        (visibleWarnings.length ? '<p class="booking-alert">' + escapeHtml(visibleWarnings.join(" ")) + "</p>" : "") +
        cancellationFallback;
      $("#confirmation-panel").hidden = false;
      $("#booking-sidebar").hidden = true;
      window.scrollTo({ top: $(".booking-section").offsetTop, behavior: "smooth" });
    } catch (error) {
      showError(error.message);
      button.disabled = false;
      button.innerHTML = 'Send consultation request <span aria-hidden="true">&rarr;</span>';
    } finally {
      state.submitting = false;
    }
  }
  async function init() {
    document.getElementById("yr").textContent = new Date().getFullYear();
    setStep(1, false);
    updateSummary();
    $("#description").addEventListener("input", function () {
      $("#description-count").textContent = this.value.length + " / 3000";
    });
    $("#consultation-types").addEventListener("click", async function (event) {
      var button = event.target.closest("[data-type]");
      if (!button) return;
      clearError();
      state.selectedType = state.types.find(function (item) { return item.id === button.dataset.type; }) || null;
      state.selectedDate = "";
      state.selectedSlot = null;
      state.days = [];
      state.slots = [];
      state.formData = null;
      state.month = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
      state.slotRequestId++;
      $("#slot-list").innerHTML = "";
      $("#slots-hint").textContent = "Choose a date to see available times.";
      $("#slots-title").textContent = "Available times";
      renderTypes();
      renderCalendar();
      updateSummary();
      updateActionAvailability();
      try { await loadCalendar(); } catch (error) { showError(error.message); }
    });
    $("#type-continue").addEventListener("click", function () {
      if (!state.selectedType) return;
      clearError();
      setStep(2, true);
    });
    $("#month-prev").addEventListener("click", async function () {
      state.month = new Date(state.month.getFullYear(), state.month.getMonth() - 1, 1);
      try { await loadCalendar(); } catch (error) { showError(error.message); }
    });
    $("#month-next").addEventListener("click", async function () {
      state.month = new Date(state.month.getFullYear(), state.month.getMonth() + 1, 1);
      try { await loadCalendar(); } catch (error) { showError(error.message); }
    });
    $("#calendar-days").addEventListener("click", function (event) {
      var button = event.target.closest("[data-date]");
      if (!button || button.disabled || !state.selectedType) return;
      clearError();
      state.selectedDate = button.dataset.date;
      state.selectedSlot = null;
      state.slots = [];
      state.formData = null;
      state.slotRequestId++;
      $("#slot-list").innerHTML = "";
      $("#slots-title").textContent = "Available times";
      $("#slots-hint").textContent = "Choose a date to see available times.";
      renderCalendar();
      updateSummary();
      updateActionAvailability();
    });
    $("#date-back").addEventListener("click", function () {
      state.slotRequestId++;
      setStep(1, true);
    });
    $("#date-continue").addEventListener("click", async function () {
      if (!state.selectedType || !state.selectedDate) return;
      clearError();
      var button = this;
      var label = button.innerHTML;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      button.textContent = "Checking times…";
      try {
        if (await loadSlots(state.selectedDate)) setStep(3, true);
      } catch (error) {
        showError(error.message);
      } finally {
        button.innerHTML = label;
        button.removeAttribute("aria-busy");
        updateActionAvailability();
      }
    });
    $("#slot-list").addEventListener("click", function (event) {
      var button = event.target.closest("[data-slot-index]");
      if (!button) return;
      clearError();
      state.selectedSlot = state.slots[Number(button.dataset.slotIndex)] || null;
      $("#slot-list").querySelectorAll("[data-slot-index]").forEach(function (slotButton) {
        var selected = Number(slotButton.dataset.slotIndex) === Number(button.dataset.slotIndex);
        slotButton.classList.toggle("is-selected", selected);
        slotButton.setAttribute("aria-pressed", String(selected));
      });
      updateSummary();
      updateActionAvailability();
      button.focus({ preventScroll: true });
    });
    $("#time-back").addEventListener("click", function () { setStep(2, true); });
    $("#time-continue").addEventListener("click", function () {
      if (!state.selectedSlot) return;
      clearError();
      setStep(4, true);
    });
    $("#client-form").addEventListener("submit", function (event) {
      event.preventDefault();
      clearError();
      if (!state.selectedType || !state.selectedDate || !state.selectedSlot) {
        showError("Choose a consultation, date and time before continuing.");
        return;
      }
      if (!this.reportValidity()) return;
      state.formData = collectFormData(this);
      showReview();
    });
    $("#details-back").addEventListener("click", function () { setStep(3, true); });
    $("#review-back").addEventListener("click", function () { setStep(4, true); });
    $("#submit-request").addEventListener("click", function () { submitRequest(this); });
    window.addEventListener("resize", updateStepViewport);

    renderCalendar();
    renderSlots();
    try {
      var values = await Promise.all([
        request(query("types")),
        request(query("settings")),
      ]);
      state.types = values[0];
      state.settings = Object.assign(state.settings, values[1] || {});
      renderTypes();
      renderCalendar();
      updateSummary();
      if (!state.types.length) showError("Consultations are not available to book online at the moment. Please contact our team.");
    } catch (error) {
      $("#consultation-types").innerHTML = '<div class="booking-empty">We could not load booking options. Please refresh the page or contact our team.</div>';
      updateStepViewport();
      showError(error.message);
    }
  }
  init();
})();
