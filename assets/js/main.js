/* PsalmsHouse Consultancy — site behaviour */
(function () {
  "use strict";

  /* ---------- Where contact-form messages are delivered ---------- */
  var FORM_RECIPIENT = "info@psalmshouse.com";
  var CFG = window.PH_CONFIG || {};
  var CONTACT_API_URL = (CFG.SUPABASE_URL || "").replace(/\/$/, "") + "/functions/v1/contact-api";

  function createSubmissionKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    if (!window.crypto || typeof window.crypto.getRandomValues !== "function") throw new Error("Secure contact submission is unavailable in this browser.");
    var bytes = window.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    var hex = Array.prototype.map.call(bytes, function (byte) { return byte.toString(16).padStart(2, "0"); }).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }

  /* ---------- Cookie consent ---------- */
  var COOKIE_CONSENT_KEY = "ph_cookie_consent";
  var COOKIE_POLICY_VERSION = "2026-12-19";
  var COOKIE_CONSENT_TTL = 180 * 24 * 60 * 60 * 1000;

  function setupCookieConsent() {
    var settingsOpened = false;
    var pendingChoice = null;
    var panel = document.createElement("dialog");
    panel.id = "cookie-consent";
    panel.className = "cookie-consent";
    panel.setAttribute("aria-labelledby", "cookie-consent-title");
    panel.setAttribute("aria-describedby", "cookie-consent-description");
    panel.innerHTML = '<div class="cookie-consent-copy"><h2 id="cookie-consent-title">We Value Your Privacy</h2><p id="cookie-consent-description">We use essential browser storage to keep this website working. With your permission, we may use optional analytics and an embedded Google map. You can accept or decline them, and change your choice later.</p><a href="privacy.html#cookies">Privacy Policy</a><p class="cookie-consent-error" id="cookie-consent-error" role="alert" hidden>We could not save your preference. Try again or continue with this choice for this page only.</p></div><div class="cookie-consent-actions"><button type="button" class="cookie-consent-decline" data-cookie-choice="decline">Decline Optional Cookies</button><button type="button" class="cookie-consent-accept" data-cookie-choice="accept">Accept All Cookies</button><button type="button" class="cookie-consent-temporary" hidden>Continue without saving</button></div>';
    document.body.appendChild(panel);
    panel.addEventListener("cancel", function (event) { event.preventDefault(); });
    var map = document.querySelector("[data-cookie-map]");
    var mapNote = document.querySelector(".map-consent-note");
    if (map) {
      window.addEventListener("ph:cookie-consent-changed", function (event) {
        var allowed = event.detail && event.detail.analytics === true;
        if (allowed) map.src = map.dataset.cookieMap;
        else map.removeAttribute("src");
        map.hidden = !allowed;
        if (mapNote) mapNote.hidden = allowed;
      });
    }

    var settings = document.createElement("button");
    settings.type = "button";
    settings.className = "cookie-settings-link";
    settings.textContent = "Cookie Preferences";
    settings.setAttribute("aria-controls", panel.id);
    settings.setAttribute("aria-expanded", "false");
    settings.addEventListener("click", function () {
      settingsOpened = true;
      openPanel();
    });
    var footerLinks = document.querySelector(".legal-links");
    var footer = document.querySelector(".cancel-footer");
    if (footerLinks) footerLinks.appendChild(settings);
    else if (footer) footer.appendChild(settings);

    function openPanel() {
      pendingChoice = null;
      panel.querySelector("#cookie-consent-error").hidden = true;
      panel.querySelector(".cookie-consent-temporary").hidden = true;
      document.documentElement.classList.add("cookie-consent-open");
      document.body.classList.add("cookie-consent-open");
      settings.setAttribute("aria-expanded", "true");
      if (!panel.open) panel.showModal();
      panel.querySelector("[data-cookie-choice='decline']").focus();
    }

    function applyChoice(choice) {
      pendingChoice = null;
      panel.close();
      document.documentElement.classList.remove("cookie-consent-open");
      document.body.classList.remove("cookie-consent-open");
      settings.setAttribute("aria-expanded", "false");
      if (settingsOpened) settings.focus();
      settingsOpened = false;
      window.PH_COOKIE_CONSENT = { analytics: choice === "accept" };
      window.dispatchEvent(new CustomEvent("ph:cookie-consent-changed", { detail: window.PH_COOKIE_CONSENT }));
      window.dispatchEvent(new CustomEvent("ph:cookie-consent-closed"));
    }

    panel.querySelectorAll("[data-cookie-choice]").forEach(function (button) {
      button.addEventListener("click", function () {
        var choice = button.dataset.cookieChoice;
        var consent = {
          choice: choice,
          policy_version: COOKIE_POLICY_VERSION,
          saved_at: Date.now()
        };
        try {
          window.localStorage.setItem(COOKIE_CONSENT_KEY, JSON.stringify(consent));
        } catch (error) {
          console.warn("Could not save cookie preference:", error);
          pendingChoice = choice;
          panel.querySelector("#cookie-consent-error").textContent = "We could not save your preference. Try again or continue with this choice for this page only.";
          panel.querySelector("#cookie-consent-error").hidden = false;
          panel.querySelector(".cookie-consent-temporary").hidden = false;
          return;
        }
        panel.querySelector("#cookie-consent-error").hidden = true;
        panel.querySelector(".cookie-consent-temporary").hidden = true;
        applyChoice(choice);
      });
    });
    panel.querySelector(".cookie-consent-temporary").addEventListener("click", function () {
      if (!pendingChoice) return;
      if (pendingChoice === "decline" && window.PH_COOKIE_CONSENT && window.PH_COOKIE_CONSENT.analytics) {
        try {
          window.localStorage.removeItem(COOKIE_CONSENT_KEY);
        } catch (error) {
          console.warn("Could not clear previous cookie consent:", error);
          panel.querySelector("#cookie-consent-error").textContent = "We could not disable active analytics. Please enable browser storage and try again, or close this page.";
          return;
        }
      }
      applyChoice(pendingChoice);
    });

    function validConsent(saved) {
      var consentAge = saved && Number.isFinite(saved.saved_at) ? Date.now() - saved.saved_at : -1;
      return saved && ["accept", "decline"].indexOf(saved.choice) !== -1 &&
        saved.policy_version === COOKIE_POLICY_VERSION && consentAge >= 0 && consentAge < COOKIE_CONSENT_TTL;
    }

    function applySavedConsent(saved) {
      if (!validConsent(saved)) {
        window.PH_COOKIE_CONSENT = { analytics: false };
        window.dispatchEvent(new CustomEvent("ph:cookie-consent-changed", { detail: window.PH_COOKIE_CONSENT }));
        openPanel();
        return;
      }
      if (panel.open) {
        applyChoice(saved.choice);
        return;
      }
      window.PH_COOKIE_CONSENT = { analytics: saved.choice === "accept" };
      window.dispatchEvent(new CustomEvent("ph:cookie-consent-changed", { detail: window.PH_COOKIE_CONSENT }));
    }

    var saved = null;
    try {
      saved = JSON.parse(window.localStorage.getItem(COOKIE_CONSENT_KEY) || "null");
    } catch (error) {
      console.warn("Could not read cookie preference:", error);
    }
    applySavedConsent(saved);
    window.addEventListener("storage", function (event) {
      if (event.key !== COOKIE_CONSENT_KEY && event.key !== null) return;
      var updated = null;
      try {
        updated = JSON.parse(event.newValue || "null");
      } catch (error) {
        console.warn("Could not read updated cookie preference:", error);
      }
      applySavedConsent(updated);
    });
  }

  setupCookieConsent();

  /* ---------- Mobile menu ---------- */
  var toggle = document.querySelector(".nav-toggle");
  var nav = document.getElementById("site-nav");
  if (toggle && nav) {
    toggle.addEventListener("click", function () {
      var open = nav.classList.toggle("open");
      toggle.setAttribute("aria-expanded", String(open));
      toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    });
    nav.addEventListener("click", function (e) {
      if (e.target.closest("a")) {
        nav.classList.remove("open");
        toggle.setAttribute("aria-expanded", "false");
      }
    });
  }

  /* ---------- About Us dropdown (hover on desktop, tap on touch) ---------- */
  document.querySelectorAll(".has-dd").forEach(function (item) {
    var btn = item.querySelector(".dd-btn");
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var open = item.classList.toggle("open");
      btn.setAttribute("aria-expanded", String(open));
    });
    item.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        item.classList.remove("open");
        btn.setAttribute("aria-expanded", "false");
        btn.focus();
      }
    });
  });
  document.addEventListener("click", function (e) {
    document.querySelectorAll(".has-dd.open").forEach(function (item) {
      if (!item.contains(e.target)) {
        item.classList.remove("open");
        item.querySelector(".dd-btn").setAttribute("aria-expanded", "false");
      }
    });
  });

  /* ---------- Hero video: assets/video/hero.mp4, falling back to the HLS playlist ---------- */
  var video = document.getElementById("hero-video");
  if (video) {
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var show = function () { video.classList.add("is-on"); };
    var useHls = function () {
      var hlsSrc = video.getAttribute("data-hls");
      if (!hlsSrc) return;
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = hlsSrc;
        video.play().catch(function () {});
      } else if (window.Hls && window.Hls.isSupported()) {
        var hls = new window.Hls({ capLevelToPlayerSize: true });
        hls.loadSource(hlsSrc);
        hls.attachMedia(video);
        hls.on(window.Hls.Events.MANIFEST_PARSED, function () { video.play().catch(function () {}); });
        hls.on(window.Hls.Events.ERROR, function (_, d) { if (d.fatal) hls.destroy(); });
      }
    };
    if (!reduce) {
      video.addEventListener("playing", show, { once: true });
      video.addEventListener("error", useHls, { once: true });
      video.src = video.getAttribute("data-src");
      video.play().catch(function () {});
    }
  }

  /* ---------- Services: Corporate Finance drop-down (hover on desktop, tap on touch) ---------- */
  document.querySelectorAll(".has-sub").forEach(function (item) {
    var btn = item.querySelector(".sub-btn");
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var open = item.classList.toggle("open");
      btn.setAttribute("aria-expanded", String(open));
    });
    item.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { item.classList.remove("open"); btn.setAttribute("aria-expanded", "false"); btn.focus(); }
    });
  });
  document.addEventListener("click", function (e) {
    document.querySelectorAll(".has-sub.open").forEach(function (item) {
      if (!item.contains(e.target)) { item.classList.remove("open"); item.querySelector(".sub-btn").setAttribute("aria-expanded", "false"); }
    });
  });

  /* ---------- Homepage stats count up after the page is visibly ready ---------- */
  var statCounters = document.querySelectorAll("[data-count-up]");
  if (statCounters.length) {
    var showStatTotals = function () {
      statCounters.forEach(function (counter) {
        counter.textContent = counter.getAttribute("data-count-up") + (counter.getAttribute("data-count-suffix") || "");
      });
    };
    var startStatCountUp = function () {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        showStatTotals();
        return;
      }
      statCounters.forEach(function (counter) {
        var target = Number(counter.getAttribute("data-count-up"));
        var suffix = counter.getAttribute("data-count-suffix") || "", start = performance.now(), duration = 250;
        function countUp(now) {
          var progress = Math.min((now - start) / duration, 1);
          counter.textContent = Math.round(target * progress) + suffix;
          if (progress < 1) window.requestAnimationFrame(countUp);
        }
        counter.textContent = "0" + suffix;
        window.requestAnimationFrame(countUp);
      });
    };
    if (document.documentElement.classList.contains("ph-load")) {
      document.addEventListener("ph:page-ready", startStatCountUp, { once: true });
    } else if (document.readyState === "complete") {
      window.requestAnimationFrame(startStatCountUp);
    } else {
      window.addEventListener("load", startStatCountUp, { once: true });
    }
  }

  /* ---------- Hero slideshow ---------- */
  var slideBox = document.getElementById("hero-slides");
  if (slideBox) {
    var slides = slideBox.querySelectorAll(".slide");
    var dots = document.querySelectorAll(".hero-dots button");
    var cur = 0, timer = null;
    var go = function (n) {
      slides[cur].classList.remove("is-active");
      dots[cur].classList.remove("is-active");
      cur = (n + slides.length) % slides.length;
      slides[cur].classList.add("is-active");
      dots[cur].classList.add("is-active");
    };
    var start = function () { stop(); timer = setInterval(function () { go(cur + 1); }, 6000); };
    var stop = function () { if (timer) { clearInterval(timer); timer = null; } };
    dots.forEach(function (d, i) { d.addEventListener("click", function () { go(i); start(); }); });
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) start();
  }

  /* ---------- Back to top ---------- */
  var top = document.querySelector(".to-top");
  if (top) {
    top.addEventListener("click", function () {
      var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
    });
  }

  /* ---------- Contact form ---------- */
  var form = document.getElementById("contact-form");
  if (form) {
    var status = document.getElementById("form-status");
    var send = document.getElementById("send-btn");
    var submissionKey = "";
    var rules = {
      service: function (v) { return v ? "" : "Choose a service so we can route your enquiry."; },
      first_name: function (v) { return v.trim() ? "" : "Enter your first name."; },
      last_name: function (v) { return v.trim() ? "" : "Enter your last name."; },
      email: function (v) {
        if (!v.trim()) return "Enter your email address.";
        return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()) ? "" : "Enter a valid email, like name@company.com.";
      },
      phone: function (v) {
        if (!v.trim()) return "";
        return v.replace(/\D/g, "").length >= 7 ? "" : "Enter a phone number with at least 7 digits.";
      },
      message: function (v) { return v.trim() ? "" : "Write a short message."; }
    };

    function check(input) {
      var field = input.closest(".field");
      var msg = rules[input.name](input.value);
      field.classList.toggle("invalid", !!msg);
      field.querySelector(".err").textContent = msg;
      input.setAttribute("aria-invalid", msg ? "true" : "false");
      return !msg;
    }

    form.querySelectorAll("input[name], textarea[name], select[name]").forEach(function (el) {
      if (!rules[el.name]) return;
      el.addEventListener("blur", function () { check(el); });
      el.addEventListener("input", function () {
        if (el.closest(".field").classList.contains("invalid")) check(el);
      });
    });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      status.className = "status";
      status.textContent = "";

      var firstBad = null;
      form.querySelectorAll("input[name], textarea[name], select[name]").forEach(function (el) {
        if (rules[el.name] && !check(el) && !firstBad) firstBad = el;
      });
      if (firstBad) { firstBad.focus(); return; }

      /* spam trap: real visitors never fill this */
      if (form.elements["_honey"] && form.elements["_honey"].value) return;

      try {
        if (!submissionKey) submissionKey = createSubmissionKey();
      } catch (error) {
        status.className = "status bad";
        status.textContent = error.message || "Secure contact submission is unavailable.";
        return;
      }

      var payload = {
        first_name: form.elements.first_name.value.trim(),
        last_name: form.elements.last_name.value.trim(),
        email: form.elements.email.value.trim(),
        phone: form.elements.phone.value.trim(),
        organization: form.elements.organization.value.trim(),
        service: form.elements.service.value,
        message: form.elements.message.value.trim(),
        _subject: "New website enquiry (" + form.elements.service.value + ") from " + form.elements.first_name.value.trim() + " " + form.elements.last_name.value.trim(),
        website: form.elements["_honey"] ? form.elements["_honey"].value : "",
        submission_key: submissionKey
      };

      send.disabled = true;
      var label = send.textContent;
      send.textContent = "Sending…";

      fetch(CONTACT_API_URL, {
        method: "POST",
        headers: { apikey: CFG.SUPABASE_ANON_KEY || "", "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, body: j }; }); })
        .then(function (res) {
          if (res.ok && String(res.body.success) === "true" && res.body.pending) {
            status.className = "status";
            status.textContent = "Your message is being processed. Please wait a moment before submitting again.";
          } else if (res.ok && String(res.body.success) === "true") {
            status.className = "status ok";
            status.textContent = "Thank you, " + payload.first_name + ". Your message has been sent to " + FORM_RECIPIENT + ". We will reply shortly.";
            form.reset();
            submissionKey = "";
            form.querySelectorAll(".field").forEach(function (f) { f.classList.remove("invalid"); });
          } else {
            throw new Error(res.body && res.body.message ? res.body.message : "Send failed");
          }
        })
        .catch(function () {
          status.className = "status bad";
          var body = "Service: " + payload.service + "\nName: " + payload.first_name + " " + payload.last_name + "\nOrganization: " + payload.organization + "\nEmail: " + payload.email + "\nPhone: " + payload.phone + "\n\n" + payload.message;
          var mail = "mailto:" + FORM_RECIPIENT + "?subject=" + encodeURIComponent(payload._subject) + "&body=" + encodeURIComponent(body);
          status.innerHTML = "";
          status.appendChild(document.createTextNode("Your message could not be sent from the website. Please try again, or "));
          var link = document.createElement("a");
          link.href = mail;
          link.textContent = "send it from your email app";
          status.appendChild(link);
          status.appendChild(document.createTextNode(" (it is already filled in for " + FORM_RECIPIENT + ")."));
        })
        .finally(function () {
          send.disabled = false;
          send.textContent = label;
        });
    });
  }
})();
