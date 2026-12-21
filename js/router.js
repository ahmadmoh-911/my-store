/**
 * Hash router + application navigation.
 *
 * Screens are plain modules that export `render(params)` returning a
 * `.screen` element. The router handles the transition between them (a short
 * slide/fade, direction-aware) so every screen feels consistent.
 *
 * Routes are hash-based (`#/products`) so the app works from any static host
 * or sub-folder without server rewrites.
 */
import { icon, logoImg } from './icons.js';
import { clear, escapeHTML } from './utils.js';
import { closeTopOverlay } from './components.js';
import { isPanelOpen, setPanelOpen } from './cart-store.js';

import dashboardScreen from './screens/dashboard.js';
import productsScreen from './screens/products.js';
import productFormScreen from './screens/product-form.js';
import productViewScreen from './screens/product-view.js';
import posScreen from './screens/pos.js';
import suppliersScreen from './screens/suppliers.js';
import reportsScreen from './screens/reports.js';
import settingsScreen from './screens/settings.js';
import activateScreen from './screens/activate.js';
import activationRequestScreen from './screens/activation-request.js';
import interimGateScreen from './screens/interim-gate.js';
import { isInterim } from './build-config.js';
import { isInterimUnlocked } from './interim-activation.js';

/* ------------------------------------------------------------------ *
 * Route table — `order` drives the transition direction (back vs forward)
 * ------------------------------------------------------------------ */
export const ROUTES = [
  { order: 0, match: /^dashboard$/, nav: 'dashboard', screen: dashboardScreen },
  { order: 1, match: /^products$/, nav: 'products', screen: productsScreen },
  { order: 2, match: /^product\/(new|[\w-]+)$/, nav: 'products', screen: productFormScreen },
  { order: 2.5, match: /^product\/([\w-]+)\/view$/, nav: 'products', screen: productViewScreen },
  { order: 3, match: /^pos(?:\/([\w-]+))?$/, nav: 'pos', screen: posScreen },
  { order: 4, match: /^suppliers$/, nav: 'suppliers', screen: suppliersScreen },
  // The id MUST be captured: the router hands screens `m.slice(1)`, so without
  // the group `params` arrives empty and suppliers.js falls back to the list.
  { order: 5, match: /^supplier\/([\w-]+)$/, nav: 'suppliers', screen: suppliersScreen },
  { order: 6, match: /^reports$/, nav: 'reports', screen: reportsScreen },
  { order: 7, match: /^settings$/, nav: 'settings', screen: settingsScreen },
  { order: 8, match: /^activate$/, nav: null, screen: activateScreen },
  { order: 8.5, match: /^activation-request$/, nav: null, screen: activationRequestScreen },
  // The interim build's date-code gate. Present in the route table in every
  // build (a route that only exists in one build is a route that can 404),
  // but only ever reached while the gate is locked.
  { order: 0.5, match: /^interim$/, nav: null, screen: interimGateScreen },
];

/**
 * Navigation models.
 *
 * The phone is the primary target, so the bottom bar stays short — with
 * "بيع جديد" promoted because it is the action a shop reaches for most.
 *
 * "التقارير" has to be in BOTTOM_NAV, not only in SIDE_NAV: the sidebar is
 * `display: none` below 900px, so a screen listed only there had no navigation
 * at all on the device this app actually runs on.
 *
 * There is no cart button here, and that is deliberate. It used to be the sixth
 * item: a button that opened the floating basket, in a bar whose other five
 * items are all destinations — and the only way to reach a half-finished
 * invoice from a screen that has nothing to do with selling. The cart is a
 * sale-screen instrument now (see cart-bar.js): on POS the topbar button opens
 * it and the bar peeks at the bottom, and everywhere else no part of it is
 * drawn. Five items also means each one keeps a comfortable tap target on a
 * 360px phone, which six squeezed them under.
 *
 * Settings is deliberately NOT here. It stays
 * in SIDE_NAV for desktop and is one tap away on mobile from the settings
 * icon-btn main.js puts in the topbar, so nothing becomes unreachable.
 */
export const BOTTOM_NAV = [
  { id: 'dashboard', label: 'الرئيسية', icon: 'dashboard', href: '#/dashboard' },
  { id: 'products', label: 'المخزن', icon: 'package', href: '#/products' },
  { id: 'pos', label: 'بيع جديد', icon: 'store', href: '#/pos', primary: true },
  { id: 'suppliers', label: 'الموردون', icon: 'truck', href: '#/suppliers' },
  { id: 'reports', label: 'التقارير', icon: 'chart', href: '#/reports' },
];

export const SIDE_NAV = [
  { id: 'dashboard', label: 'الرئيسية', icon: 'dashboard', href: '#/dashboard' },
  { id: 'pos', label: 'بيع جديد', icon: 'store', href: '#/pos' },
  { id: 'products', label: 'المخزن', icon: 'package', href: '#/products' },
  { id: 'suppliers', label: 'الموردون', icon: 'truck', href: '#/suppliers' },
  { id: 'reports', label: 'التقارير', icon: 'chart', href: '#/reports' },
  { id: 'settings', label: 'الإعدادات', icon: 'settings', href: '#/settings' },
];

/** Every destination reachable from the chrome, used for badge/active lookups. */
export const NAV_ITEMS = [...BOTTOM_NAV, ...SIDE_NAV];

const TRANSITION_MS = 170;

let currentRoute = null;      // { path, route, params, order }
let lastOrder = 0;
let lowStockCount = 0;
const listeners = new Set();

export function onRoute(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getPath() {
  return (location.hash || '#/dashboard').replace(/^#\/?/, '').replace(/\/+$/, '');
}

export function getCurrentRoute() {
  return currentRoute;
}

export function navigate(path, { replace = false } = {}) {
  const target = `#/${String(path).replace(/^#?\/?/, '')}`;
  if (location.hash === target) {
    render();
    return;
  }
  if (replace) {
    // a replaced entry keeps its number: it is the same step in the history
    entry -= 1;
    location.replace(target);
  }
  else location.hash = target;
}

function match(path) {
  for (const r of ROUTES) {
    const m = path.match(r.match);
    if (m) return { route: r, params: m.slice(1) };
  }
  return { route: ROUTES[0], params: [] };
}

/* ------------------------------------------------------------------ *
 * Navigation chrome (sidebar + bottom bar)
 * ------------------------------------------------------------------ */

function buildNavItem(item, activeId) {
  const a = document.createElement('a');
  a.className = 'nav-item' + (item.primary ? ' nav-item--primary' : '') + (item.id === activeId ? ' is-active' : '');
  a.href = item.href;
  a.dataset.nav = item.id;
  a.innerHTML =
    icon(item.icon) +
    `<span>${escapeHTML(item.label)}</span>` +
    (item.id === 'products' && lowStockCount > 0
      ? `<span class="nav-item__badge" title="${lowStockCount} منتج منخفض المخزون">${lowStockCount}</span>`
      : '');
  return a;
}

export function renderNav(activeId) {
  const bottom = document.getElementById('bottomnav');
  const sidebar = document.getElementById('sidebar');
  if (!bottom || !sidebar) return;

  clear(bottom);
  BOTTOM_NAV.forEach((item) => bottom.appendChild(buildNavItem(item, activeId)));

  clear(sidebar);
  sidebar.innerHTML =
    `<a class="sidebar__brand" href="#/dashboard">` +
    `<span class="brand__mark">${logoImg('ستور هاب')}</span>` +
    `</a>` +
    `<div class="sidebar__label">القائمة</div>`;
  SIDE_NAV.forEach((item) => sidebar.appendChild(buildNavItem(item, activeId)));

  const foot = document.createElement('div');
  foot.className = 'sidebar__foot';
  foot.id = 'sidebar-foot';
  sidebar.appendChild(foot);
}

/** Refresh the low-stock badge shown on the "المنتجات" nav item. */
export function setLowStockCount(n) {
  lowStockCount = n;
  const active = document.querySelector('.bottomnav .nav-item.is-active')?.dataset.nav;
  renderNav(active || currentRoute?.route.nav || 'dashboard');
}

/* ------------------------------------------------------------------ *
 * Render pipeline
 * ------------------------------------------------------------------ */

async function render() {
  const path = getPath();

  // Interim-build guard. While the date code has not been accepted, no screen
  // other than the gate itself may be drawn — not by tapping a nav item and not
  // by typing a hash by hand. Guarding here, rather than only at boot, is what
  // closes the deep-link hole; guarding at boot alone would let `#/pos` in.
  // It is a one-line branch on a build constant, so the full build never runs it.
  if (isInterim() && path !== 'interim' && !isInterimUnlocked()) {
    if (location.hash !== '#/interim') location.replace('#/interim');
    return;
  }

  const { route, params } = match(path);

  // never animate out a screen that is being replaced by itself
  const sameScreen = currentRoute && currentRoute.path === path;
  const forward = route.order >= lastOrder;

  const view = document.getElementById('view');
  if (!view) return;

  let next;
  try {
    next = route.screen.render(params);
  } catch (err) {
    console.error('[router] render failed:', err);
    next = document.createElement('div');
    next.className = 'screen';
    next.innerHTML = `<div class="empty"><div class="empty__art">${icon('alert')}</div><h3>تعذّر فتح الشاشة</h3><p>${escapeHTML(err.message || String(err))}</p></div>`;
  }

  // the screen currently on top — during a swap that is the newest child, not
  // the first, so a burst of rapid navigations still fades the right screen
  const old = view.lastElementChild;

  // give the outgoing screen a chance to release charts/timers before it dies
  if (currentRoute && currentRoute.path !== path && currentRoute.route.screen.destroy) {
    try {
      currentRoute.route.screen.destroy();
    } catch (e) {
      console.error('[router] destroy failed', e);
    }
  }

  const swapping = Boolean(old) && !sameScreen;

  // The outgoing screen fades out underneath the incoming one. It is taken out
  // of flow so the new screen can be mounted *immediately* — screens load their
  // data asynchronously and skip painting while they are still detached, so the
  // mount has to happen before any await.
  if (swapping) {
    old.classList.remove('is-entering');
    old.classList.add('is-leaving');
    old.dataset.dir = forward ? 'fwd' : 'back';
    view.classList.add('is-swapping');
  } else {
    clear(view);
  }

  next.classList.add('screen');
  next.dataset.dir = forward ? 'fwd' : 'back';
  next.classList.add('is-entering');
  view.appendChild(next);
  view.scrollTop = 0;
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });

  next.addEventListener(
    'animationend',
    () => next.classList.remove('is-entering'),
    { once: true }
  );

  currentRoute = { path, route, params, order: route.order };
  lastOrder = route.order;
  renderNav(route.nav);
  // The cart is a sale-screen instrument: this class is the single switch that
  // decides whether the floating bar, its panel and the topbar count are drawn.
  document.body.classList.toggle('is-pos', path === 'pos');

  // let the screen know it is live (for chart teardown etc.)
  listeners.forEach((fn) => {
    try {
      fn(currentRoute, old);
    } catch (e) {
      console.error('[router] listener error', e);
    }
  });

  if (swapping) {
    await new Promise((r) => setTimeout(r, TRANSITION_MS - 40));
    // Always drop the screen we were fading out, even if a newer navigation
    // started meanwhile — otherwise every interrupted swap leaks a screen.
    old.remove();
    if (!view.querySelector('.screen.is-leaving')) view.classList.remove('is-swapping');
  }
}

/** Force a re-render of the active screen (after data changes). */
export function refresh() {
  render();
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

/* --- the phone's Back button -------------------------------------------
 *
 * On a phone Back means "close what is on top". A sheet or the cart is not a
 * page, so the browser used to leave the whole screen behind it instead, and a
 * half-filled form went with it. Every history entry is numbered here: when a
 * lower number comes up the owner pressed Back, and if something was open (or
 * the form has unsaved work) the browser is sent forward again to where it was.
 * ------------------------------------------------------------------------ */

let entry = 0;          // number of the history entry on screen
let ignoreNext = false; // the next change is our own step back to the screen
let leaveGuard = null;

/**
 * Asks before the current screen is left. `fn` resolves true to let go.
 * It is dropped as soon as another screen is shown; pass null to drop it early,
 * for instance once the form is saved.
 */
export function setLeaveGuard(fn) {
  leaveGuard = fn;
}

function stamp(i) {
  entry = i;
  try {
    history.replaceState({ i }, '');
  } catch {
    /* Back then simply behaves as the browser's own */
  }
}

/** Closes the top sheet, dialog or cart panel. False when nothing was open. */
function closeWhatIsOpen() {
  if (closeTopOverlay()) return true;
  if (isPanelOpen()) {
    setPanelOpen(false);
    return true;
  }
  return false;
}

async function onHashChange() {
  if (ignoreNext) {
    ignoreNext = false;
    return;
  }
  const i = history.state?.i;
  const known = Number.isInteger(i);
  const back = known && i < entry;
  const undo = () => {
    ignoreNext = true;
    history.go(known ? entry - i : -1);
  };

  if (back && closeWhatIsOpen()) {
    undo();
    return;
  }
  if (leaveGuard && currentRoute && getPath() !== currentRoute.path) {
    const target = getPath();
    const guard = leaveGuard;
    undo();
    if (await guard()) {
      leaveGuard = null;
      navigate(target);
    }
    return;
  }
  leaveGuard = null;
  stamp(known ? i : entry + 1);
  render();
}

/** Back onto the entry before the first screen: same address, so no hashchange. */
function onPopState() {
  const i = history.state?.i;
  if (!Number.isInteger(i) || i >= entry || getPath() !== currentRoute?.path) return;
  if (closeWhatIsOpen()) {
    history.go(entry - i);
    return;
  }
  entry = i;
  history.back();
}

export function startRouter() {
  if (!location.hash || location.hash === '#' || location.hash === '#/') {
    history.replaceState(null, '', '#/dashboard');
  }
  if (Number.isInteger(history.state?.i)) {
    entry = history.state.i; // a reload: the numbering is still there
  } else {
    stamp(0);
    try {
      history.pushState({ i: 1 }, '');
      entry = 1;
    } catch {
      /* no spare entry: Back on the first screen leaves the app */
    }
  }
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('popstate', onPopState);
  return render();
}

/** Sets the topbar store pill / title without a full re-render. */
export function setTopbarContext(title, { showBack = false, onBack = null } = {}) {
  const host = document.getElementById('topbar-context');
  if (host) {
    clear(host);
    host.appendChild(document.createTextNode(title));
  }
  const back = document.getElementById('topbar-back');
  if (back) {
    back.hidden = !showBack;
    back.onclick = onBack;
  }
}
