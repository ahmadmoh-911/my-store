/*
 * Where the app lives now: Cloudflare Workers.
 *
 * It was served before from GitHub Pages (https://ahmadmoh-911.github.io/my-store/)
 * and then from Render (https://storehub-73p4.onrender.com). Anyone who still
 * opens one of those links — a bookmark, an installed home-screen icon, a
 * shared message — is sent to the live site, keeping the screen they were on
 * (#/pos, #/reports…). Data a shop kept in the browser on an old link stays
 * there: the move was made without carrying it over.
 *
 * A classic script (not a module) loaded first in <head>, so the redirect
 * happens before the app boots against the old host. It does nothing on any
 * other host: the live site, localhost, or the Android app.
 */
(function () {
  var LIVE_ORIGIN = 'https://my-store.ahmadmoh911.workers.dev';
  var host = location.hostname.toLowerCase();
  var path = location.pathname;
  if (/\.github\.io$/.test(host)) {
    path = path.replace(/^\/my-store(\/|$)/i, '/');
  } else if (host !== 'storehub-73p4.onrender.com') {
    return;
  }
  location.replace(LIVE_ORIGIN + path + location.search + location.hash);
})();
