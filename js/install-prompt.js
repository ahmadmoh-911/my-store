/**
 * The "get the app" prompt, shown on the home screen after launch:
 *
 *   - Android browser: download the APK (the /download page) when there is one,
 *     or install the web app straight from the browser when Chrome offers it.
 *     Chrome may offer only after half a minute of use, so the prompt waits for
 *     it, and then falls back to the steps in the browser's own menu.
 *   - iPhone / iPad (Safari): the three taps to add it to the home screen.
 *   - Everyone who can: turn on notifications.
 *
 * Nothing is shown inside the installed app (standalone / the Android app)
 * except the notifications step, and only while permission was never asked.
 * "لاحقاً" hides it for a week. Settings opens it at any time.
 *
 * Notifications are local: the app tells the owner once a day when items are
 * running out. There is no push server.
 */
import { el, fromHTML } from './utils.js';
import { icon } from './icons.js';
import { openSheet, hasOpenOverlay, toast } from './components.js';
import { getPath, onRoute } from './router.js';
import { isNative } from './native.js';
import { isInterim } from './build-config.js';
import { getEntitlement } from './entitlement.js';
import { listProducts, getSettings } from './db.js';
import { lowStockProducts } from './analytics.js';

// .v2: the old key was also set by a sheet that had no way to install in it
const SNOOZE_KEY = 'storehub.installPrompt.until.v2';
const INSTALLED_KEY = 'storehub.app.installed'; // also in js/install-capture.js
const NOTIFY_DAY_KEY = 'storehub.notify.lowStockDay';
const WEEK = 7 * 24 * 60 * 60 * 1000;
/** Chrome wants 30 seconds of use before it offers; a little longer than that. */
const OFFER_WAIT_MS = 40 * 1000;
const RETRY_MS = 4000;

const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

export function platformKind(nav = navigator) {
  const ua = nav.userAgent || '';
  const iPadOS = /Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1;
  if (/iPhone|iPad|iPod/.test(ua) || iPadOS) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'desktop';
}

export function isStandalone() {
  try {
    if (window.matchMedia && matchMedia('(display-mode: standalone)').matches) return true;
  } catch { /* old browsers */ }
  return navigator.standalone === true || isNative();
}

const canNotify = () => typeof window !== 'undefined' && 'Notification' in window;

/** The Android file is offered only when there is one to download. */
let apkCheck = null;
const apkReady = () => (apkCheck ??= fetch('/download/storehub.apk', { method: 'HEAD' })
  .then((res) => res.ok && !/text\/html/i.test(res.headers.get('content-type') || ''))
  .catch(() => false));

/**
 * Shows the prompt once per launch, at the first moment that suits: something to
 * offer, the home screen, and nothing else open. A question that is on screen
 * (saving to the account, say) delays it and does not cancel it.
 */
export function startInstallPrompt() {
  maybeDailyLowStockNotice();
  if (isStandalone()) ls.set(INSTALLED_KEY, '1');
  if (Date.now() < (Number(ls.get(SNOOZE_KEY)) || 0)) return;

  const startedAt = Date.now();
  let finished = false;
  let looking = false;
  const look = async () => {
    if (finished || looking) return;
    looking = true;
    try {
      finished = await tryToShow(Date.now() - startedAt >= OFFER_WAIT_MS);
    } catch {
      /* the next look tries again */
    }
    looking = false;
    if (finished) clearInterval(timer);
  };
  const timer = setInterval(look, RETRY_MS);
  window.addEventListener('saher:installable', look);
  onRoute(look);
  look();
}

const canShowNow = () =>
  getPath() === 'dashboard' && !hasOpenOverlay() && !document.querySelector('.cb-panel.is-open') && document.visibilityState === 'visible';

/** @returns {Promise<boolean>} true when there is nothing left to wait for */
async function tryToShow(waitedEnough) {
  if (Date.now() < (Number(ls.get(SNOOZE_KEY)) || 0)) return true; // closed from Settings meanwhile
  if (!canShowNow()) return false;
  if (!isInterim() && !(await getEntitlement()).canSell) return false; // first things first

  const installed = isStandalone() || ls.get(INSTALLED_KEY) === '1';
  const apk = !installed && platformKind() === 'android' && (await apkReady());
  const waiting = !installed && platformKind() === 'android' && !apk && !window.__saherInstallPrompt;
  if (waiting && !waitedEnough) return false;

  const body = buildBody({ installed, apk });
  if (!body) return installed || waitedEnough; // a desktop offer can still come
  if (!canShowNow()) return false; // the owner moved on while we were checking
  show(body, installed);
  return true;
}

/** From Settings: the same sheet, whenever the owner asks for it. */
export async function openInstallSheet() {
  const apk = platformKind() === 'android' && (await apkReady());
  show(buildBody({ installed: false, apk, asked: true }), false);
}

let sheet = null;
const done = () => sheet && sheet.close();

const block = (iconName, title, text, action) =>
  el(
    'div.getapp__block',
    {},
    el('div.getapp__ico', {}, fromHTML(icon(iconName, 24))),
    el('div.getapp__txt', {}, el('b', { text: title }), el('span', { text })),
    action
  );

const steps = (list) =>
  el('ol.getapp__steps', {}, ...list.map(([text, iconName], i) =>
    el('li', {}, el('span.getapp__n', { text: String(i + 1) }), el('span', { text }), fromHTML(icon(iconName, 20)))));

/** @returns {HTMLElement|null} null when there is nothing to offer */
function buildBody({ installed, apk, asked = false }) {
  const kind = platformKind();
  const offer = window.__saherInstallPrompt;
  const askNotify = !asked && canNotify() && Notification.permission === 'default';
  const body = el('div.getapp');

  if (!installed && apk) {
    body.appendChild(block('smartphone', 'نزّل تطبيق الأندرويد', 'بيفتح أسرع وبيشتغل بدون إنترنت',
      el('a.btn.btn--primary.btn--sm', { href: '/download/', onClick: done }, fromHTML(icon('download', 16)), el('span', { text: 'تنزيل APK' }))));
  }

  if (!installed && offer) {
    body.appendChild(block('install', 'نزّل البرنامج على جهازك', 'أيقونة على الشاشة الرئيسية، وبيشتغل بدون إنترنت',
      el(`button.btn.btn--${apk ? 'soft' : 'primary'}.btn--sm`, {
        type: 'button',
        text: 'تنزيل',
        onClick: async () => {
          window.__saherInstallPrompt = null; // an offer can be used once
          offer.prompt();
          await offer.userChoice.catch(() => null);
          done();
        },
      })));
  }

  if (!installed && !offer && !apk && kind === 'android') {
    body.appendChild(el('p.getapp__lead', { text: 'نزّل البرنامج من كروم بثلاث خطوات:' }));
    body.appendChild(steps([
      ['اضغط النقط الثلاث ⋮ فوق بكروم', 'more'],
      ['اختار "إضافة إلى الشاشة الرئيسية" أو "تثبيت التطبيق"', 'squarePlus'],
      ['اضغط "تثبيت"', 'check'],
    ]));
    body.appendChild(el('p.getapp__note', { text: 'ما لقيتها؟ يمكن البرنامج منزّل عندك، دوّر على أيقونته. وإذا فاتح الرابط من واتساب أو فيسبوك، افتحه من كروم.' }));
  }

  if (!installed && kind === 'ios') {
    body.appendChild(el('p.getapp__lead', { text: 'ثبّته على الآيفون بثلاث خطوات:' }));
    body.appendChild(steps([
      ['اضغط زر المشاركة تحت بالشاشة', 'shareUp'],
      ['اختار "إضافة إلى الشاشة الرئيسية"', 'squarePlus'],
      ['اضغط "إضافة" فوق', 'check'],
    ]));
    if (!canNotify()) {
      body.appendChild(el('p.getapp__note', { text: 'بعدها افتحه من أيقونته، وفعّل الإشعارات من الإعدادات.' }));
    }
  }

  if (asked && !body.childElementCount) {
    body.appendChild(el('p.getapp__lead', { text: 'افتح الرابط من كروم على الجوال أو الكمبيوتر، ومن قائمة المتصفح ⋮ اختار "تثبيت".' }));
  }

  if (askNotify) {
    body.appendChild(block('bell', 'فعّل الإشعارات', 'بنبهك لما صنف يقرب يخلص',
      el('button.btn.btn--soft.btn--sm', {
        type: 'button',
        text: 'تفعيل',
        onClick: async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          const ok = await enableNotifications();
          btn.textContent = ok ? 'مفعّلة' : 'مرفوضة';
          if (!body.querySelector('a.btn, button.btn:not(:disabled), .getapp__steps')) setTimeout(done, 700);
        },
      })));
  }

  return body.childElementCount ? body : null;
}

function show(body, installed) {
  sheet = openSheet({
    title: installed ? 'الإشعارات' : 'خلّي ستور هاب على جهازك',
    body,
    foot: el('button.btn.btn--ghost', { type: 'button', text: 'لاحقاً', onClick: done }),
    // closing by any route counts as "later", so it does not come back on
    // every launch
    onClose: () => ls.set(SNOOZE_KEY, String(Date.now() + WEEK)),
  });
}

/** Asks for permission and confirms with a first notification. */
export async function enableNotifications() {
  if (!canNotify()) return false;
  let perm = Notification.permission;
  if (perm === 'default') {
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = 'denied';
    }
  }
  if (perm !== 'granted') {
    toast('الإشعارات مرفوضة. بتقدر تفعلها من إعدادات المتصفح', 'warn', 3000);
    return false;
  }
  await notify('الإشعارات شغالة', 'رح نبهك لما صنف يقرب يخلص.');
  return true;
}

/** Shows a notification through the service worker (works on Android too). */
export async function notify(title, body) {
  if (!canNotify() || Notification.permission !== 'granted') return false;
  const opts = { body, icon: 'icons/icon-192.png', badge: 'icons/icon-96.png', lang: 'ar', dir: 'rtl', tag: 'storehub' };
  try {
    const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
    if (reg && reg.showNotification) {
      await reg.showNotification(title, opts);
      return true;
    }
    new Notification(title, opts); // eslint-disable-line no-new
    return true;
  } catch {
    return false;
  }
}

/** Once a day: "N items are running out", if any are. */
async function maybeDailyLowStockNotice() {
  try {
    if (!canNotify() || Notification.permission !== 'granted') return;
    const today = new Date().toISOString().slice(0, 10);
    if (ls.get(NOTIFY_DAY_KEY) === today) return;
    const [products, settings] = await Promise.all([listProducts(), getSettings()]);
    const low = lowStockProducts(products, Number(settings.lowStockThreshold) || 5);
    ls.set(NOTIFY_DAY_KEY, today);
    if (!low.length) return;
    const first = low[0].product.name;
    await notify(
      low.length === 1 ? `${first} قرب يخلص` : `${low.length} أصناف قربت تخلص`,
      low.length === 1 ? `باقي منه ${low[0].stock}. جدّد الكمية من المخزن.` : `أولها ${first}. افتح المخزن وجدّد الكمية.`
    );
  } catch {
    /* a notification is never worth an error */
  }
}
