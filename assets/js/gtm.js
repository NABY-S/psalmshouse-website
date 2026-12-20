(function () {
  "use strict";

  if (window.PH_SKIP_CALLBACK_ANALYTICS) return;

  var loaded = false;

  window.addEventListener("ph:cookie-consent-changed", function (event) {
    if (event.detail && event.detail.analytics === true) {
      if (loaded) return;
      loaded = true;
      window.dataLayer = window.dataLayer || [];
      window.dataLayer.push({ "gtm.start": new Date().getTime(), event: "gtm.js" });
      var script = document.createElement("script");
      script.async = true;
      script.src = "https://www.googletagmanager.com/gtm.js?id=GTM-PNXQ465H";
      document.head.appendChild(script);
    } else if (loaded) {
      window.location.reload();
    }
  });
}());
