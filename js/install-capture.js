/*
 * Keeps Chrome's "this site can be installed" event. Chrome fires it once, and
 * it can come before the app's modules have loaded or a minute after opening,
 * so it is caught here, in <head>. A classic script, not inline: the CSP only
 * allows same-origin files.
 *
 * js/install-prompt.js reads window.__saherInstallPrompt, and listens for
 * "saher:installable" for an event that comes late.
 */
(function () {
  var INSTALLED_KEY = 'storehub.app.installed';
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    window.__saherInstallPrompt = e;
    // Chrome only offers what is not installed, so an older mark is out of date.
    try { localStorage.removeItem(INSTALLED_KEY); } catch (err) { /* private mode */ }
    window.dispatchEvent(new Event('saher:installable'));
  });
  window.addEventListener('appinstalled', function () {
    window.__saherInstallPrompt = null;
    try { localStorage.setItem(INSTALLED_KEY, '1'); } catch (err) { /* private mode */ }
  });
})();
