/**
 * Completing a sale.
 *
 * This used to live inside screens/pos.js, next to the product grid. It does not
 * belong there any more: the basket is shown by the cart panel, which is mounted
 * once in the app shell and is visible on the POS screen only — so the code that
 * turns a basket into a receipt has to be reachable from there too. Importing
 * the POS screen into the shell would drag the whole grid along with it, hence
 * this module.
 *
 * The flow is deliberately three steps and no fewer:
 *
 *   1. ask   — a dialog naming the pieces, the total and the payment method
 *   2. entitlement check — block if licence doesn't allow new sales
 *   3. write — ONE IndexedDB transaction writes the invoice AND decrements the
 *              exact size+colour variants (db.createSale)
 *   4. clear — the basket empties only after that transaction has committed
 *
 * Nothing is written before the user answers, so a stray double tap cannot
 * produce two invoices; and nothing is emptied unless the write succeeded, so a
 * failure cannot cost the owner the sale they were in the middle of.
 */
import { icon } from './icons.js';
import { ltr,
  el, fromHTML, clear, moneyHTML, curSymbol, num, fmtDate, dayKeyOf, downloadText,
} from './utils.js';
import { printPage, shareText } from './native.js';
import { createSale, listProducts, listSales, getSettings, variantStock, getStockBatches, lastReceiptSeq } from './db.js';
import { saleTotals } from './money.js';
import { planItems } from './lot-pricing.js';
import { openModal, confirmDialog, celebrate, toast } from './components.js';
import { cloudStatus } from './cloud-sync.js';
import { needsLotPicker, openLotPicker } from './lot-picker.js';
import {
  cart, discount, getPaymentMethod, setPaymentMethod,
  subtotal, discountAmount, grandTotal, totalItems,
  clearCart, setLastSale, priceIncrease, PAYMENT_METHODS,
} from './cart-store.js';
import { getEntitlement, getEntitlementMessage, ENTITLEMENT_STATE } from './entitlement.js';
import { isInterim } from './build-config.js';
import { refreshInterimGate } from './interim-activation.js';
import { navigate } from './router.js';

/**
 * One sale at a time.
 *
 * Held from before the confirmation dialog opens until after the receipt is
 * shown — not merely while the write is running. A flag set only at write time
 * would let a second tap land during the dialog and queue a second sale behind
 * it, which is exactly the double invoice the shop would notice first.
 */
let busy = false;

/** True while a checkout is in flight — the UI uses it to disable its button. */
export const isCheckingOut = () => busy;

/**
 * Told about every busy transition.
 *
 * The button that starts a sale cannot disable itself: `confirmAndCompleteSale`
 * sets the flag synchronously, but the caller has already built its button and
 * will not paint again until something tells it to. Without this, the guard that
 * prevents a double invoice is invisible — correct, but the owner still sees a
 * live button under their thumb and no sign that anything is happening.
 */
const busyListeners = new Set();

/** @returns {() => void} unsubscribe */
export function onCheckoutState(fn) {
  busyListeners.add(fn);
  return () => busyListeners.delete(fn);
}

function setBusy(next) {
  if (busy === next) return;
  busy = next;
  for (const fn of busyListeners) {
    try {
      fn(next);
    } catch (e) {
      console.error('[checkout] busy listener failed', e);
    }
  }
}

/**
 * يفتح ورقة اختيار الدفعة لسطر واحد ويعيد وعدًا:
 *   { lotId } عند الاختيار، أو null عند الإغلاق بلا اختيار (الافتراضي FIFO).
 */
function askLotForLine(line, lots) {
  return new Promise((resolve) => {
    let settled = false;
    openLotPicker({
      productId: line.productId,
      name: line.name,
      size: line.size,
      color: line.color,
      qty: line.qty,
      lots,
      onPick: (choice) => {
        settled = true;
        resolve(choice && choice.mode === 'lot' ? { lotId: choice.lotId } : null);
      },
      onClose: () => { if (!settled) resolve(null); },
    });
  });
}

/**
 * Confirm → entitlement check → write → clear → receipt.
 *
 * @returns {Promise<boolean>} whether a sale was actually written
 */
export async function confirmAndCompleteSale() {
  if (busy) return false;

  if (!cart.length) {
    toast('السلة فارغة — أضف منتجاً أولاً', 'warn');
    return false;
  }

  // --- ENTITLEMENT ENFORCEMENT ---
  // This is the single authoritative point where a sale is blocked.
  // The UI may disable buttons, but THIS is the gate that must not be bypassed.
  //
  // Interim build: there is no licence server, so the licence decision is
  // replaced by the local date-code gate. It is checked HERE, at the same
  // authoritative point, so "expired activation" still stops a sale — but it
  // makes no network request, shows no server error, and never touches data.
  if (isInterim()) {
    const gate = refreshInterimGate();
    if (!gate.active) {
      toast('انتهت صلاحية التفعيل — أدخل كود تاريخ اليوم', 'err', 5000);
      navigate('interim');
      return false;
    }
  } else {
    const entitlement = await getEntitlement();
    if (!entitlement.canSell) {
      const msg = await getEntitlementMessage();
      toast(msg, 'err', 5000);
      // Log for debugging
      console.info('[checkout] Sale blocked by entitlement:', {
        state: entitlement.state,
        canSell: entitlement.canSell,
        licenseStatus: entitlement.license?.status,
        licenseId: entitlement.license?.licenseId,
        authGoogleSub: entitlement.authGoogleSub,
        licenseBoundTo: entitlement.licenseBoundTo,
      });
      return false;
    }
  }
  // --------------------------------

  setBusy(true);
  try {
    const settings = await getSettings();
    const cur = settings.currency;

    /* ---- 1 · guard against stock that moved while the basket sat open --- */
    const products = await listProducts();
    const byId = new Map(products.map((p) => [p.id, p]));
    for (const line of cart) {
      const p = byId.get(line.productId);
      const available = p ? variantStock(p, line.size, line.color) : 0;
      if (line.qty > available) {
        toast(`«${line.name}» متاح ${available} فقط`, 'err');
        return false;
      }
    }

    /* ---- 2 · اختيار الدفعة -------------------------------------------------
     * «سعر البيع يتبع الدفعة»: حين يحمل الرف أكثر من سعر بيع واحد نسأل عن
     * الدفعة المقصودة (إغلاق الورقة بلا اختيار = FIFO). نقرأ دفعات كل سطر مرة
     * واحدة، ثم نبني «معاينة» بنفس دوال lot-pricing.js التي سيستعملها
     * db.createSale — فيظهر على شاشة التأكيد نفس الإجمالي الذي ستُخزّنه
     * الفاتورة، مع تفصيل السطور بسعر كل دفعة.
     * ---------------------------------------------------------------------- */
    const lotsByLine = new Map();
    for (const line of cart) {
      const lots = await getStockBatches(line.productId, `${line.size || ''}|${line.color || ''}`);
      lotsByLine.set(line.key, lots);
      if (line.lotId) continue;
      if (!needsLotPicker(lots)) continue;
      const chosen = await askLotForLine(line, lots);
      if (chosen && chosen.lotId) line.lotId = chosen.lotId;
    }

    // المعاينة الدقيقة: توسيع كل سطر بحسب أسعار الدفعات التي سيستهلكها.
    // سطر لا يقع له أي دفعة (منتج/مقاس قديم أو مستورد) يُعاين بسعر المنتج
    // وتكلفته — نفس ما سيسجّله db.createSale — فلا يسقط الإجمالي المعايَن إلى
    // تقدير قديم مختلف عمّا ستخزّنه الفاتورة.
    const planned = planItems(cart, (it) => lotsByLine.get(it.key) || [], {
      productOf: (it) => byId.get(it.productId),
    });
    const quoted = planned
      ? saleTotals(planned, discount.type, discount.value, priceIncrease.value)
      : { subtotal: subtotal(), discount: discountAmount(), total: grandTotal() };

    /* ---- 3 · ask --------------------------------------------------- */
    // «إضافة مبلغ للبيع» صار إدخالًا مدمجًا في لوحة السلة (cart-bar.js) —
    // لا نافذة مستقلة هنا. القيمة المحفوظة من اللوحة هي المستخدمة، ونفس
    // الحساب والتقريب في money.js دون تغيير.
    const cloud = await cloudStatus();
    const yes = await confirmDialog({
      title: 'تأكيد البيع',
      message: confirmBody(quoted, cur, lastPieces(byId, cloud)),
      confirmLabel: 'تأكيد البيع',
      cancelLabel: 'رجوع',
    });
    if (!yes) return false;

    /* ---- 4 · write ------------------------------------------------- */
    const sale = await createSale({
      items: cart.map((l) => ({
        productId: l.productId,
        name: l.name,
        size: l.size,
        color: l.color,
        qty: l.qty,
        price: l.price,
        costPrice: l.costPrice,
        lotId: l.lotId || undefined,
      })),
      discountType: discount.type,
      discountValue: discount.value || 0,
      priceIncrease: priceIncrease.value || 0,
      paymentMethod: getPaymentMethod(),
      receiptSeq: lastReceiptSeq(await listSales(), cloud.letter, dayKeyOf(new Date())),
      receiptLetter: cloud.letter,
    });

    setLastSale(sale);

    await celebrate({
      title: 'تمت عملية البيع',
      sub: `فاتورة ${ltr(sale.receiptNo)} · ${moneyHTML(sale.total, cur)}`,
      ms: 1400,
    });

    /* ---- 3 · clear — only now, because the sale actually happened ---- */
    clearCart();
    setPaymentMethod('cash');

    // createSale() just rewrote quantities in IndexedDB, so the Inventory
    // screen's module-level cache is stale too — otherwise walking to المخزن
    // after a sale would still show pre-sale stock. A dynamic import, exactly as
    // the POS screen already did, so no static edge (and no import cycle) is
    // introduced between the shell and a screen module.
    import('./screens/products.js').then((m) => m.invalidate()).catch(() => {});

    showReceipt(sale, settings);
    return true;
  } catch (err) {
    // The basket is deliberately left untouched: the sale did not happen, so the
    // pieces the owner picked are still picked. Nothing was half-written either
    // — createSale() writes the invoice and the stock move in one transaction,
    // so it either lands whole or not at all.
    console.error('[checkout] sale failed:', err);
    toast('فشل إتمام البيع: ' + (err.message || err), 'err');
    return false;
  } finally {
    setBusy(false);
  }
}

/** What the owner checks before the sale is written: money, then how it is paid. */
function confirmBody(quoted, cur, last) {
  const row = (label, html, cls = '') => el(`div.sale-ask__row${cls}`, {}, el('span', { text: label }), el('b', { html }));
  const pays = el('div.seg.sale-ask__pay', { role: 'group', 'aria-label': 'طريقة الدفع' });
  const paintPays = () => {
    clear(pays);
    for (const p of PAYMENT_METHODS) {
      const on = p.id === getPaymentMethod();
      pays.appendChild(el(`button${on ? '.is-active' : ''}`, {
        type: 'button',
        text: p.label,
        'aria-pressed': on ? 'true' : 'false',
        onClick: () => { setPaymentMethod(p.id); paintPays(); },
      }));
    }
  };
  paintPays();
  const extra = Number(priceIncrease.value) || 0;
  return el('div.sale-ask', {},
    row('عدد القطع', String(totalItems())),
    quoted.discount > 0 || extra > 0 ? row('المجموع', moneyHTML(quoted.subtotal, cur)) : null,
    quoted.discount > 0 ? row('الخصم', `−${moneyHTML(quoted.discount, cur)}`) : null,
    extra > 0 ? row('إضافة', `+${moneyHTML(extra, cur)}`) : null,
    row('المطلوب من الزبون', moneyHTML(quoted.total, cur), '.sale-ask__row--total'),
    quoted.total > 0 ? null : el('p.inv-warn', { text: 'الإجمالي صفر. تأكد من الأسعار والخصم قبل ما تكمّل.' }),
    last.length ? el('p.inv-warn', { text: `النت مقطوع، وهاي آخر قطعة من ${last.join(' و')}. تأكد إنها ما انباعت من جهاز ثاني.` }) : null,
    el('span.sale-ask__label', { text: 'كيف دفع الزبون؟' }),
    pays);
}

/**
 * Without internet, two devices can each sell the same last piece and neither
 * can know. Names what this sale empties, so the owner can look at the shelf.
 */
function lastPieces(byId, { devices, on, error }) {
  if (!on || devices.length < 2 || (navigator.onLine && error !== 'OFFLINE')) return [];
  const taken = new Map();
  for (const l of cart) {
    const key = JSON.stringify([l.productId, l.size || '', l.color || '']);
    taken.set(key, (taken.get(key) || 0) + l.qty);
  }
  const names = [];
  for (const [key, qty] of taken) {
    const [id, size, color] = JSON.parse(key);
    const p = byId.get(id);
    if (variantStock(p, size, color) <= qty) names.push(`«${[p.name, size, color].filter(Boolean).join(' ')}»`);
  }
  return names;
}

/* ------------------------------------------------------------------ *
 * Receipt
 * ------------------------------------------------------------------ */

function receiptEl(sale, settings) {
  const cur = settings.currency;
  const lines = el(
    'div.receipt__lines',
    {},
    ...sale.items.map((it) =>
      el(
        'div.receipt__line',
        {},
        el(
          'div.receipt__line-name',
          {},
          el('b', { text: it.name }),
          el('small', { text: [it.size, it.color].filter(Boolean).join(' · ') || '—' })
        ),
        el('div.receipt__line-qty', { text: `${it.qty} × ${num(it.price)}` }),
        el('div.receipt__line-amt', { html: moneyHTML(it.qty * it.price, cur) })
      )
    )
  );

  return el(
    'div.receipt',
    {},
    el(
      'div.receipt__head',
      {},
      settings.logo && settings.receiptShowLogo !== false
        ? el('img.receipt__logo', { src: settings.logo, alt: '' })
        : el('div.receipt__logo', {
            style: 'display:grid;place-items:center;color:#fff',
            html: icon('hanger'),
          }),
      el('div.receipt__store', { text: settings.storeName }),
      el('div.receipt__meta', {
        text: [settings.address, settings.phone].filter(Boolean).join(' · ') || settings.storeTagline,
      }),
      el('div.receipt__meta', { text: `${fmtDate(sale.timestamp, true)}` }),
      el('span.receipt__no', { text: `فاتورة ${ltr(sale.receiptNo)}` })
    ),
    lines,
    el(
      'div.receipt__totals',
      {},
      el('div.totals__row', {}, el('span', { text: 'المجموع الفرعي' }), el('span', { html: moneyHTML(sale.subtotal, cur) })),
      sale.discount > 0
        ? el(
            'div.totals__row.totals__row--save',
            {},
            el('span', { text: 'الخصم' }),
            el('span', { html: `− ${moneyHTML(sale.discount, cur)}` })
          )
        : null,
      sale.priceIncrease > 0
        ? el(
            'div.totals__row',
            { style: 'color:var(--emerald)' },
            el('span', { text: 'إضافة' }),
            el('span', { html: `+${moneyHTML(sale.priceIncrease, cur)}` })
          )
        : null,
      el(
        'div.totals__row',
        { style: 'font-size:16px;font-weight:700;color:var(--ink);padding-top:7px' },
        el('span', { text: 'الإجمالي' }),
        el('span', { html: moneyHTML(sale.total, cur) })
      )
    ),
    el(
      'div.receipt__foot',
      {},
      el('span', { text: settings.receiptFooter || 'شكراً لتسوقكم معنا' }),
      el('div.receipt__barcode')
    )
  );
}

export function showReceipt(sale, settings) {
  const body = el('div', {}, receiptEl(sale, settings));

  // `m` is captured by the foot handlers, which only ever run after openModal
  // has returned — so the binding is always initialised by the time it is read.
  const m = openModal({
    title: `تمت العملية ${ltr(sale.receiptNo)}`,
    body,
    onClose: () => {},
    foot: [
      el(
        'button.btn',
        { type: 'button', onClick: () => shareReceipt(sale, settings) },
        fromHTML(icon('share')),
        el('span', { text: 'مشاركة' })
      ),
      el(
        'button.btn.btn--soft',
        { type: 'button', onClick: () => printReceipt(sale, settings) },
        fromHTML(icon('printer')),
        el('span', { text: 'طباعة' })
      ),
      el('button.btn.btn--primary', { type: 'button', text: 'تم', onClick: () => m.close() }),
    ],
  });
  return m;
}

function receiptText(sale, settings) {
  const cur = curSymbol(settings.currency);
  const L = [];
  L.push(settings.storeName);
  L.push(`فاتورة: ${sale.receiptNo}`);
  L.push(`التاريخ: ${fmtDate(sale.timestamp, true)}`);
  L.push('--------------------------------');
  for (const it of sale.items) {
    L.push(`${it.name}`);
    L.push(
      `  ${[it.size, it.color].filter(Boolean).join(' · ')}  ` +
        `${it.qty} × ${num(it.price)} = ${num(it.qty * it.price)} ${cur}`
    );
  }
  L.push('--------------------------------');
  L.push(`المجموع الفرعي: ${num(sale.subtotal)} ${cur}`);
  if (sale.discount > 0) L.push(`الخصم: -${num(sale.discount)} ${cur}`);
  if (sale.priceIncrease > 0) L.push(`إضافة: +${num(sale.priceIncrease)} ${cur}`);
  L.push(`الإجمالي: ${num(sale.total)} ${cur}`);
  L.push('--------------------------------');
  L.push(settings.receiptFooter || '');
  return L.join('\n');
}

async function shareReceipt(sale, settings) {
  const text = receiptText(sale, settings);
  const title = `فاتورة ${sale.receiptNo}`;

  // WebView has no Web Share API, so the native sheet goes first there
  const native = await shareText(title, text);
  if (native !== 'unavailable') return; // shared, or the user dismissed it

  if (navigator.share) {
    try {
      await navigator.share({ title, text });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('تم نسخ الفاتورة', 'ok');
  } catch {
    const saved = await downloadText(text, `receipt-${sale.receiptNo}.txt`);
    toast(saved ? 'تم تنزيل الفاتورة كنص' : 'تعذّر حفظ الفاتورة', saved ? 'ok' : 'err');
  }
}

function printReceipt(sale, settings) {
  const root = document.getElementById('print-root');
  if (!root) return;
  clear(root);
  const wrap = el('div', { style: 'max-width:340px;margin:0 auto' });
  wrap.appendChild(receiptEl(sale, settings));
  root.appendChild(wrap);
  setTimeout(() => printPage().catch((err) => console.warn('[print] failed', err)), 60);
}

/** The three figures the cart panel and the confirmation both quote. */
export const cartTotals = () => ({
  sub: subtotal(),
  disc: discountAmount(),
  grand: grandTotal(),
});

export default { confirmAndCompleteSale, showReceipt, isCheckingOut, onCheckoutState, cartTotals };