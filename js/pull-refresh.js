/**
 * Pull to refresh, in the app's own look.
 *
 * The browser's circle is switched off in css/base.css (`overscroll-behavior`).
 * In its place a tailor's tape comes down from the top edge as the finger
 * pulls; let go past the mark and the page reloads.
 *
 * Only on the main lists. A form screen would lose what was typed, so pulling
 * there does nothing. A sale in progress is safe: the cart survives a reload.
 */
import { el } from './utils.js';
import { getPath } from './router.js';
import { isPanelOpen } from './cart-store.js';

const SCREENS = /^(dashboard|products|pos(\/[\w-]+)?|suppliers|reports)$/;
const SLOP = 12;      // finger travel before the gesture counts as a pull
const ARM_AT = 84;    // how far the tape must come out to refresh
const MAX = 128;

/** Finger travel → tape length: follows the finger, then resists. */
export function pullDistance(dy) {
  const d = Math.max(0, dy - SLOP);
  return MAX * (1 - Math.exp(-d / 130));
}

export const isArmed = (distance) => distance >= ARM_AT;

function canPull(target) {
  if (window.scrollY > 0 || isPanelOpen()) return false;
  if (document.getElementById('boot') || document.querySelector('.scrim')) return false;
  if (!SCREENS.test(getPath())) return false;
  if (target.closest('input, textarea, select')) return false;
  // a list with its own scroll position keeps the gesture until it is at its top
  for (let n = target; n && n !== document.body; n = n.parentElement) {
    if (n.scrollTop > 0) return false;
  }
  return true;
}

export function mountPullRefresh() {
  if (!('ontouchstart' in window)) return;

  const label = el('span.pull__label');
  const host = el(
    'div.pull',
    { 'aria-hidden': 'true' },
    el('div.pull__drop', {}, el('i.pull__tape'), el('span.reel', {}, el('i'))),
    label
  );
  document.body.appendChild(host);

  let start = null;
  let distance = 0;

  const draw = (d) => {
    distance = d;
    host.style.setProperty('--pull', `${d.toFixed(1)}px`);
    host.style.setProperty('--turn', `${(d * 3.2).toFixed(0)}deg`);
    host.classList.toggle('is-armed', isArmed(d));
    label.textContent = isArmed(d) ? 'اترك للتحديث' : 'اسحب للتحديث';
  };
  const reset = () => {
    start = null;
    host.classList.remove('is-pulling');
    draw(0);
  };
  draw(0);

  document.addEventListener('touchstart', (e) => {
    if (host.classList.contains('is-loading')) return;
    if (e.touches.length !== 1) return reset();
    start = canPull(e.target) ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!start) return;
    const dy = e.touches[0].clientY - start.y;
    const dx = Math.abs(e.touches[0].clientX - start.x);
    const pulling = host.classList.contains('is-pulling');
    // scrolled, or a sideways swipe: not ours
    if (e.touches.length !== 1 || window.scrollY > 0 || (!pulling && dx > SLOP && dx > dy)) return reset();
    if (!pulling && dy <= SLOP) return;
    host.classList.add('is-pulling');
    draw(pullDistance(dy));
  }, { passive: true });

  document.addEventListener('touchend', () => {
    if (!start) return;
    if (!isArmed(distance)) return reset();
    start = null;
    host.classList.remove('is-pulling');
    host.classList.add('is-loading');
    draw(ARM_AT);
    label.textContent = 'جارٍ التحديث…';
    location.reload();
  }, { passive: true });

  document.addEventListener('touchcancel', () => start && reset(), { passive: true });
}
