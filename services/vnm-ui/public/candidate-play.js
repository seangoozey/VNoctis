// Candidate test-play helper (loaded synchronously in <head> before game scripts).
// Candidate slots are online-only, no-store test builds. Suppress Ren'Py's offline
// service worker inside candidate builds and unregister any previously registered
// candidate-scope worker so old workers cannot intercept candidate index.html.
(function () {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  var sw = navigator.serviceWorker;
  try {
    if (typeof sw.getRegistrations === 'function') {
      sw.getRegistrations().then(function (registrations) {
        (registrations || []).forEach(function (reg) {
          if (reg && reg.scope && reg.scope.indexOf('/.vnm-candidates/') !== -1) {
            reg.unregister().catch(function () {});
          }
        });
      }).catch(function () {});
    }
    var nativeRegister = sw.register.bind(sw);
    sw.register = function (scriptURL, options) {
      if (typeof scriptURL === 'string' && scriptURL.indexOf('service-worker') !== -1) {
        // Return a permanently pending promise: callers do not get an unhandled
        // rejection and never fall back into offline cache behavior.
        return new Promise(function () {});
      }
      return nativeRegister(scriptURL, options);
    };
  } catch (e) {
    // Never block candidate page load on helper failure.
  }
})();
