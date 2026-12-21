/**
 * Activation & support request screen.
 *
 * Lets a shop owner send a request to the admin panel:
 *
 *   - تفعيل جديد (activation) — "I have a licence code, help me activate it"
 *   - نقل جهاز (device_transfer) — "I moved to a new phone"
 *   - مشكلة ترخيص (license_issue) — "My licence stopped working"
 *   - دعم فني (support) — general technical support
 *
 * The request goes to `POST /api/activation-requests` on the backend. No
 * session is required — anyone can submit. The admin reviews it in the
 * portal at /admin/#/requests.
 *
 * No sales, inventory or backup data is ever sent with the request.
 */
import { el, clear } from '../utils.js';
import { pageHead, toast } from '../components.js';
import { navigate } from '../router.js';
import { buildApiUrl } from '../api-config.js';
import { getLocalAuthSession } from '../auth-client.js';
import { getAppVersion } from '../version.js';
import { isInterim } from '../build-config.js';
import { isNative } from '../native.js';

const REQUEST_TYPES = [
  { value: 'activation', label: 'تفعيل جديد', hint: 'بدي رمز أو الرمز مش راضي يتفعّل' },
  { value: 'device_transfer', label: 'نقل جهاز', hint: 'غيّرت الجوال وبدي أكمل عليه' },
  { value: 'license_issue', label: 'مشكلة ترخيص', hint: 'الترخيص موقوف أو خلص' },
  { value: 'support', label: 'دعم فني', hint: 'سؤال أو مشكلة بالبرنامج' },
];

export function render() {
  const root = el('div.screen', { id: 'screen-activation-request' });

  root.appendChild(
    pageHead({
      title: 'اطلب رمز أو مساعدة',
      sub: 'اكتبلنا شو بدك وبنرد عليك',
      back: () => (history.length > 1 ? history.back() : navigate('activate')),
    }),
  );

  const host = el('div', { id: 'activation-request-host' });
  root.appendChild(host);

  boot(host);
  return root;
}

async function boot(host) {
  const s = await getLocalAuthSession();
  const appVersion = getAppVersion();

  clear(host);

  // In interim build there is no backend: activation requests cannot be sent.
  // Show an informational card instead of a form that would fail. This does
  // not block local selling — the interim gate and POS keep working offline.
  if (isInterim()) {
    host.appendChild(
      el('div.card', {}, [
        el('h2', { text: 'إرسال طلب إلى الإدارة' }),
        el('p', { class: 'muted', text: 'هذه النسخة مؤقتة ولا تحتوي على خادم تفعيل. لا يمكن إرسال طلبات التفعيل أو الدعم في هذا الوضع.' }),
        el('p', { class: 'muted', text: 'البيع المحلي يستمر العمل كالمعتاد دون تأثير.' }),
        el('button.btn.btn--soft', {
          type: 'button',
          text: 'العودة للرئيسية',
          onclick: () => navigate('dashboard'),
        }),
      ]),
    );
    return;
  }

  /** One labelled box with room for its own error message. */
  const field = (id, label, control, hint = '') => {
    control.id = id;
    control.addEventListener('input', () => wrap.classList.remove('has-error'));
    const wrap = el('div.field', {},
      el('label.field__label', { for: id }, el('span', { text: label })),
      control,
      hint ? el('p.field__hint', { text: hint }) : null,
      el('div.field__error', {}, el('span', { text: '' }))
    );
    return wrap;
  };

  const type = el('select.select', {},
    ...REQUEST_TYPES.map((t) => el('option', { value: t.value, text: `${t.label}: ${t.hint}` })));
  const store = el('input.input', { type: 'text', maxlength: '200', placeholder: 'مثال: محل النور' });
  const requester = el('input.input', { type: 'text', maxlength: '200', placeholder: 'مثال: أحمد محمد', value: s?.displayName || '' });
  const contact = el('input.input', { type: 'text', maxlength: '200', placeholder: 'رقم واتساب أو إيميل', value: s?.email || '' });
  const description = el('textarea.textarea', { rows: '4', maxlength: '2000', placeholder: 'مثال: بدي رمز تفعيل لمحلي' });

  const required = [
    [store, 'اكتب اسم المحل'],
    [requester, 'اكتب اسمك'],
    [contact, 'اكتب رقم أو إيميل عشان نقدر نرد عليك'],
    [description, 'اكتب شو بدك بالضبط'],
  ];

  const btn = el('button.btn.btn--primary.btn--block.btn--lg', { type: 'submit', text: 'إرسال الطلب' });
  // One id for this form, so a retry after a lost answer is the same request.
  const requestId = crypto.randomUUID();

  const form = el('form.form-section', { novalidate: '' },
    field('req-type', 'شو نوع الطلب؟', type),
    field('req-store', 'اسم المحل', store),
    field('req-requester', 'اسمك', requester),
    field('req-contact', 'كيف نتواصل معك؟', contact),
    field('req-description', 'شو بدك؟', description),
    btn,
    el('p.tiny.muted', { style: 'margin-top:10px', text: 'بينبعت بس اللي كتبته هون. مبيعاتك ومخزونك ما بينبعتوا.' })
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    let first = null;
    for (const [control, message] of required) {
      const wrap = control.closest('.field');
      const bad = !control.value.trim();
      wrap.classList.toggle('has-error', bad);
      wrap.querySelector('.field__error span').textContent = bad ? message : '';
      if (bad && !first) first = control;
    }
    if (first) {
      first.focus();
      return;
    }

    btn.disabled = true;
    btn.textContent = 'جارٍ الإرسال…';
    try {
      const installId = await getOrCreateInstallId();
      const res = await fetch(buildApiUrl('/api/activation-requests'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          id: requestId,
          type: type.value,
          storeName: store.value.trim(),
          requesterName: requester.value.trim(),
          contact: contact.value.trim(),
          description: description.value.trim(),
          appVersion,
          platform: isNative() ? 'android-full' : 'web',
          installId,
          ...(s?.googleSub ? { googleSub: s.googleSub } : {}),
        }),
      });
      if (!res.ok) throw new Error(res.status === 429 ? 'طلبات كثيرة، جرّب بعد شوي' : 'جرّب كمان مرة بعد شوي');
      const result = await res.json();
      showSent(host, result.request.id);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'إرسال الطلب';
      const offline = err instanceof TypeError;
      toast(`ما انبعت الطلب. ${offline ? 'تأكد من الإنترنت' : err.message}`, 'err', 5000);
    }
  });

  host.appendChild(form);
}

/** Replaces the form once the request is in, so it is clear it went through. */
function showSent(host, id) {
  clear(host);
  host.appendChild(
    el('div.form-section', { style: 'text-align:center' },
      el('h3', { text: 'وصلنا طلبك' }),
      el('p.muted', { style: 'margin:8px 0 14px', text: 'بنتواصل معك على الرقم أو الإيميل اللي كتبته. هاد رقم الطلب إذا سألت عنه:' }),
      el('b', { id: 'req-sent-id', dir: 'ltr', style: 'display:block;font-size:22px;letter-spacing:1px;margin-bottom:16px', text: String(id).slice(0, 8).toUpperCase() }),
      el('button.btn.btn--primary.btn--block', { type: 'button', text: 'تمام', onClick: () => navigate('activate') })
    )
  );
}

/** Persists a random install id so the same device can be recognized. */
async function getOrCreateInstallId() {
  const key = 'saher.installId.v1';
  try {
    let id = localStorage.getItem(key);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

export default { render };
