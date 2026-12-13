(function () {
  "use strict";

  var token = window.location.hash.slice(1);
  if (window.location.hash) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }

  var button = document.getElementById("cancel-confirm");
  var message = document.getElementById("cancel-message");
  var cfg = window.PH_CONFIG || {};
  var apiBase = (cfg.SUPABASE_URL || "").replace(/\/$/, "");
  var apiKey = cfg.SUPABASE_ANON_KEY || "";
  var apiUrl = apiBase + "/functions/v1/consultation-api";

  function showMessage(text, kind) {
    message.textContent = text;
    message.className = "cancel-message" + (kind ? " " + kind : "");
  }

  if (!/^[0-9a-f]{64}$/.test(token)) {
    showMessage("This cancellation link is invalid, expired, or already used.", "error");
    button.disabled = true;
    return;
  }

  button.addEventListener("click", async function () {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Cancelling…";
    showMessage("Processing your cancellation…");

    try {
      if (!apiBase || !apiKey) throw new Error("The cancellation service is unavailable. Please contact our team.");
      var response = await fetch(apiUrl, {
        method: "POST",
        headers: { apikey: apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cancel_by_token", token: token })
      });
      var result = await response.json().catch(function () { return {}; });
      if (!response.ok) throw new Error(result.error || "Your consultation could not be cancelled.");

      showMessage("Your consultation has been cancelled.", "success");
      button.hidden = true;
      (result.warnings || []).forEach(function (warning) {
        var note = document.createElement("p");
        note.textContent = warning;
        message.appendChild(note);
      });
    } catch (error) {
      showMessage(error.message || "Your consultation could not be cancelled.", "error");
      button.disabled = false;
      button.textContent = "Try cancellation again";
    }
  });
})();
