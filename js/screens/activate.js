/**
 * Activate screen
 * Handles Google sign-in and license activation flow for web UI.
 *
 * Two steps: sign in with Google, then enter the licence code. Activating ties
 * the code to the signed-in account in the same request, so there is no third
 * step to miss.
 */
import { el } from '../utils.js';
import { startGoogleAuth, getCurrentAccount } from '../auth-client.js';
import { activateLicense } from '../license-client.js';
import { getEntitlement, getEntitlementMessage, verifyAndUpdate } from '../entitlement.js';
import { navigate } from '../router.js';
import { toast } from '../components.js';

/**
 * The accepted shape, taken from the real validator:
 * `server/src/codes.js` normalises to `SH-XXXX-XXXX-XXXX`
 * (pattern `^SH(-[A-Z0-9]{4}){3}$`) over the alphabet
 * `ABCDEFGHJKMNPQRSTVWXYZ23456789` — which is why O, I, L, U, 0 and 1 are
 * rejected. Whitespace and underscores are accepted in place of the dashes.
 */
export const CODE_HINT = 'اكتبه مثل ما وصلك: SH-XXXX-XXXX-XXXX. الحروف الكبيرة والصغيرة نفس الشي.';

/** Shown when the field is submitted empty; no request is sent. */
export const EMPTY_CODE_MESSAGE = 'الرجاء إدخال رمز الترخيص';

/**
 * Arabic text for a licence error. The server's error `code` stays the contract
 * (it is never rewritten here); only the human-facing text is translated.
 *
 * @param {{code?: string, message?: string}} [error]
 * @returns {string}
 */
export function licenceErrorMessage(error) {
  const byCode = {
    INVALID_LICENSE: 'رمز الترخيص غير مكتوب بالشكل الصحيح. الشكل المطلوب: SH-XXXX-XXXX-XXXX.',
    LICENSE_NOT_FOUND: 'لا يوجد ترخيص مطابق لهذا الرمز.',
    LICENSE_ALREADY_BOUND: 'هذا الترخيص مرتبط بحساب آخر.',
    LICENSE_SUSPENDED: 'هذا الترخيص موقوف.',
    LICENSE_EXPIRED: 'انتهت صلاحية هذا الترخيص.',
    LICENSE_REVOKED: 'تم إلغاء هذا الترخيص.',
    ACCOUNT_MISMATCH: 'هذا الترخيص يخص حسابًا مختلفًا.',
    INVALID_SESSION: 'انتهت الجلسة. سجّل الدخول من جديد.',
    INVALID_REQUEST: 'الطلب غير مكتمل. تحقق من البيانات.',
    ADMIN_REQUIRED: 'هذه العملية تتطلب صلاحية إدارية.',
    DRIVE_NOT_CONNECTED: 'لم يتم ربط Google Drive بهذا الحساب.',
    INTERNAL_ERROR: 'تعذّر على الخادم إكمال الطلب.',
  };
  return byCode[error?.code] || error?.message || 'فشل تفعيل الترخيص';
}

function parseParams() {
  const hash = window.location.hash || '';
  const qIndex = hash.indexOf('?');
  const params = new URLSearchParams(qIndex >= 0 ? hash.slice(qIndex + 1) : '');
  return params;
}

async function refreshEntitlement() {
  try {
    const ent = await getEntitlement();
    const status = document.getElementById('act-status');
    if (status) status.textContent = ent.license || ent.auth ? await getEntitlementMessage() : 'خطوتين وبتبلّش تبيع.';
    if (ent.canSell) setTimeout(() => navigate('dashboard'), 1000);
    return ent;
  } catch (e) {
    console.error(e);
  }
  return null;
}

/**
 * Fills step 1: when a Google account is already signed in, replaces the button
 * with the account line instead of leaving a dead control on screen.
 *
 * @param {object} accountLine
 * @param {object} signInBox
 */
async function syncAccount(accountLine, signInBox) {
  try {
    const account = await getCurrentAccount();
    if (account?.googleSub) {
      signInBox.hidden = true;
      accountLine.hidden = false;
      accountLine.textContent = `مسجّل الدخول: ${account.email || account.displayName || account.googleSub}`;
    }
  } catch {
    // Not signed in (or offline): leave the sign-in button in place.
  }
}

async function signIn() {
  try {
    const { authUrl } = await startGoogleAuth();
    window.location.href = authUrl;
  } catch (e) {
    toast(e.message || 'فشل تسجيل الدخول', 'warn');
  }
}

async function doActivate() {
  const input = document.getElementById('act-code');
  const button = document.getElementById('act-activate');
  const code = (input?.value || '').trim();
  if (!code) {
    toast(EMPTY_CODE_MESSAGE, 'warn');
    if (input?.focus) input.focus();
    return;
  }
  try {
    // A licence only becomes sellable once it is bound to a signed-in Google
    // account (`getEntitlement` reports UNAUTHENTICATED otherwise), so there is
    // no point taking a code before the owner has signed in.
    const account = await getCurrentAccount();
    if (!account?.googleSub) {
      toast('سجّل الدخول بـ Google أولًا', 'warn');
      return;
    }
    if (button) { button.disabled = true; button.textContent = 'جارٍ التفعيل…'; }
    const res = await activateLicense(code, { accountId: account.googleSub });
    if (!res.ok) {
      toast(licenceErrorMessage(res.error), 'warn', 5000);
      return;
    }
    toast('تم التفعيل. صار فيك تبيع.', 'ok');
    await refreshEntitlement();
  } catch (e) {
    console.error(e);
    toast('ما قدرنا نوصل للخادم. تأكد من الإنترنت وجرّب كمان مرة.', 'warn', 5000);
  } finally {
    if (button) { button.disabled = false; button.textContent = 'تفعيل'; }
  }
}

export default {
  render() {
    const params = parseParams();
    const auth = params.get('auth');

    // --- Step 1: Google sign-in ------------------------------------------
    const signInButton = el('button.btn.btn--primary.btn--block', {
      id: 'act-signin',
      type: 'button',
      text: 'تسجيل الدخول بـ Google',
      onClick: signIn,
    });
    const accountLine = el('p', { id: 'act-account', text: '', hidden: true });
    const signInBox = el('div', { id: 'act-signin-box' }, signInButton);

    const stepSignIn = el('div.form-section', { id: 'act-step-signin' },
      el('div.form-section__head', {},
        el('span.form-section__num', { text: '1' }),
        el('h3', { text: 'تسجيل الدخول بحساب Google' })
      ),
      signInBox,
      accountLine
    );

    // --- Step 2: licence code --------------------------------------------
    const codeInput = el('input.input.ltr', {
      id: 'act-code',
      type: 'text',
      autocomplete: 'off',
      autocapitalize: 'characters',
      spellcheck: 'false',
      placeholder: 'SH-XXXX-XXXX-XXXX',
      'aria-label': 'رمز الترخيص',
    });
    const codeField = el('div.field', {},
      el('label.field__label', { for: 'act-code' }, el('span', { text: 'رمز الترخيص' })),
      codeInput,
      el('p.field__hint', { text: CODE_HINT })
    );
    const activateButton = el('button.btn.btn--primary.btn--block', {
      id: 'act-activate',
      type: 'button',
      text: 'تفعيل',
      onClick: doActivate,
    });

    const stepCode = el('div.form-section', { id: 'act-step-code' },
      el('div.form-section__head', {},
        el('span.form-section__num', { text: '2' }),
        el('h3', { text: 'رمز الترخيص' })
      ),
      codeField,
      activateButton
    );

    const root = el('div.screen', { id: 'activate-screen' },
      el('h2', { text: 'تفعيل التطبيق' }),
      el('p', { id: 'act-status', text: 'جاري التحقق من حالة الترخيص...' }),
      stepSignIn,
      stepCode,
      el('div.form-section', { id: 'act-step-support' },
        el('div.form-section__head', {},
          el('h3', { text: 'بدك مساعدة؟' })
        ),
        el('p.muted', { text: 'ما معك رمز، أو الرمز مش شغال؟ ابعتلنا طلب وبنرد عليك.' }),
        el('button.btn.btn--soft.btn--block', {
          type: 'button',
          text: 'اطلب رمز أو مساعدة',
          onClick: () => navigate('activation-request'),
        })
      )
    );

    syncAccount(accountLine, signInBox);
    if (auth === 'ok') {
      // Back from Google. A device that already holds a licence is checked (and
      // tied to this account) right here instead of asking for the code again.
      getCurrentAccount()
        .then(() => getEntitlement())
        .then((ent) => (ent.license ? verifyAndUpdate() : null))
        .catch((e) => console.warn('[activate] check failed', e))
        .then(() => refreshEntitlement());
    } else {
      refreshEntitlement();
    }

    // The router mounts this return value directly and its very next line is
    // `node.classList.add('screen')`. Returning a wrapper object here — as this
    // screen used to — made that line throw "Cannot read properties of undefined
    // (reading 'add')" and took the whole boot down. Return the element itself.
    return root;
  },
};
