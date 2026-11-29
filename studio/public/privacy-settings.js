/* Opens Google's AdSense consent-revocation message when the publisher CMP is active. */
(function () {
  function openPrivacySettings() {
    var fc = window.googlefc;
    if (fc && typeof fc.showRevocationMessage === "function") {
      if (fc.callbackQueue && typeof fc.callbackQueue.push === "function") {
        fc.callbackQueue.push(fc.showRevocationMessage);
      } else {
        fc.showRevocationMessage();
      }
      return;
    }
    window.location.href = "/privacy.html#advertising-consent";
  }
  document.addEventListener("click", function (event) {
    var link = event.target && event.target.closest ? event.target.closest("[data-privacy-settings]") : null;
    if (!link) return;
    event.preventDefault();
    openPrivacySettings();
  });
})();