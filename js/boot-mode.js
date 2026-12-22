/*
 * Marks a refresh before the first paint, so index.html can show the short
 * "refreshing" loader instead of the full welcome screen. A classic script in
 * <head> (not a module, not inline: the CSP only allows same-origin files).
 */
(function () {
  try {
    var nav = performance.getEntriesByType('navigation')[0];
    if (nav && nav.type === 'reload') document.documentElement.classList.add('is-refresh');
  } catch (e) {
    /* no navigation timing: the welcome screen is shown, which is fine */
  }
})();
