/**
 * Saving the shop to the owner's account: the words and the buttons.
 *
 * One group in Settings, one offer on an empty device, and one notice when
 * saving switches itself off. The work itself is in js/cloud-sync.js.
 */
import { el, fromHTML, clear } from './utils.js';
import { icon } from './icons.js';
import { confirmDialog, toast, celebrate } from './components.js';
import { listProducts, listSales } from './db.js';
import { getPath, navigate, onRoute } from './router.js';
import {
  cloudStatus, cloudCopy, startSaving, stopSaving, deleteCopy, loadCopy, saveNow, onCloudChange,
} from './cloud-sync.js';

/** Why saving is waiting, in words that say what to do. */
const WAITING = {
  OFFLINE: 'ما في إنترنت. البيع شغال عادي، وبينحفظ لحاله لما يرجع.',
  INVALID_SESSION: 'سجّل دخول بحساب جوجل من جديد عشان يكمّل الحفظ.',
  ACCOUNT_CHANGED: 'إنت داخل بحساب جوجل ثاني. ارجع لحساب المحل عشان يكمّل الحفظ.',
  NOT_LICENSED: 'الترخيص مش شغال، فالحفظ واقف. بيانات محلك على الجهاز زي ما هي.',
  CLOUD_OFF: 'الحفظ على الحساب متوقف مؤقتاً. رح يكمّل لحاله.',
  SHOP_FULL: 'وصل محلك للحد الأقصى من المساحة. تواصل مع الدعم.',
  MISMATCH: 'النسخة ما طلعت مطابقة لجهازك، فما اعتمدناها. رح نجرّب مرة ثانية.',
};
const WAITING_OTHER = 'ما زبط الحفظ هلأ. رح نجرّب مرة ثانية لحالنا.';

const STOPPED = {
  OTHER_DEVICE: 'الحفظ انتقل لجهاز ثاني، فوقف على هاد الجهاز. اللي بتبيعه هون بيضل هون بس.',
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

/** Loads the saved shop here, after asking. @returns {Promise<boolean>} */
async function askAndLoad(copy, { empty }) {
  const yes = await confirmDialog({
    title: empty ? 'لقينا محلك على حسابك' : 'تحميل المحل من حسابك؟',
    message:
      `النسخة فيها ${copyText(copy)}.\n` +
      (empty ? '' : 'بيانات هاد الجهاز بتنشال وبتيجي النسخة مكانها.\n') +
      'الصور ما بتيجي معها، لأنها بتضل على الجهاز اللي انضافت منه. والحفظ بيصير من هاد الجهاز، وبيوقف على الجهاز القديم.',
    confirmLabel: 'حمّل المحل',
    cancelLabel: 'مش هلأ',
    danger: !empty,
  });
  if (!yes) return false;
  if (!empty) {
    // What was here can still be brought back from this device.
    const { buildBackupFile, saveSafetySnapshot } = await import('./data-transfer.js');
    await saveSafetySnapshot(await buildBackupFile());
  }
  const counts = await loadCopy({ account: copy.account });
  await celebrate({ title: 'محلك صار على هاد الجهاز', sub: `${counts.products} منتج · ${counts.sales} فاتورة`, ms: 1300 });
  navigate('dashboard');
  setTimeout(() => location.reload(), 400);
  return true;
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

/** @returns {HTMLElement} the body of the Settings group; it keeps itself current */
export function cloudSettingsBody() {
  const lines = el('div.drive-status');
  const actions = el('div.export-row');
  const root = el('div.settings-body', {}, lines, actions);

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

  async function turnOn(replace) {
    const yes = await confirmDialog(replace
      ? {
        title: 'نحط بيانات هاد الجهاز مكان النسخة؟',
        message: `على حسابك نسخة فيها ${copyText(copy)}.\nإذا كمّلت بتنشال، وبتنحفظ بيانات هاد الجهاز مكانها.`,
        confirmLabel: 'استبدل النسخة',
        danger: true,
      }
      : {
        title: 'حفظ المحل على حسابك؟',
        message:
          'بضاعتك وفواتيرك ومورّدينك بينحفظوا على سيرفرنا تحت حسابك بجوجل، وبترجّعهم على أي جهاز تدخل منه بهاد الحساب.\n' +
          'الصور بتضل على جهازك.\nفيك توقف الحفظ أو تحذف النسخة بأي وقت.',
        confirmLabel: 'موافق، احفظ',
      });
    if (!yes) return;
    await startSaving({ account: copy.account, replace });
    const now = await cloudStatus();
    if (now.on && !now.uploading) toast('انحفظ محلك على حسابك', 'ok');
    else toast(WAITING[now.error] || WAITING_OTHER, 'warn', 5000);
  }

  async function removeCopy(account) {
    const yes = await confirmDialog({
      title: 'حذف النسخة من حسابك؟',
      message: 'بتنحذف نسخة المحل من سيرفرنا وبيوقف الحفظ. بيانات المحل على هاد الجهاز ما بتتأثر.',
      confirmLabel: 'احذف النسخة',
      danger: true,
    });
    if (!yes) return;
    await deleteCopy(account);
    toast('انحذفت النسخة من حسابك', 'ok');
  }

  async function paint() {
    const now = await cloudStatus();
    const empty = await deviceIsEmpty();
    if (working) return;
    clear(lines);
    clear(actions);

    if (now.on) {
      const waiting = now.error && now.error !== 'RETRY';
      if (now.uploading) title(waiting ? 'المحل لسا ما انحفظ' : 'عم نحفظ محلك…');
      else title(now.pending ? 'في إشي لسا ما انحفظ' : 'كل إشي محفوظ على حسابك');
      if (waiting) say(WAITING[now.error] || WAITING_OTHER);
      if (now.savedAt) say(`آخر حفظ: ${whenText(now.savedAt)}`);
      if (now.error === 'INVALID_SESSION') button('primary', 'user', 'تسجيل الدخول بجوجل', signIn);
      else if (now.pending || waiting) button('primary', 'upload', 'احفظ هلأ', saveNow);
      button('ghost', null, 'وقّف الحفظ', stopSaving);
      button('ghost', null, 'احذف النسخة', () => removeCopy(now.account));
      return;
    }

    if (now.stopped) say(STOPPED[now.stopped]);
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
      button('primary', 'download', 'حمّلها على هاد الجهاز', () => askAndLoad(copy, { empty }));
      if (!empty && copy.enabled && copy.licensed) button('soft', 'upload', 'احفظ بيانات هاد الجهاز مكانها', () => turnOn(true));
      button('ghost', null, 'احذف النسخة', () => removeCopy(copy.account));
      return;
    }
    if (!copy.enabled || !copy.licensed) {
      say(copy.enabled ? 'فعّل الترخيص أولاً، وبعدها فيك تحفظ محلك على حسابك.' : WAITING.CLOUD_OFF);
      return;
    }
    say('إذا ضاع الجهاز أو خرب، بترجّع محلك من حسابك على أي جهاز. والبيع بيضل شغال بدون إنترنت.');
    button('primary', 'upload', 'احفظ محلي على حسابي', () => turnOn(false));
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

/**
 * On a device with no shop on it, signed in to an account that has one: offers
 * to load it. Asked once per visit, and never over the sign-in screen.
 */
export function offerSavedShop() {
  let asked = false;
  const look = async () => {
    if (asked || !navigator.onLine || getPath() === 'activate') return;
    asked = true;
    try {
      if ((await cloudStatus()).on || !(await deviceIsEmpty())) return;
      const { isAuthenticatedLocally } = await import('./auth-client.js');
      if (!(await isAuthenticatedLocally())) {
        asked = false;
        return;
      }
      const copy = await cloudCopy();
      if (copy.exists) await askAndLoad(copy, { empty: true });
    } catch (err) {
      console.warn('[cloud] could not look for a saved shop', err);
      if (err?.code !== 'OFFLINE' && err?.code !== 'INVALID_SESSION') toast(failureText(err), 'err', 5000);
    }
  };
  onRoute(look);
  look();
}

/** Says it once when saving switches itself off, wherever the owner is. */
export function announceCloudStops() {
  let wasOn = false;
  onCloudChange(async () => {
    const { on, stopped } = await cloudStatus();
    if (wasOn && !on && stopped) toast(STOPPED[stopped], 'warn', 9000);
    wasOn = on;
  });
}
