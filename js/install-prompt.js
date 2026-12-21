/**
 * The "get the app" prompt, shown once a few seconds after launch:
 *
 *   - Android browser: download the APK (the /download page), or install the
 *     web app straight from the browser when Chrome offers it.
 *   - iPhone / iPad (Safari): the three taps to add it to the home screen.
 *   - Everyone who can: turn on notifications.
 *
 * Nothing is shown inside the installed app (standalone / the Android app)
 * except the notifications step, and only while permission was never asked.
 * "لاحقاً" hides it for a week.
 *
 * Notifications are local: the app tells the owner once a day when items are
 * running out. There is no push server.
 */
import { el, fromHTML } from './utils.js';
import { icon } from './icons.js';
import { openSheet, toast } from './components.js';
import { isNative } from './native.js';
import { isInterim } from './build-config.js';
import { getEntitlement } from './entitlement.js';
import { listProducts, getSettings } from './db.js';
import { lowStockProducts } from './analytics.js';

const SNOOZE_KEY = 'storehub.installPrompt.until';
const NOTIFY_DAY_KEY = 'storehub.notify.lowStockDay';
const WEEK = 7 * 24 * 60 * 60 * 1000;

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
async function apkReady() {
  try {
    const res = await fetch('/download/storehub.apk', { method: 'HEAD' });
    return res.ok && !/text\/html/i.test(res.headers.get('content-type') || '');
  } catch {
    return false;
  }
}

export async function maybeShowInstallPrompt() {
  maybeDailyLowStockNotice();
  if (document.querySelector('.sheet, .modal')) return; // never over something the owner opened
  if (/^#\/?(activat|interim)/.test(location.hash)) return; // first things first
  try {
    if (!isInterim() && !(await getEntitlement()).canSell) return;
  } catch {
    return;
  }
  const until = Number(ls.get(SNOOZE_KEY)) || 0;
  if (Date.now() < until) return;

  const kind = platformKind();
  const installed = isStandalone();
  const askNotify = canNotify() && Notification.permission === 'default';

  if (installed && !askNotify) return;
  if (!installed && kind === 'desktop' && !window.__saherInstallPrompt && !askNotify) return;

  const body = el('div.getapp');
  let sheet = null;
  const done = () => sheet && sheet.close();

  if (!installed && kind === 'android' && (await apkReady())) {
    body.appendChild(
      el(
        'div.getapp__block',
        {},
        el('div.getapp__ico', {}, fromHTML(icon('smartphone', 24))),
        el(
          'div.getapp__txt',
          {},
          el('b', { text: 'نزّل تطبيق الأندرويد' }),
          el('span', { text: 'بيفتح أسرع وبيشتغل بدون إنترنت' })
        ),
        el('a.btn.btn--primary.btn--sm', { href: '/download/', onClick: done }, fromHTML(icon('download', 16)), el('span', { text: 'تنزيل APK' }))
      )
    );
  }

  if (!installed && window.__saherInstallPrompt) {
    body.appendChild(
      el(
        'div.getapp__block',
        {},
        el('div.getapp__ico', {}, fromHTML(icon('install', 24))),
        el('div.getapp__txt', {}, el('b', { text: 'ثبّته من المتصفح' }), el('span', { text: 'أيقونة على الشاشة الرئيسية، بدون شريط العنوان' })),
        el('button.btn.btn--soft.btn--sm', {
          type: 'button',
          text: 'تثبيت',
          onClick: async () => {
            const e = window.__saherInstallPrompt;
            if (!e) return;
            e.prompt();
            await e.userChoice.catch(() => null);
            window.__saherInstallPrompt = null;
            done();
          },
        })
      )
    );
  }

  if (!installed && kind === 'ios') {
    body.appendChild(el('p.getapp__lead', { text: 'ثبّته على الآيفون بثلاث خطوات:' }));
    body.appendChild(
      el(
        'ol.getapp__steps',
        {},
        el('li', {}, el('span.getapp__n', { text: '1' }), el('span', { text: 'اضغط زر المشاركة تحت بالشاشة' }), fromHTML(icon('shareUp', 20))),
        el('li', {}, el('span.getapp__n', { text: '2' }), el('span', { text: 'اختار "إضافة إلى الشاشة الرئيسية"' }), fromHTML(icon('squarePlus', 20))),
        el('li', {}, el('span.getapp__n', { text: '3' }), el('span', { text: 'اضغط "إضافة" فوق' }), fromHTML(icon('check', 20)))
      )
    );
    if (!canNotify()) {
      body.appendChild(el('p.getapp__note', { text: 'بعدها افتحه من أيقونته، وفعّل الإشعارات من الإعدادات.' }));
    }
  }

  if (askNotify) {
    body.appendChild(
      el(
        'div.getapp__block',
        {},
        el('div.getapp__ico', {}, fromHTML(icon('bell', 24))),
        el('div.getapp__txt', {}, el('b', { text: 'فعّل الإشعارات' }), el('span', { text: 'بنبهك لما صنف يقرب يخلص' })),
        el('button.btn.btn--soft.btn--sm', {
          type: 'button',
          text: 'تفعيل',
          onClick: async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            const ok = await enableNotifications();
            btn.textContent = ok ? 'مفعّلة' : 'مرفوضة';
            if (!body.querySelector('a.btn, button.btn:not(:disabled)')) setTimeout(done, 700);
          },
        })
      )
    );
  }

  if (!body.childElementCount) return;

  sheet = openSheet({
    title: installed ? 'الإشعارات' : 'خلّي ستور هاب على جوالك',
    body,
    foot: el('button.btn.btn--ghost', {
      type: 'button',
      text: 'لاحقاً',
      onClick: () => {
        ls.set(SNOOZE_KEY, String(Date.now() + WEEK));
        done();
      },
    }),
    onClose: () => {
      // closing by any route counts as "later", so it does not come back on
      // every launch
      if (!(Number(ls.get(SNOOZE_KEY)) > Date.now())) ls.set(SNOOZE_KEY, String(Date.now() + WEEK));
    },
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
