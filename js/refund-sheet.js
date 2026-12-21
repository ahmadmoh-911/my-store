/**
 * "إرجاع" — taking pieces back from a customer.
 *
 * One screen for every return, whole or part: each line shows how many pieces
 * can still come back, two buttons choose how many, and the money to hand the
 * customer is worked out live. That figure is the share of what they really
 * paid (db.refundAmount), so a discount on the invoice is already taken off.
 */
import { icon } from './icons.js';
import { ltr, el, fromHTML, clear, moneyHTML, money } from './utils.js';
import { openSheet, toast } from './components.js';
import { refundSale, refundAmount, refundableQty } from './db.js';

/**
 * @param {object} sale
 * @param {{prior?: object[], currency?: string, images?: Map, onDone?: Function}} [opts]
 */
export function openRefundSheet(sale, { prior = [], currency = 'ILS', images = new Map(), onDone } = {}) {
  const items = sale.items || [];
  const left = refundableQty(sale, prior);
  const pieces = left.reduce((a, b) => a + b, 0);
  // One piece on the invoice: there is nothing to choose, so it is chosen.
  const take = left.map((n) => (pieces === 1 ? n : 0));
  // One key for this opening of the sheet, so a double tap or a retry after a
  // slow write is the same refund and never a second one.
  const idempotencyKey = `refund-${sale.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let busy = false;

  const list = el('div.inv-items');
  const due = el('div.refund-due');
  const allBtn = el('button.btn.btn--soft.btn--block', {
    type: 'button',
    onClick: () => {
      const full = take.every((n, i) => n === left[i]);
      left.forEach((n, i) => { take[i] = full ? 0 : n; });
      paint();
    },
  });
  const confirmBtn = el('button.btn.btn--primary.btn--block.btn--lg', { type: 'button', onClick: commit });

  const sheet = openSheet({
    title: `إرجاع من فاتورة ${ltr(sale.receiptNo || '')}`,
    body: el('div.inv', {},
      el('p.refund-ask', { text: 'شو رجّع الزبون؟' }),
      pieces > 1 ? allBtn : null,
      list,
      due),
    foot: confirmBtn,
  });
  paint();
  return sheet;

  function paint() {
    clear(list);
    items.forEach((it, i) => {
      const src = images.get(it.productId);
      const variant = [it.size, it.color].filter(Boolean).join(' · ');
      const step = (d) => { take[i] = Math.max(0, Math.min(left[i], take[i] + d)); paint(); };
      list.appendChild(
        el(`div.inv-item.refund-item${left[i] ? '' : '.is-done'}`, {},
          src
            ? el('img.inv-item__img', { src, alt: '' })
            : el('span.inv-item__img.inv-item__img--none', { 'aria-hidden': 'true' }, fromHTML(icon('hanger'))),
          el('div.inv-item__main', {},
            el('div.inv-item__name', { text: it.name }),
            el('div.inv-item__meta', {
              text: [variant, left[i] ? `معه ${left[i]}` : 'رجعت كلها'].filter(Boolean).join(' · '),
            })),
          left[i]
            ? el('div.inv-qty.refund-qty', {},
                el('button.cb-qty', { type: 'button', 'aria-label': `إنقاص ${it.name}`, disabled: take[i] <= 0 ? '' : null, onClick: () => step(-1) }, fromHTML(icon('minus'))),
                el('span.inv-qty__n', { text: String(take[i]) }),
                el('button.cb-qty', { type: 'button', 'aria-label': `زيادة ${it.name}`, disabled: take[i] >= left[i] ? '' : null, onClick: () => step(1) }, fromHTML(icon('plus'))))
            : null)
      );
    });

    const n = take.reduce((a, b) => a + b, 0);
    const back = amount();
    allBtn.textContent = n === pieces ? 'إلغاء الاختيار' : 'رجّع كل القطع';
    clear(due);
    if (n) {
      due.appendChild(el('span', { text: 'رجّع للزبون' }));
      due.appendChild(el('b', { html: moneyHTML(back, currency) }));
    } else {
      due.appendChild(el('span', { text: 'اضغط + عند كل قطعة رجعت' }));
    }
    confirmBtn.disabled = busy || n === 0;
    confirmBtn.textContent = busy ? 'جارٍ الحفظ…' : n ? `تأكيد إرجاع ${n === 1 ? 'قطعة' : n === 2 ? 'قطعتين' : `${n} ${n <= 10 ? 'قطع' : 'قطعة'}`}` : 'تأكيد الإرجاع';
  }

  function chosen() {
    return items
      .map((it, i) => ({ productId: it.productId, size: it.size, color: it.color, price: it.price, qty: take[i], lineIndex: i }))
      .filter((l) => l.qty > 0);
  }

  function amount() {
    return refundAmount(sale, prior, chosen());
  }

  async function commit() {
    if (busy || !chosen().length) return;
    busy = true;
    paint();
    try {
      const { refund } = await refundSale(sale.id, { items: chosen(), idempotencyKey });
      sheet.close();
      toast(`تم الإرجاع. رجّع للزبون ${money(refund.totalRefunded, currency)}`, 'ok', 5000);
      // the shelf changed: the stock screen's cache is stale
      import('./screens/products.js').then((m) => m.invalidate()).catch(() => {});
      onDone && onDone(refund);
    } catch (err) {
      console.error('[refund] failed', err);
      toast(err?.message || 'ما تم الإرجاع، جرّب كمان مرة', 'err', 5000);
      busy = false;
      paint();
    }
  }
}

export default { openRefundSheet };
