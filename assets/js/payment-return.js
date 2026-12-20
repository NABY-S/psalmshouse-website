(function () {
  "use strict";
  var params = new URLSearchParams(location.search);
  var flow = params.get("flow");
  var message = document.getElementById("payment-return-message");
  var retry = document.getElementById("payment-return-retry");
  var eventLink = document.getElementById("payment-return-event");
  var checking = false;

  if (!/^[a-f0-9]{32}$/.test(flow || "")) {
    message.textContent = params.get("error") === "unavailable"
      ? "We could not start payment verification. Please contact the event organiser."
      : "We could not find this payment return. Please contact the event organiser.";
    return;
  }

  function verify() {
    if (checking) return;
    checking = true;
    retry.hidden = true;
    message.textContent = "Checking your payment...";
    fetch("/api/payment-return", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flow: flow })
    }).then(function (response) {
      return response.json().then(function (result) {
        if (!response.ok || !result || result.confirmed !== true) {
          message.textContent = result && result.error || "Payment could not be confirmed yet. Please retry.";
          retry.hidden = response.status === 409 || response.status === 410;
          return;
        }
        message.textContent = result.email_sent
          ? "Payment confirmed. Your registration and event details have been emailed to you."
          : result.email_pending
            ? "Payment confirmed. Your event confirmation email is being sent."
            : "Payment confirmed. Your registration is complete.";
        if (typeof result.event_slug === "string" && result.event_slug) {
          eventLink.href = "https://naby-s.github.io/psalmshouse-website/event.html?e=" + encodeURIComponent(result.event_slug);
          eventLink.textContent = "View event";
        }
      });
    }).catch(function () {
      message.textContent = "Payment could not be confirmed yet. Please retry.";
      retry.hidden = false;
    }).finally(function () { checking = false; });
  }

  retry.addEventListener("click", verify);
  verify();
}());
