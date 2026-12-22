/**
 * Saving the shop to the owner's account: the words and the buttons.
 *
 * One question when the app opens, one group in Settings, what the owner has to
 * look at on the home screen, and one notice when saving switches itself off.
 * The work itself is in js/cloud-sync.js.
 */
import { el, fromHTML, clear, ltr } from './utils.js';
import { icon } from './icons.js';
import { confirmDialog, openModal, hasOpenOverlay, toast, celebrate } from './components.js';
import { listProducts, listSales } from './db.js';
import { getPath, navigate, onRoute, refresh as refreshScreen } from './router.js';
import {
  cloudStatus, cloudCopy, startSaving, stopSaving, deleteCopy, openSharedShop, saveNow, onCloudChange, onCloudNews,
  dismissNote, removeDevice,
} from './cloud-sync.js';

/** Why saving is waiting, in words that say what to do. */
const WAITING = {
  OFFLINE: 'ما في إنترنت. البيع شغال عادي، وبينحفظ لحاله لما يرجع.',
  INVALID_SESSION: 'سجّل دخول بحساب جوجل من جديد عشان يكمّل الحفظ.',
  ACCOUNT_CHANGED: 'إنت داخل بحساب جوجل ثاني. ارجع لحساب المحل عشان يكمّل الحفظ.',
  NOT_LICENSED: 'الترخيص مش شغال، فالحفظ واقف. بيانات محلك على الجهاز زي ما هي.',
  CLOUD_OFF: 'الحفظ على الحساب متوقف مؤقتاً. رح يكمّل لحاله.',
  SHOP_FULL: 'وصل محلك للحد الأقصى من المساحة. تواصل مع الدعم.',
  UPDATE_APP: 'حدّث البرنامج عشان يكمّل الحفظ: سكّره وافتحه من جديد.',
  MISMATCH: 'النسخة ما طلعت مطابقة لجهازك، فما اعتمدناها. رح نجرّب مرة ثانية.',
};
const WAITING_OTHER = 'ما زبط الحفظ هلأ. رح نجرّب مرة ثانية لحالنا.';

const STOPPED = {
  COPY_EXISTS: 'على حسابك محل محفوظ من جهاز ثاني. اختار أي واحد بدك تكمّل عليه.',
  DEVICE_REMOVED: 'هاد الجهاز انشال من المحل، فوقف الحفظ. اللي بتبيعه هون بيضل هون بس.',
  TOO_MANY_DEVICES: 'وصل المحل لأكبر عدد أجهزة. شيل جهاز قديم من إعدادات جهاز ثاني.',
  WIPED: 'انمسحت بيانات المحل من هاد الجهاز. النسخة اللي على حسابك لسا موجودة.',
  REMOVED: 'انحذفت النسخة من حسابك، فوقف الحفظ. بيانات الجهاز زي ما هي.',
};

const failureText = (err) => WAITING[err?.code] || 'ما زبطت العملية. جرّب مرة ثانية.';

const whenText = (at) => new Date(at).toLocaleString('ar', { dateStyle: 'medium', timeStyle: 'short' });
const copyText = (copy) => `${copy.counts.products} منتج و${copy.counts.sales} فاتورة، آخر حفظ ${whenText(copy.savedAt)}`;

async function deviceIsEmpty() {
  const [products, sales] = await Promise.all([listProducts(), listSales()]);
  return products.length === 0 && sales.length === 0;
}

/** Opens the account's shop on this device and restarts on it. */
async function openShop(copy) {
  await openSharedShop({ account: copy.account });
  const [products, sales] = await Promise.all([listProducts(), listSales()]);
  await celebrate({ title: 'محلك صار على هاد الجهاز', sub: `${products.length} منتج · ${sales.length} فاتورة`, ms: 1300 });
  navigate('dashboard');
  setTimeout(() => location.reload(), 400);
}

async function saveThisShop(copy, replace) {
  await startSaving({ account: copy.account, replace });
  const now = await cloudStatus();
  if (now.on && !now.uploading) toast('انحفظ محلك على حسابك', 'ok');
  else toast(WAITING[now.error] || STOPPED[now.stopped] || WAITING_OTHER, 'warn', 5000);
}

const PICTURES = 'الصور بتضل على الجهاز اللي انضافت منه.';

/** First time: what will happen, and the owner's yes. */
const askToSave = () => confirmDialog({
  title: 'نحفظ محلك على حسابك؟',
  message:
    'بضاعتك وفواتيرك ومورّدينك بينحفظوا على سيرفرنا تحت حسابك بجوجل. إذا ضاع الجهاز بترجّعهم، وفيك تشتغل من أكثر من جهاز.\n' +
    `البيع بيضل شغال بدون نت، وبينحفظ لحاله لما يرجع.\n${PICTURES}`,
  confirmLabel: 'موافق',
  cancelLabel: 'مش هلأ',
});

/** An empty device: bring the shop here. */
const askToOpen = (copy) => confirmDialog({
  title: 'لقينا محلك على حسابك',
  message: `فيه ${copyText(copy)}.\nبتفتحه هون وبتشتغل من الجهازين مع بعض. ${PICTURES}`,
  confirmLabel: 'افتح المحل',
  cancelLabel: 'مش هلأ',
});

/**
 * The account has a shop and so does this device. Only the owner knows which one
 * is the real one, so both are shown with what is in them.
 *
 * @returns {Promise<'account'|'device'|null>}
 */
async function askWhichShop(copy) {
  const [products, sales] = await Promise.all([listProducts(), listSales()]);
  const first = await new Promise((resolve) => {
    const pick = (value) => { resolve(value); modal.close(); };
    const choice = (value, title, text) => el('button.shop-choice', { type: 'button', onClick: () => pick(value) }, el('b', { text: title }), el('span', { text }));
    const modal = openModal({
      title: 'أي محل بدك تكمّل عليه؟',
      body: el('div', {},
        el('p', { style: 'margin:0 0 12px;line-height:1.65', text: 'على حسابك محل محفوظ، وعلى هاد الجهاز محل. اختار الصح، وكل أجهزتك بتشتغل عليه.' }),
        choice('account', 'المحل اللي على حسابي', copyText(copy)),
        choice('device', 'المحل اللي على هاد الجهاز', `${products.length} منتج و${sales.length} فاتورة`)),
      foot: [el('button.btn', { type: 'button', text: 'مش هلأ', onClick: () => pick(null) })],
      onClose: () => resolve(null),
    });
  });
  if (!first) return null;
  const sure = await confirmDialog(first === 'account'
    ? {
      title: 'نفتح محل الحساب هون؟',
      message: `بينشال من هاد الجهاز ${products.length} منتج و${sales.length} فاتورة، وبيجي مكانهم المحل اللي على حسابك.`,
      confirmLabel: 'افتح محل الحساب',
      danger: true,
    }
    : {
      title: 'نحط محل هاد الجهاز على الحساب؟',
      message: `بينشال المحل اللي على حسابك (${copyText(copy)})، من كل الأجهزة، وبيجي مكانه محل هاد الجهاز.`,
      confirmLabel: 'احفظ محل هاد الجهاز',
      danger: true,
    });
  return sure ? first : null;
}

/** Everything from "is there a copy?" to a shop that is saved. */
async function connectShop(copy) {
  const empty = await deviceIsEmpty();
  if (!copy.exists) {
    if (await askToSave()) await saveThisShop(copy, false);
    return;
  }
  const choice = empty ? (await askToOpen(copy)) && 'account' : await askWhichShop(copy);
  if (choice === 'account') await openShop(copy);
  if (choice === 'device') await saveThisShop(copy, true);
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

/** @returns {HTMLElement} the body of the Settings group; it keeps itself current */
export function cloudSettingsBody() {
  const lines = el('div.drive-status');
  const devices = el('div.shop-devices');
  const actions = el('div.export-row');
  const root = el('div.settings-body', {}, lines, devices, actions);

  let copy = null;
  let copyError = null;
  let working = false;

  const say = (text) => lines.appendChild(el('p.tiny.muted', { style: 'margin:0 0 6px', text }));
  const title = (text) => lines.appendChild(el('b', { style: 'display:block;margin-bottom:6px', text }));
  const button = (kind, iconName, label, fn) =>
    actions.appendChild(
      el(`button.btn.btn--${kind}`, { type: 'button', onClick: (e) => work(e.currentTarget, fn) },
        iconName ? fromHTML(icon(iconName)) : null, el('span', { text: label })),
    );

  async function work(btn, fn) {
    working = true;
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    btn.replaceChildren(el('i.spinner'), el('span', { text: 'لحظة…' }));
    try {
      await fn();
    } catch (err) {
      console.error('[cloud]', err);
      toast(failureText(err), 'err', 5000);
    } finally {
      working = false;
      await refresh();
    }
  }

  async function signIn() {
    const { startGoogleAuth } = await import('./auth-client.js');
    window.location.href = (await startGoogleAuth()).authUrl;
  }

  function deviceRow({ device, letter, name, seenAt }, self) {
    const mine = device === self;
    return el('div.shop-device', {},
      el('div', {},
        el('b', { text: `${name} ${letter}${mine ? ' (هاد الجهاز)' : ''}` }),
        el('span', { text: mine ? 'شغال هلأ' : `آخر اتصال: ${whenText(seenAt)}` })),
      mine ? null : el('button.btn.btn--ghost', { type: 'button', text: 'شيله', onClick: (e) => work(e.currentTarget, () => dropDevice(device, name)) }));
  }

  async function dropDevice(device, name) {
    const yes = await confirmDialog({
      title: `نشيل «${name}» من المحل؟`,
      message: 'ما بيعود يوصله إشي من المحل ولا بيبعث إشي. إذا باع بدون نت وما انبعث لسا، ما رح يوصل.',
      confirmLabel: 'شيل الجهاز',
      danger: true,
    });
    if (yes) await removeDevice(device);
  }

  async function removeCopy(account) {
    const yes = await confirmDialog({
      title: 'حذف النسخة من حسابك؟',
      message: 'بتنحذف نسخة المحل من سيرفرنا وبيوقف الحفظ على كل الأجهزة. بيانات المحل على هاد الجهاز ما بتتأثر.',
      confirmLabel: 'احذف النسخة',
      danger: true,
    });
    if (!yes) return;
    await deleteCopy(account);
    toast('انحذفت النسخة من حسابك', 'ok');
  }

  async function paint() {
    const now = await cloudStatus();
    if (working) return;
    clear(lines);
    clear(devices);
    clear(actions);

    if (now.on) {
      const waiting = now.error && now.error !== 'RETRY';
      if (now.uploading) title(waiting ? 'المحل لسا ما انحفظ' : 'عم نحفظ محلك…');
      else title(now.pending ? 'في إشي لسا ما انحفظ' : 'كل إشي محفوظ على حسابك');
      if (waiting) say(WAITING[now.error] || WAITING_OTHER);
      if (now.savedAt) say(`آخر حفظ: ${whenText(now.savedAt)}`);
      if (now.devices.length > 1) for (const d of now.devices) devices.appendChild(deviceRow(d, now.self));
      if (now.error === 'INVALID_SESSION') button('primary', 'user', 'تسجيل الدخول بجوجل', signIn);
      else if (now.pending || waiting) button('primary', 'upload', 'احفظ هلأ', saveNow);
      button('ghost', null, 'وقّف الحفظ', stopSaving);
      button('ghost', null, 'احذف النسخة', () => removeCopy(now.account));
      return;
    }

    if (STOPPED[now.stopped]) say(STOPPED[now.stopped]);
    if (copyError === 'INVALID_SESSION') {
      say('سجّل دخول بحساب جوجل أولاً، وبعدها فيك تحفظ محلك عليه.');
      button('primary', 'user', 'تسجيل الدخول بجوجل', signIn);
      return;
    }
    if (copyError) {
      say(navigator.onLine ? 'ما قدرنا نوصل للسيرفر. جرّب بعد شوي.' : 'لازم إنترنت عشان تشغّل الحفظ.');
      return;
    }
    if (!copy) {
      say('لحظة…');
      return;
    }
    if (copy.exists) {
      title('في نسخة من محلك على حسابك');
      say(copyText(copy));
      if (copy.enabled && copy.licensed) button('primary', 'download', 'شغّل المحل على هاد الجهاز', () => connectShop(copy));
      else say(copy.enabled ? 'فعّل الترخيص أولاً، وبعدها بتفتح محلك هون.' : WAITING.CLOUD_OFF);
      button('ghost', null, 'احذف النسخة', () => removeCopy(copy.account));
      return;
    }
    if (!copy.enabled || !copy.licensed) {
      say(copy.enabled ? 'فعّل الترخيص أولاً، وبعدها فيك تحفظ محلك على حسابك.' : WAITING.CLOUD_OFF);
      return;
    }
    say('إذا ضاع الجهاز أو خرب، بترجّع محلك من حسابك على أي جهاز. والبيع بيضل شغال بدون إنترنت.');
    button('primary', 'upload', 'احفظ محلي على حسابي', () => connectShop(copy));
  }

  async function refresh() {
    const { on } = await cloudStatus();
    if (!on) {
      try {
        copy = await cloudCopy();
        copyError = null;
      } catch (err) {
        copy = null;
        copyError = err.code || 'SERVER_ERROR';
      }
    }
    await paint();
  }

  // Saving that has just switched itself off leaves `copy` out of date: ask again.
  let wasOn = false;
  async function repaint() {
    const { on } = await cloudStatus();
    const turnedOff = wasOn && !on;
    wasOn = on;
    await (turnedOff ? refresh() : paint());
  }

  const stop = onCloudChange(() => {
    if (!root.isConnected) stop();
    else repaint();
  });
  repaint().then(refresh).catch((err) => console.error('[cloud] settings', err));
  return root;
}

/* ------------------------------------------------------------------ *
 * Outside Settings
 * ------------------------------------------------------------------ */

/** The owner said no to these; the app does not ask again by itself. */
const SETTLED = new Set(['OWNER', 'REMOVED', 'DEVICE_REMOVED', 'TOO_MANY_DEVICES']);

/**
 * Saving is on for every shop. The first time, the owner is told what is saved
 * and where, and says yes. "Not now" asks again the next time the app opens.
 */
export function offerCloudSaving() {
  let asked = false;
  const look = async () => {
    if (asked || !navigator.onLine || hasOpenOverlay() || getPath() !== 'dashboard') return;
    asked = true;
    try {
      const { on, stopped } = await cloudStatus();
      if (on || SETTLED.has(stopped)) return;
      const { isAuthenticatedLocally } = await import('./auth-client.js');
      const copy = (await isAuthenticatedLocally()) ? await cloudCopy() : null;
      if (!copy?.enabled || !copy.licensed) {
        asked = false;
        return;
      }
      await connectShop(copy);
    } catch (err) {
      console.warn('[cloud] could not switch saving on', err);
      if (err?.code !== 'OFFLINE' && err?.code !== 'INVALID_SESSION') toast(failureText(err), 'err', 5000);
    }
  };
  onRoute(look);
  look();
}

/** Screens that only show things: safe to draw again under the owner's eyes. */
const SHOWS_ONLY = /^(dashboard|products|reports|suppliers|supplier\/[\w-]+)$/;

/** When another device sold something, what is on screen follows. */
export function keepScreenCurrent() {
  onCloudNews(async () => {
    // The sale screen and the stock list keep their own copies; this clears both.
    (await import('./screens/products.js')).invalidate();
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (typing || hasOpenOverlay() || !SHOWS_ONLY.test(getPath())) return;
    const at = window.scrollY;
    refreshScreen();
    window.scrollTo({ top: at, behavior: 'instant' });
  });
}

const receiptsText = (list) => (list?.length ? ` فاتورة ${list.map((no) => ltr(no)).join('، ')}.` : '');
const NOTES = {
  short: (n) => ({
    title: `ناقص ${n.qty} من «${[n.name, n.size, n.color].filter(Boolean).join(' ')}»`,
    text: `انباع أكثر من الموجود، لأنه جهازين باعوا والنت مقطوع.${receiptsText(n.receipts)}`,
    help: 'إذا رجّعت الفاتورة بيروح هالتنبيه لحاله.',
  }),
  edit: (n) => ({
    title: `تعديل ما انحسب على فاتورة ${ltr(n.receiptNo)}`,
    text: `الفاتورة تغيّرت من جهازين. ضل المبلغ ${n.total}، وتعديل «${n.from}» كان ${n.asked}.`,
    help: 'إذا التعديل لازم، اعمله مرة ثانية على الفاتورة.',
  }),
  refund: (n) => ({
    title: `مرتجع ما انحسب على فاتورة ${ltr(n.receiptNo)}`,
    text: `الفاتورة رجعت أو تعدّلت من جهاز ثاني قبل، فمرتجع «${n.from}» بقيمة ${n.total} ما انحسب.`,
    help: 'تأكد إنه الزبون ما أخذ المبلغ مرتين.',
  }),
};

/** On the home screen: what happened between two devices and needs a person. */
export function paintShopNotes(host) {
  const paint = async () => {
    const { notes } = await cloudStatus();
    clear(host);
    for (const note of notes) {
      if (!NOTES[note.kind]) continue;
      const { title, text, help } = NOTES[note.kind](note);
      const done = el('button.stock-line__act', {
        type: 'button',
        text: 'حلّيتها',
        onClick: async () => {
          done.disabled = true;
          await dismissNote(note.id).catch((err) => {
            done.disabled = false;
            toast(failureText(err), 'err');
          });
        },
      });
      host.appendChild(el('div.card.stock-line.stock-line--low.shop-note', { role: 'alert' },
        el('span.stock-line__ico', {}, fromHTML(icon('alert', 20))),
        el('div.stock-line__txt', {}, el('b', { text: title }), el('span', { text }), el('span', { text: help })),
        done));
    }
  };
  const stop = onCloudChange(() => {
    if (!host.isConnected) stop();
    else paint();
  });
  paint().catch((err) => console.error('[cloud] notes', err));
}

/** For a question that replaces the shop's data: it is replaced everywhere. */
export async function everyDeviceLine() {
  const { on, devices } = await cloudStatus();
  return on && devices.length > 1 ? '\nوبيتغيّر على كل أجهزة المحل، مش بس هون.' : '';
}

/** Says it once when saving switches itself off, wherever the owner is. */
export function announceCloudStops() {
  let wasOn = false;
  onCloudChange(async () => {
    const { on, stopped } = await cloudStatus();
    if (wasOn && !on && STOPPED[stopped]) toast(STOPPED[stopped], 'warn', 9000);
    wasOn = on;
  });
}
