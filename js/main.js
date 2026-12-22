/**
 * Application entry point.
 *
 * Responsibilities:
 *   1. register the service worker (offline support)
 *   2. build the persistent chrome (topbar + sidebar footer)
 *   3. optionally seed demo data (opt-in only — a real first run stays empty)
 *   4. start the router and remove the boot splash after its minimum time
 *   5. keep the connectivity indicator in sync
 *   6. remember the install prompt for the Settings screen
 */
import { icon, logoImg } from './icons.js';
import { el, fromHTML, clear, escapeHTML, wait } from './utils.js';
import { getSettings, listProducts } from './db.js';
import { lowStockProducts } from './analytics.js';
import { seedIfEmpty } from './seed.js';
import { toast, closeTopOverlay } from './components.js';
import { startRouter, renderNav, setLowStockCount, onRoute, navigate, getPath } from './router.js';
import { mountPullRefresh } from './pull-refresh.js';
import { mountCartBar, cartAffordanceVisible, openCart } from './cart-bar.js';
import { isNative, onNativeBack, minimizeApp } from './native.js';
import { platformInfo } from './platform.js';
import { getEntitlement, getEntitlementMessage, needsOnlineVerification, verifyAndUpdate, ENTITLEMENT_STATE } from './entitlement.js';
import { isInterim } from './build-config.js';
import { refreshInterimGate } from './interim-activation.js';
import { isAuthenticatedLocally, getCurrentAccount } from './auth-client.js';
import { watchCloudSaving } from './cloud-sync.js';
import { announceCloudStops, keepScreenCurrent, offerCloudSaving } from './cloud-ui.js';

/* ------------------------------------------------------------------ *
 * Service worker
 * ------------------------------------------------------------------ */

/**
 * How long to wait after a load before asking the browser to look for a new
 * worker. Long enough not to compete with boot, short enough that the owner is
 * not left on yesterday's build.
 */
const SW_UPDATE_AFTER_MS = 3000;

/** How often an app left open looks for an update. */
const SW_UPDATE_EVERY_MS = 15 * 60 * 1000;

/**
 * Set once the page has reloaded itself into a new worker, so the reload can
 * never become a loop. sessionStorage rather than a module variable because the
 * whole point is to survive the reload it is guarding.
 */
const SW_RELOAD_FLAG = 'saher:sw-reloaded';

function registerServiceWorker() {
  // Inside the Android shell every file is already bundled in the APK, so the
  // cache layer is redundant and a second one only risks serving stale assets.
  if (isNative()) return;
  if (!('serviceWorker' in navigator)) return;

  let reloading = false;
  let userAsked = false;

  /**
   * Reload once after a new worker takes control. When the owner tapped
   * "حدّث الآن" it always reloads; otherwise only once per session, so a
   * worker that claims on its own can never become a reload loop.
   */
  const reloadIntoNewWorker = () => {
    if (reloading) return;
    let alreadyReloaded = false;
    try {
      alreadyReloaded = sessionStorage.getItem(SW_RELOAD_FLAG) === '1';
      sessionStorage.setItem(SW_RELOAD_FLAG, '1');
    } catch {
      /* private mode: the flag is a safety net, not a requirement */
    }
    if (alreadyReloaded && !userAsked) return;
    reloading = true;
    location.reload();
  };

  /** "في تحديث جديد" with a button; shown once per waiting worker. */
  let shownFor = null;
  const offerUpdate = (worker) => {
    if (!worker || shownFor === worker) return;
    shownFor = worker;
    document.getElementById('update-bar')?.remove();
    const bar = el(
      'div.update-bar',
      { id: 'update-bar', role: 'status' },
      fromHTML(icon('refresh', 18)),
      el('span', { text: 'في تحديث جديد للبرنامج' }),
      el('button', {
        type: 'button',
        text: 'حدّث الآن',
        onClick: () => {
          userAsked = true;
          bar.querySelector('button').disabled = true;
          worker.postMessage('SKIP_WAITING');
          // a worker that cannot take over still gets the new files on reload
          setTimeout(() => location.reload(), 4000);
        },
      }),
      el('button.update-bar__x', { type: 'button', 'aria-label': 'لاحقاً', html: icon('x', 16), onClick: () => bar.remove() })
    );
    document.body.appendChild(bar);
  };

  navigator.serviceWorker.addEventListener('controllerchange', reloadIntoNewWorker);

  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('sw.js', {
        // Without this the worker script itself may be served from the HTTP
        // cache, so a redeploy can go unnoticed at the root of the chain.
        updateViaCache: 'none',
      });

      /**
       * Asks the browser to re-fetch sw.js and diff it against the running one.
       *
       * The browser decides whether anything changed — we never force anything.
       * Throttled, because this runs on a phone battery and a rejected network
       * simply means the old build stays, which is the correct offline answer.
       */
      let lastCheck = 0;
      const checkForUpdate = () => {
        const now = Date.now();
        if (now - lastCheck < 10 * 60 * 1000) return;
        lastCheck = now;
        reg.update().catch(() => null);
      };

      // A worker that finished installing while this page was open, or one
      // that installed while the app was closed: offer it, never force it.
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', () => {
          if (sw.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(sw);
        });
      });
      if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);

      checkForUpdate();
      setTimeout(checkForUpdate, SW_UPDATE_AFTER_MS);

      // A till that stays open and on screen all day fires none of the events
      // below, so without a timer it would never hear about an update.
      setInterval(checkForUpdate, SW_UPDATE_EVERY_MS);

      // Coming back to a long-lived tab is the other moment an update is
      // likely waiting — this is the "opened the app again" signal on mobile.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkForUpdate();
      });

      // And after returning from another PWA/tab, where the clock is different.
      window.addEventListener('pageshow', (e) => {
        if (e.persisted) checkForUpdate();
      });
    } catch (err) {
      console.warn('[sw] registration failed', err);
    }
  });
}

/* ------------------------------------------------------------------ *
 * Topbar
 * ------------------------------------------------------------------ */

let currentSettings = null;

function buildTopbar() {
  const bar = document.getElementById('topbar');
  if (!bar) return;

  clear(bar);

  // The brand is decoration, not a link. It looked like a button, so it read
  // as one — tapping the app's own name and being thrown to the dashboard is
  // the kind of thing that makes people tap it twice to see if it broke.
  // The logo, transparent and at a size it can be read at.
  bar.appendChild(el('span.brand', { 'aria-hidden': 'true' }, el('span.brand__mark', {}, fromHTML(logoImg()))));

  // The store's name is the title of the bar; under it, in words, whether the
  // device is online. Offline is normal for this app, so it reads as a state
  // ("بدون إنترنت · يعمل محلياً"), never as an error.
  bar.appendChild(
    el(
      'div.store-title',
      { id: 'store-pill' },
      el('span.store-title__name.store-pill__name', { id: 'topbar-context', text: '—' }),
      el(
        'span.store-title__net',
        { id: 'net-state', role: 'status' },
        el('span.store-title__net-ico', { id: 'net-ico', html: icon('wifi', 13) }),
        el('span', { id: 'net-text', text: 'متصل' })
      )
    )
  );

  const end = el('div.topbar__end');

  // The storefront button beside the settings gear is the cart's own handle.
  //
  // It used to be a shortcut to the sale screen and nothing else, which is why
  // the cart needed a sixth slot in the bottom bar: the only button near the top
  // of the screen could not be the cart. Now that the cart belongs to the sale
  // screen, this button *is* it there — one tap to the invoice in progress,
  // with or without anything in it. Outside the sale screen there is no cart to
  // open, so the same button goes to the sale screen and says so.
  //
  // It never goes to the dashboard. That is what the brand name and the bottom
  // bar's "الرئيسية" are for, and neither of those is a cart.
  end.appendChild(
    el(
      'button.icon-btn.topbar-cart',
      {
        type: 'button',
        id: 'topbar-cart',
        'aria-label': 'بيع جديد',
        title: 'بيع جديد',
        onClick: onCartButton,
      },
      fromHTML(icon('store')),
      el('span.topbar-cart__badge', { 'aria-hidden': 'true' })
    )
  );
  end.appendChild(
    el(
      'button.icon-btn',
      { type: 'button', 'aria-label': 'الإعدادات', title: 'الإعدادات', onClick: () => navigate('settings') },
      fromHTML(icon('settings'))
    )
  );
  bar.appendChild(end);
}

/**
 * The topbar cart button's one action.
 *
 * Resolved at click time rather than bound at build time, because the cart bar
 * is mounted after the topbar and because whether this button is a cart or a
 * shortcut depends on the current screen.
 */
function onCartButton() {
  if (cartAffordanceVisible()) {
    openCart();
    return;
  }
  navigate('pos');
}

function paintStoreName() {
  const node = document.getElementById('topbar-context');
  if (node && currentSettings) node.textContent = currentSettings.storeName;

  const foot = document.getElementById('sidebar-foot');
  if (foot && currentSettings) {
    clear(foot);
    foot.appendChild(
      el(
        'button.sidebar__store',
        { type: 'button', onClick: () => navigate('settings') },
        currentSettings.logo
          ? el('img', { src: currentSettings.logo, alt: '' })
          : el('span.logo-ph', { html: icon('hanger') }),
        el(
          'div',
          {},
          el('b', { class: 'store-pill__name', text: currentSettings.storeName }),
          el('span', { text: currentSettings.storeTagline || 'إدارة المتجر' })
        )
      )
    );
  }
}

/* ------------------------------------------------------------------ *
 * Connectivity indicator
 * ------------------------------------------------------------------ */

function wireConnectivity() {
  const sync = () => {
    const on = navigator.onLine;
    document.body.classList.toggle('is-offline', !on);
    const text = document.getElementById('net-text');
    const ico = document.getElementById('net-ico');
    if (text) text.textContent = on ? 'متصل' : 'بدون إنترنت · يعمل محلياً';
    if (ico) ico.innerHTML = icon(on ? 'wifi' : 'wifiOff', 13);
  };

  window.addEventListener('online', () => {
    sync();
    toast('رجع الإنترنت', 'ok', 1800);
  });
  window.addEventListener('offline', () => {
    sync();
    toast('انقطع الإنترنت. البرنامج شغال عادي', 'warn', 2600);
  });
  sync();
}

/* ------------------------------------------------------------------ *
 * Ember background
 * ------------------------------------------------------------------ */

/**
 * The red glow behind the glass. Three soft blobs, each drifting to a new
 * random spot every 16–28 s with a transition as long as the wait, so the
 * movement never repeats and never stops. Only `transform` changes, once per
 * blob per cycle, so it costs nothing between moves. Still on weak phones and
 * with reduced motion.
 */
function mountEmber() {
  if (document.getElementById('ember')) return;
  const host = el('div.ember', { id: 'ember', 'aria-hidden': 'true' });
  const blobs = [1, 2, 3].map((n) => el(`span.ember__blob.ember__blob--${n}`));
  blobs.forEach((b) => host.appendChild(b));
  document.body.prepend(host);

  const still =
    document.documentElement.classList.contains('fx-lite') ||
    (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (still) return;

  const rand = (min, max) => min + Math.random() * (max - min);
  const move = (b) => {
    const ms = Math.round(rand(16000, 28000));
    b.style.transitionDuration = `${ms}ms`;
    b.style.transform = `translate3d(${rand(-28, 28).toFixed(1)}vw, ${rand(-22, 22).toFixed(1)}vh, 0) scale(${rand(0.85, 1.25).toFixed(2)})`;
    setTimeout(() => move(b), ms);
  };
  // first move soon, staggered, so the screen is alive from the start
  blobs.forEach((b, i) => setTimeout(() => move(b), 300 + i * 900));
}

/* ------------------------------------------------------------------ *
 * Install prompt (Android/Chrome/Edge)
 * ------------------------------------------------------------------ */

function wireInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    window.__saherInstallPrompt = e;
  });
  window.addEventListener('appinstalled', () => {
    window.__saherInstallPrompt = null;
    toast('تم تثبيت التطبيق', 'ok');
  });
}

/* ------------------------------------------------------------------ *
 * Low-stock badge
 * ------------------------------------------------------------------ */

async function refreshLowStockBadge() {
  try {
    const threshold = currentSettings?.lowStockThreshold ?? 5;
    const products = await listProducts();
    const low = lowStockProducts(products, threshold);
    setLowStockCount(low.length);
  } catch {
    /* badge is cosmetic — never block the UI on it */
  }
}

/* ------------------------------------------------------------------ *
 * Hardware back button (Android)
 * ------------------------------------------------------------------ */

/**
 * WebView has no Escape key, so the physical back button is mapped to the
 * closest equivalent: close the topmost overlay, else walk back through the
 * screens visited in this session, else send the app to the background.
 */
function wireNativeBack() {
  if (!isNative()) return;

  // seeded with the screen already on screen, so the first back press has
  // somewhere to go even before the user has navigated anywhere
  const trail = [getPath()];
  onRoute(() => {
    const path = getPath();
    if (trail[trail.length - 1] !== path) trail.push(path);
  });

  onNativeBack(() => {
    if (closeTopOverlay()) return;

    if (trail.length > 1) {
      trail.pop();
      navigate(trail[trail.length - 1], { replace: true });
      return;
    }

    // already at the start of the session — don't kill the app outright
    minimizeApp();
  });
}

/* ------------------------------------------------------------------ *
 * Global niceties
 * ------------------------------------------------------------------ */

function wireGlobalHandlers() {
  // print → clear the print root afterwards so the DOM never holds a big table
  window.addEventListener('afterprint', () => {
    const root = document.getElementById('print-root');
    if (root) clear(root);
  });

  // block pinch-zoom double-tap on iOS outside form fields
  let lastTouch = 0;
  document.addEventListener(
    'touchend',
    (e) => {
      const now = Date.now();
      if (now - lastTouch < 300 && !e.target.closest('input,textarea,select,[contenteditable]')) {
        e.preventDefault();
      }
      lastTouch = now;
    },
    { passive: false }
  );
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

/**
 * How long the welcome screen is guaranteed to stay before the shutter lifts.
 * Shorter than this it flashes past and reads as a glitch. A refresh is someone
 * waiting to get back to work, so its loader only stays long enough to be seen.
 */
const SPLASH_MIN_MS = 1900;
const REFRESH_MIN_MS = 450;

/** Writes the owner's name on the shutter; without one, the logo stands alone. */
function paintOwnerName() {
  const host = document.getElementById('boot-name');
  if (!host) return;
  const who = (currentSettings?.ownerName || '').trim();
  host.classList.toggle('is-long', who.length > 8);
  host.textContent = who;
}

/**
 * Performs the licence entitlement check on startup.
 * Returns the entitlement object so the app can react if needed.
 */
const LICENCE_RECHECK_MS = 30 * 60 * 1000;

/**
 * Keeps an app that stays open in step with the licence: a suspension stops the
 * shop within half an hour, and lifting it brings the shop back, without anyone
 * restarting anything. Being offline, or the server being down, changes nothing.
 */
function watchLicence() {
  let last = Date.now();
  let running = false;
  const check = async () => {
    if (running || !navigator.onLine || document.visibilityState !== 'visible') return;
    if (Date.now() - last < LICENCE_RECHECK_MS) return;
    running = true;
    last = Date.now();
    try {
      const before = await getEntitlement();
      if (!before.license) return;
      const { entitlement } = await verifyAndUpdate();
      if (before.canSell && !entitlement.canSell) {
        toast(await getEntitlementMessage(), 'err', 8000);
      } else if (!before.canSell && entitlement.canSell) {
        toast('رجع الترخيص شغال، فيك تبيع.', 'ok', 5000);
      }
    } catch (err) {
      console.warn('[licence] re-check failed', err);
    } finally {
      running = false;
    }
  };
  setInterval(check, 60 * 1000);
  document.addEventListener('visibilitychange', check);
}

/**
 * Asks the browser not to clear the shop's data when the device runs low on
 * space. The answer changes nothing here: the shop works either way.
 */
async function keepStorage() {
  try {
    if (await navigator.storage?.persisted?.()) return;
    await navigator.storage?.persist?.();
  } catch (err) {
    console.info('[boot] persistent storage not available', err);
  }
}

async function checkEntitlementOnStartup() {
  try {
    const entitlement = await getEntitlement();
    console.info('[boot] Entitlement check:', {
      state: entitlement.state,
      canSell: entitlement.canSell,
      licenseStatus: entitlement.license?.status,
      licenseId: entitlement.license?.licenseId,
      authGoogleSub: entitlement.authGoogleSub,
      licenseBoundTo: entitlement.licenseBoundTo,
    });

    // If we need online verification and we're online, do it now (non-blocking)
    if (await needsOnlineVerification() && navigator.onLine) {
      console.info('[boot] Online verification needed, attempting...');
      try {
        const { entitlement: newEntitlement } = await verifyAndUpdate();
        console.info('[boot] Online verification result:', {
          state: newEntitlement.state,
          canSell: newEntitlement.canSell,
        });
        return newEntitlement;
      } catch (err) {
        console.warn('[boot] Online verification failed, using cached entitlement:', err);
        // Return cached entitlement — the grace period logic will handle offline
        return entitlement;
      }
    }

    return entitlement;
  } catch (err) {
    console.error('[boot] Entitlement check failed:', err);
    // Fail safe — return a blocking entitlement
    return {
      state: ENTITLEMENT_STATE.UNACTIVATED,
      canSell: false,
      license: null,
      auth: null,
    };
  }
}

/**
 * Runs the weekly Google Drive backup, if everything says it is time.
 *
 * This is the whole launch-time integration, and it is deliberately the last
 * thing boot does and the only thing that is not awaited. Three properties
 * matter here, and all three are about what happens when this *fails*:
 *
 *   1. **It cannot stop the shop opening.** Every gate returns without throwing,
 *      and the promise is not awaited by `boot`.
 *   2. **It cannot block selling.** There is no awaiting of the network anywhere
 *      on the path to a sale.
 *   3. **A failure is recorded, not shown.** The owner finds out about it in
 *      Settings, where there is context for what to do, rather than as a toast
 *      over a screen they were trying to work with.
 *
 * A backup is not a synchronisation, so there is no timer here and nothing
 * scheduled: this runs at most once per launch, and only when the week is up.
 *
 * @param {object} entitlement  the result of the startup entitlement check
 * @returns {Promise<void>}
 */
async function runScheduledBackup(entitlement) {
  try {
    const { getBackupRecord } = await import('./identity-store.js');
    const { maybeRunBackup, SKIP } = await import('./backup-scheduler.js');
    const driveAuth = await import('./drive-auth-client.js');

    const record = await getBackupRecord();

    // `getEntitlement` is a pure local computation, so `authenticated` is read
    // from the auth session rather than guessed from the entitlement state: a
    // shop whose licence expired is still a signed-in shop, and it should be
    // able to see its backup rather than silently losing it.
    const authenticated = Boolean(entitlement?.auth?.googleSub || entitlement?.authGoogleSub);

    const outcome = await maybeRunBackup({
      db: { exportAll: () => import('./db.js').then((m) => m.exportAll()) },
      record,
      online: navigator.onLine !== false,
      authenticated,
      entitled: entitlement?.canSell === true,
      // Status first, token second. Asking for a token before knowing Drive is
      // connected would mint a credential on every single launch.
      driveConnected: await driveAuth
        .getDriveStatus()
        .then((s) => s.connected)
        .catch(() => false),
      getAccessToken: async () => (await driveAuth.getDriveAccessToken()).accessToken,
      appVersion: platformInfo().appVersion,
    });

    // Skips are the normal case and stay in the console at info level; only a
    // genuine failure is worth a warning.
    if (outcome.ok) {
      console.info(`[backup] completed — ${outcome.result.fileId} (${outcome.result.bytes} bytes)`);
    } else if (outcome.reason === SKIP.NOT_DUE) {
      console.info('[backup] not due yet');
    } else if (!outcome.skipped) {
      console.warn('[backup] failed:', outcome.error);
    }
  } catch (err) {
    // Belt and braces: `maybeRunBackup` already swallows its own failures, so
    // reaching here means something in the surrounding wiring broke. It still
    // must not reach the user as an error.
    console.warn('[backup] skipped:', err?.message || err);
  }
}

/* ------------------------------------------------------------------ *
 * Effects tier
 * ------------------------------------------------------------------ */

/**
 * Turns the moving background and the blurred chrome off on weak phones
 * (css/ember.css, `html.fx-lite`). Two cores or less, or at most 2 GB of
 * memory, is where a blurred bar over a moving layer starts to drop frames.
 * Browsers that do not report a value are treated as capable.
 */
export function effectsTier(nav = navigator) {
  const cores = Number(nav.hardwareConcurrency) || 8;
  const memory = Number(nav.deviceMemory) || 8;
  return cores <= 2 || memory <= 2 ? 'lite' : 'full';
}

function applyEffectsTier() {
  if (effectsTier() === 'lite') document.documentElement.classList.add('fx-lite');
}

/**
 * An app does not zoom. The viewport tag forbids it, but Safari on iPhone
 * ignores that, so its pinch gesture and double-tap zoom are cancelled here.
 * Inputs are 16px or larger (css), so focusing one never zooms either.
 */
function lockZoom() {
  const stop = (e) => e.preventDefault();
  ['gesturestart', 'gesturechange', 'gestureend'].forEach((t) => document.addEventListener(t, stop, { passive: false }));
  document.addEventListener('touchmove', (e) => { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });
  let lastTap = 0;
  document.addEventListener(
    'touchend',
    (e) => {
      const now = Date.now();
      if (now - lastTap < 300 && !e.target.closest('input, textarea, select')) e.preventDefault();
      lastTap = now;
    },
    { passive: false }
  );
}

async function boot() {
  applyEffectsTier();
  lockZoom();
  mountEmber();
  const splash = document.getElementById('boot');
  const shell = document.getElementById('shell');
  const openedAt = performance.now();

  try {
    currentSettings = await getSettings();
  } catch (err) {
    console.error('[boot] settings failed', err);
    currentSettings = null;
  }
  paintOwnerName();

  // A first run stays genuinely empty — no demo products, no demo sales, no
  // opening balance. The demo catalogue is still available (the test harness
  // and any developer build opt into it explicitly) but it is never what a
  // shop owner sees on their own phone.
  try {
    const result = await seedIfEmpty();
    if (result.seeded) {
      console.info(`[boot] seeded ${result.products} products, ${result.sales} sales, ${result.suppliers} suppliers`);
    }
    currentSettings = await getSettings();
  } catch (err) {
    console.error('[boot] seed failed', err);
  }

  buildTopbar();
  paintStoreName();
  keepStorage();

  // ── Licence / interim gate ───────────────────────────────────────────────
  //
  // In the interim build there is no server to reach, so NOTHING on this launch
  // path may touch the network: no licence check, no `drive/status`, no
  // `auth/me`. Skipping the whole entitlement block is what keeps the app
  // silent about a backend it was never built to talk to, and what guarantees a
  // missing server can never surface as an error over the screen.
  //
  // What replaces it is a local date-code gate with no network of any kind. It
  // touches nothing but its own storage record — never the shop's data.
  const interimLocked = isInterim() ? !refreshInterimGate().active : false;

  if (!isInterim()) {
    watchLicence();
    // Check licence entitlement early (non-blocking for UI, but logged)
    // The result is used by checkout.js for enforcement.
    //
    // The same result is also what decides whether a Google Drive backup is
    // allowed to run, so it is threaded through rather than read twice: two calls
    // could disagree about entitlement if one of them landed after a clock change.
    checkEntitlementOnStartup()
      .then((entitlement) => {
        if (entitlement && entitlement.state && !['active', 'active_needs_verification', 'offline_grace'].includes(entitlement.state)) {
          try {
            const path = getPath();
            if (!path || !path.startsWith('activate')) {
              navigate('activate');
            }
          } catch {}
        }
        return runScheduledBackup(entitlement);
      })
      .catch((err) => {
        console.error('[boot] Entitlement check failed:', err);
        try {
          navigate('activate');
        } catch {}
      });
  }

  // Pick the first screen before the router starts, so the gate is the first
  // thing painted rather than a flash of the dashboard before a redirect. The
  // router's own guard is the second layer, for a deep link typed by hand.
  if (interimLocked) {
    try {
      location.replace('#/interim');
    } catch {
      /* a failed hash write must not stop the boot */
    }
  }

  // The cart lives in document.body, outside #view, so a sale in progress
  // survives every navigation. Mounted before the first screen so it is never
  // missing for the opening render.
  const cartBar = mountCartBar();

  // Subscribed BEFORE the router starts, on purpose. The first render is a real
  // screen, and the cart has to hear about it: subscribed afterwards it learns
  // of no route at all, so it believes it is on no screen, the topbar button
  // offers "بيع جديد" while the owner is standing in the sale screen, and the
  // first tap navigates instead of opening the basket.
  onRoute((current) => {
    // `current` is the router's route object ({ path, route, params, order }),
    // not a path string — syncRoute compares against 'pos', so pass the path.
    const path = current?.path || '';
    // Decide whether the cart is on offer at all, and fold its panel away if not.
    cartBar.syncRoute(path);
    getSettings().then((s) => {
      if (s.storeName !== currentSettings?.storeName) {
        currentSettings = s;
        paintStoreName();
      }
      refreshLowStockBadge();
    });
  });

  // render the first screen before revealing the shell so there's no flash
  renderNav(interimLocked ? 'interim' : 'dashboard');
  await startRouter();

  shell.hidden = false;
  // let the first screen paint, then hold the splash for the rest of its time
  await wait(40);
  const refreshed = document.documentElement.classList.contains('is-refresh');
  const remaining = (refreshed ? REFRESH_MIN_MS : SPLASH_MIN_MS) - (performance.now() - openedAt);
  if (remaining > 0) await wait(remaining);
  splash.classList.add('is-done');
  setTimeout(() => splash.remove(), refreshed ? 280 : 720);
  mountPullRefresh();

  wireConnectivity();
  wireInstallPrompt();
  setTimeout(() => import('./install-prompt.js').then((m) => m.maybeShowInstallPrompt()).catch(() => {}), 2500);
  wireGlobalHandlers();
  wireNativeBack();
  refreshLowStockBadge();
  if (!isInterim()) {
    announceCloudStops();
    watchCloudSaving();
    keepScreenCurrent();
    offerCloudSaving();
  }

  console.info('[saher] ready');
}

/* ------------------------------------------------------------------ *
 * Go
 * ------------------------------------------------------------------ */

registerServiceWorker();
boot().catch((err) => {
  console.error('[boot] fatal', err);
  const splash = document.getElementById('boot');
  if (splash) {
    splash.innerHTML =
      `<div class="boot__error"><b>تعذّر تشغيل التطبيق</b><p>${escapeHTML(err.message || String(err))}</p></div>`;
  }
});
