/**
 * The printed sales report (Reports → PDF).
 *
 * Laid out the way desktop accounting programs print their reports: a
 * letterhead, a framed title with the period, a print stamp, bordered tables
 * with a grey header, day subtotals, a grand total on every table, signature
 * lines and "page x of y" in the footer.
 *
 * `buildReportHTML` is pure — it takes the records and returns one standalone
 * HTML document — so it can be tested without a browser. The browser's print
 * dialog turns it into the PDF ("Save as PDF"), which is the only route that
 * shapes Arabic text correctly offline.
 */

const PAY = { cash: 'نقداً', card: 'بطاقة', transfer: 'تحويل' };

/** Accounting figures: grouped, always two decimals, Latin digits. */
const fmt2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const m = (n) => fmt2.format(Number(n) || 0);
const q = (n) => fmt0.format(Number(n) || 0);
const pct = (part, whole) => (whole ? `${(Math.round((part / whole) * 1000) / 10).toFixed(1)}%` : '—');

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const pad = (n) => String(n).padStart(2, '0');
const dDate = (d) => {
  const x = new Date(d);
  return Number.isNaN(x.getTime()) ? '—' : `${pad(x.getDate())}/${pad(x.getMonth() + 1)}/${x.getFullYear()}`;
};
const dTime = (d) => {
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return '';
  const h = x.getHours();
  return `${pad(h % 12 || 12)}:${pad(x.getMinutes())} ${h < 12 ? 'ص' : 'م'}`;
};
const dayKey = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
};
const DAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

const variantLabel = (it) => {
  const parts = [it.size, it.color].filter((v) => v && v !== '—');
  return parts.length ? ` (${parts.join(' / ')})` : '';
};

const lineRevenue = (it) => (Number(it.qty) || 0) * (Number(it.price) || 0);
const lineCost = (it) =>
  it.costTotal !== undefined && it.costTotal !== null
    ? Number(it.costTotal) || 0
    : (Number(it.qty) || 0) * (Number(it.costPrice) || 0);

/** Pieces and value of a product's current stock. */
function stockLine(p) {
  let qty = 0;
  let cost = 0;
  for (const v of p.variants || []) {
    const n = Number(v.quantity) || 0;
    qty += n;
    cost += n * (Number(v.costPrice ?? p.costPrice) || 0);
  }
  return { qty, cost, retail: qty * (Number(p.price) || 0) };
}

/**
 * @param {object} o
 * @param {object[]} o.sales     sales inside the period
 * @param {object[]} o.refunds   refunds inside the period
 * @param {object[]} o.products  every product
 * @param {object}   o.settings  store settings
 * @param {Date}     o.from
 * @param {Date}     o.to
 * @param {Date}    [o.now]      print time (tests pass a fixed one)
 * @param {object}  [o.ledger]   storeLedger() result for the cash position
 * @returns {string} a complete HTML document
 */
export function buildReportHTML(o) {
  const sales = (o.sales || []).slice().sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  const refunds = (o.refunds || []).slice().sort((a, b) => String(a.refundDate).localeCompare(String(b.refundDate)));
  const products = o.products || [];
  const settings = o.settings || {};
  const now = o.now || new Date();
  const cur = settings.currency || 'ILS';
  const curLabel = cur === 'ILS' ? 'شيكل' : cur;
  const store = settings.storeName || 'المتجر';
  const byId = new Map(products.map((p) => [p.id, p]));

  /* ---------------- totals ---------------- */
  let gross = 0; // before discount
  let discount = 0;
  let net = 0; // after discount = sale totals
  let cost = 0;
  let pieces = 0;
  for (const s of sales) {
    const sub = Number(s.subtotal ?? (s.items || []).reduce((t, it) => t + lineRevenue(it), 0)) || 0;
    gross += sub;
    discount += Number(s.discount) || 0;
    net += Number(s.total) || 0;
    cost += Number(s.costTotal ?? (s.items || []).reduce((t, it) => t + lineCost(it), 0)) || 0;
    for (const it of s.items || []) pieces += Number(it.qty) || 0;
  }
  const refunded = refunds.reduce((t, r) => t + (Number(r.totalRefunded) || 0), 0);
  const refundedCost = refunds.reduce((t, r) => t + (Number(r.costTotalRefunded) || 0), 0);
  const netSales = net - refunded;
  const netCost = cost - refundedCost;
  const grossProfit = netSales - netCost;
  const avg = sales.length ? net / sales.length : 0;

  /* ---------------- 1. summary ---------------- */
  const sumRow = (label, value, cls = '') => `<tr class="${cls}"><th>${label}</th><td class="n">${value}</td></tr>`;
  const summary = `
    <div class="two">
      <table class="grid kv">
        <thead><tr><th colspan="2">الملخص المالي</th></tr></thead>
        <tbody>
          ${sumRow('إجمالي المبيعات قبل الخصم', m(gross))}
          ${sumRow('(−) الخصومات', m(discount))}
          ${sumRow('صافي فواتير البيع', m(net))}
          ${sumRow('(−) المرتجعات', m(refunded))}
          ${sumRow('صافي المبيعات', m(netSales), 'strong')}
          ${sumRow('(−) تكلفة البضاعة المباعة', m(netCost))}
          ${sumRow('مجمل الربح', m(grossProfit), 'strong total')}
          ${sumRow('هامش الربح', pct(grossProfit, netSales))}
        </tbody>
      </table>
      <table class="grid kv">
        <thead><tr><th colspan="2">مؤشرات الفترة</th></tr></thead>
        <tbody>
          ${sumRow('عدد فواتير البيع', q(sales.length))}
          ${sumRow('عدد القطع المباعة', q(pieces))}
          ${sumRow('متوسط قيمة الفاتورة', m(avg))}
          ${sumRow('عدد سندات المرتجع', q(refunds.length))}
          ${sumRow('نسبة المرتجعات من المبيعات', pct(refunded, net))}
          ${o.ledger ? sumRow('رصيد الصندوق الحالي', m(o.ledger.balance), 'strong') : ''}
        </tbody>
      </table>
    </div>`;

  /* ---------------- 2. invoices, grouped by day ---------------- */
  const days = new Map();
  for (const s of sales) {
    const k = dayKey(s.timestamp);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(s);
  }
  let rowNo = 0;
  let invBody = '';
  for (const [k, list] of days) {
    const d = new Date(`${k}T12:00:00`);
    invBody += `<tr class="group"><td colspan="10">${DAYS[d.getDay()]} ${dDate(d)}</td></tr>`;
    let dSub = 0, dDisc = 0, dNet = 0, dCost = 0, dQty = 0;
    for (const s of list) {
      const items = s.items || [];
      const sub = Number(s.subtotal ?? items.reduce((t, it) => t + lineRevenue(it), 0)) || 0;
      const c = Number(s.costTotal ?? items.reduce((t, it) => t + lineCost(it), 0)) || 0;
      const qty = items.reduce((t, it) => t + (Number(it.qty) || 0), 0);
      dSub += sub; dDisc += Number(s.discount) || 0; dNet += Number(s.total) || 0; dCost += c; dQty += qty;
      invBody += `<tr>
        <td class="c">${++rowNo}</td>
        <td class="c">${esc(s.receiptNo || '—')}</td>
        <td class="c">${dTime(s.timestamp)}</td>
        <td class="c">${q(items.length)}</td>
        <td class="c">${q(qty)}</td>
        <td class="n">${m(sub)}</td>
        <td class="n">${Number(s.discount) ? m(s.discount) : '—'}</td>
        <td class="n b">${m(s.total)}</td>
        <td class="n">${m((Number(s.total) || 0) - c)}</td>
        <td class="c">${esc(PAY[s.paymentMethod] || s.paymentMethod || '—')}</td>
      </tr>`;
    }
    invBody += `<tr class="sub"><td colspan="4">مجموع اليوم</td><td class="c">${q(dQty)}</td><td class="n">${m(dSub)}</td><td class="n">${m(dDisc)}</td><td class="n">${m(dNet)}</td><td class="n">${m(dNet - dCost)}</td><td></td></tr>`;
  }
  const invoices = sales.length
    ? `<table class="grid">
        <thead><tr><th>م</th><th>رقم الفاتورة</th><th>الوقت</th><th>البنود</th><th>القطع</th><th>الإجمالي</th><th>الخصم</th><th>الصافي</th><th>الربح</th><th>الدفع</th></tr></thead>
        <tbody>${invBody}</tbody>
        <tfoot><tr><td colspan="4">الإجمالي العام</td><td class="c">${q(pieces)}</td><td class="n">${m(gross)}</td><td class="n">${m(discount)}</td><td class="n">${m(net)}</td><td class="n">${m(net - cost)}</td><td></td></tr></tfoot>
      </table>`
    : '<p class="none">لا توجد فواتير بيع في هذه الفترة.</p>';

  /* ---------------- 3. items sold ---------------- */
  const items = new Map();
  for (const s of sales) {
    for (const it of s.items || []) {
      const key = `${it.productId || it.name}|${it.size || ''}|${it.color || ''}`;
      const row = items.get(key) || { name: `${it.name || '—'}${variantLabel(it)}`, cat: byId.get(it.productId)?.category || '—', qty: 0, rev: 0, cost: 0 };
      row.qty += Number(it.qty) || 0;
      row.rev += lineRevenue(it);
      row.cost += lineCost(it);
      items.set(key, row);
    }
  }
  const itemRows = [...items.values()].sort((a, b) => b.rev - a.rev);
  const itRev = itemRows.reduce((t, r) => t + r.rev, 0);
  const itCost = itemRows.reduce((t, r) => t + r.cost, 0);
  const itemsTable = itemRows.length
    ? `<table class="grid">
        <thead><tr><th>م</th><th>الصنف</th><th>التصنيف</th><th>الكمية</th><th>متوسط السعر</th><th>المبيعات</th><th>التكلفة</th><th>الربح</th><th>الهامش</th></tr></thead>
        <tbody>${itemRows
          .map(
            (r, i) => `<tr><td class="c">${i + 1}</td><td>${esc(r.name)}</td><td>${esc(r.cat)}</td><td class="c">${q(r.qty)}</td><td class="n">${m(r.qty ? r.rev / r.qty : 0)}</td><td class="n">${m(r.rev)}</td><td class="n">${m(r.cost)}</td><td class="n b">${m(r.rev - r.cost)}</td><td class="c">${pct(r.rev - r.cost, r.rev)}</td></tr>`
          )
          .join('')}</tbody>
        <tfoot><tr><td colspan="3">الإجمالي</td><td class="c">${q(pieces)}</td><td></td><td class="n">${m(itRev)}</td><td class="n">${m(itCost)}</td><td class="n">${m(itRev - itCost)}</td><td class="c">${pct(itRev - itCost, itRev)}</td></tr></tfoot>
      </table>`
    : '<p class="none">لا توجد أصناف مباعة في هذه الفترة.</p>';

  /* ---------------- 4. by category / by payment ---------------- */
  const cats = new Map();
  for (const r of itemRows) {
    const c = cats.get(r.cat) || { qty: 0, rev: 0 };
    c.qty += r.qty;
    c.rev += r.rev;
    cats.set(r.cat, c);
  }
  const pays = new Map();
  for (const s of sales) {
    const k = PAY[s.paymentMethod] || s.paymentMethod || '—';
    const p = pays.get(k) || { n: 0, v: 0 };
    p.n += 1;
    p.v += Number(s.total) || 0;
    pays.set(k, p);
  }
  const breakdown = sales.length
    ? `<div class="two">
        <table class="grid">
          <thead><tr><th>التصنيف</th><th>القطع</th><th>المبيعات</th><th>النسبة</th></tr></thead>
          <tbody>${[...cats.entries()].sort((a, b) => b[1].rev - a[1].rev).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="c">${q(v.qty)}</td><td class="n">${m(v.rev)}</td><td class="c">${pct(v.rev, itRev)}</td></tr>`).join('')}</tbody>
          <tfoot><tr><td>الإجمالي</td><td class="c">${q(pieces)}</td><td class="n">${m(itRev)}</td><td class="c">100%</td></tr></tfoot>
        </table>
        <table class="grid">
          <thead><tr><th>طريقة الدفع</th><th>الفواتير</th><th>المبلغ</th><th>النسبة</th></tr></thead>
          <tbody>${[...pays.entries()].map(([k, v]) => `<tr><td>${esc(k)}</td><td class="c">${q(v.n)}</td><td class="n">${m(v.v)}</td><td class="c">${pct(v.v, net)}</td></tr>`).join('')}</tbody>
          <tfoot><tr><td>الإجمالي</td><td class="c">${q(sales.length)}</td><td class="n">${m(net)}</td><td class="c">100%</td></tr></tfoot>
        </table>
      </div>`
    : '';

  /* ---------------- 5. returns ---------------- */
  let retBody = '';
  let retQty = 0;
  refunds.forEach((r, i) => {
    const its = r.items || [];
    const qty = its.reduce((t, it) => t + (Number(it.qty) || 0), 0);
    retQty += qty;
    retBody += `<tr><td class="c">${i + 1}</td><td class="c">${esc(r.originalReceiptNo || '—')}</td><td class="c">${dDate(r.refundDate)} ${dTime(r.refundDate)}</td><td>${its.map((it) => esc(`${it.name}${variantLabel(it)} ×${q(it.qty)}`)).join('، ')}</td><td class="c">${q(qty)}</td><td class="n b">${m(r.totalRefunded)}</td><td>${esc(r.reason || '—')}</td></tr>`;
  });
  const returns = refunds.length
    ? `<table class="grid">
        <thead><tr><th>م</th><th>الفاتورة الأصلية</th><th>التاريخ</th><th>الأصناف</th><th>القطع</th><th>المبلغ</th><th>السبب</th></tr></thead>
        <tbody>${retBody}</tbody>
        <tfoot><tr><td colspan="4">الإجمالي</td><td class="c">${q(retQty)}</td><td class="n">${m(refunded)}</td><td></td></tr></tfoot>
      </table>`
    : '<p class="none">لا توجد مرتجعات في هذه الفترة.</p>';

  /* ---------------- 6. stock ---------------- */
  const threshold = Number(settings.lowStockThreshold) || 5;
  const stockRows = products
    .map((p) => ({ p, ...stockLine(p) }))
    .sort((a, b) => String(a.p.category || '').localeCompare(String(b.p.category || ''), 'ar') || String(a.p.name).localeCompare(String(b.p.name), 'ar'));
  let stQty = 0, stCost = 0, stRetail = 0;
  const stockBody = stockRows
    .map((r, i) => {
      stQty += r.qty; stCost += r.cost; stRetail += r.retail;
      const state = r.qty === 0 ? 'نفد' : r.qty <= threshold ? 'منخفض' : 'متوفر';
      return `<tr class="${r.qty === 0 ? 'out' : r.qty <= threshold ? 'low' : ''}"><td class="c">${i + 1}</td><td>${esc(r.p.name)}</td><td>${esc(r.p.category || '—')}</td><td class="c">${q(r.qty)}</td><td class="n">${m(r.qty ? r.cost / r.qty : r.p.costPrice)}</td><td class="n">${m(r.p.price)}</td><td class="n">${m(r.cost)}</td><td class="n">${m(r.retail)}</td><td class="c">${state}</td></tr>`;
    })
    .join('');
  const stock = stockRows.length
    ? `<table class="grid">
        <thead><tr><th>م</th><th>الصنف</th><th>التصنيف</th><th>الكمية</th><th>متوسط التكلفة</th><th>سعر البيع</th><th>القيمة بالتكلفة</th><th>القيمة بسعر البيع</th><th>الحالة</th></tr></thead>
        <tbody>${stockBody}</tbody>
        <tfoot><tr><td colspan="3">الإجمالي</td><td class="c">${q(stQty)}</td><td></td><td></td><td class="n">${m(stCost)}</td><td class="n">${m(stRetail)}</td><td></td></tr></tfoot>
      </table>`
    : '<p class="none">لا توجد أصناف في المخزون.</p>';

  /* ---------------- document ---------------- */
  const period = `${dDate(o.from)} — ${dDate(o.to)}`;
  const reportNo = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const title = `تقرير المبيعات والأرباح — ${store}`;

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} (${esc(period)})</title>
<style>
  @page { size: A4; margin: 14mm 11mm 16mm;
    @bottom-center { content: "صفحة " counter(page) " من " counter(pages); font: 9px Tahoma, Arial, sans-serif; color: #555; }
    @bottom-right { content: "${esc(store).replace(/"/g, '')}"; font: 9px Tahoma, Arial, sans-serif; color: #777; }
  }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; background: #fff; color: #111; font: 10.5px/1.45 Tahoma, "Segoe UI", Arial, sans-serif; }
  .doc { max-width: 190mm; margin: 0 auto; padding: 8px; }

  .head { display: grid; grid-template-columns: 1fr auto 1fr; align-items: start; gap: 10px; border-bottom: 2px solid #111; padding-bottom: 8px; }
  .org b { display: block; font-size: 16px; }
  .org span { display: block; color: #444; }
  .stamp { justify-self: end; text-align: left; font-size: 9.5px; color: #333; }
  .stamp table { border-collapse: collapse; }
  .stamp td { padding: 1px 4px; }
  .stamp td:first-child { color: #666; }
  .title { text-align: center; }
  .title h1 { margin: 0; font-size: 15px; padding: 5px 16px; border: 1.5px solid #111; border-radius: 3px; display: inline-block; letter-spacing: .2px; }
  .title p { margin: 5px 0 0; font-size: 10.5px; }

  h2 { font-size: 11.5px; margin: 16px 0 6px; padding: 3px 8px; background: #e9e9e9; border-right: 4px solid #111; }
  .grid { width: 100%; border-collapse: collapse; }
  .grid th, .grid td { border: 1px solid #9a9a9a; padding: 3px 5px; vertical-align: middle; }
  .grid thead th { background: #d9d9d9; font-weight: 700; text-align: center; white-space: nowrap; }
  .grid tbody tr:nth-child(even) td { background: #f7f7f7; }
  .grid tfoot td { background: #d9d9d9; font-weight: 700; }
  .grid tr.group td { background: #efefef !important; font-weight: 700; }
  .grid tr.sub td { background: #fbfbfb !important; font-weight: 700; border-top: 1.5px solid #555; }
  .grid tr.low td { color: #8a4b00; }
  .grid tr.out td { color: #a00; }
  .kv th { text-align: right; font-weight: 400; background: #fafafa; width: 62%; }
  .kv tr.strong th, .kv tr.strong td { font-weight: 700; }
  .kv tr.total th, .kv tr.total td { background: #d9d9d9; }
  .n { text-align: left; direction: ltr; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .c { text-align: center; white-space: nowrap; }
  .b { font-weight: 700; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; align-items: start; }
  .none { margin: 0; padding: 8px; border: 1px dashed #aaa; text-align: center; color: #555; }
  .note { font-size: 9px; color: #555; margin: 4px 0 0; }

  .sign { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; margin-top: 30px; text-align: center; }
  .sign div { border-top: 1px solid #111; padding-top: 4px; }
  .end { margin-top: 14px; text-align: center; font-size: 9px; color: #666; }

  thead { display: table-header-group; }
  tfoot { display: table-row-group; }
  tr { break-inside: avoid; }
  h2 { break-after: avoid; }

  .bar { position: sticky; top: 0; display: flex; gap: 8px; justify-content: center; padding: 10px; background: #111; }
  .bar button { font: 700 14px Tahoma, Arial, sans-serif; padding: 10px 22px; border: 0; border-radius: 8px; background: #e8102e; color: #fff; }
  .bar button.alt { background: #444; }
  @media print { .bar { display: none; } .doc { padding: 0; max-width: none; } }
</style>
</head>
<body>
<div class="bar"><button type="button" onclick="window.print()">طباعة / حفظ PDF</button><button type="button" class="alt" onclick="window.close()">إغلاق</button></div>
<div class="doc">
  <header class="head">
    <div class="org">
      <b>${esc(store)}</b>
      ${settings.ownerName ? `<span>${esc(settings.ownerName)}</span>` : ''}
      ${settings.phone ? `<span dir="ltr" style="text-align:right">${esc(settings.phone)}</span>` : ''}
    </div>
    <div class="title">
      <h1>تقرير المبيعات والأرباح</h1>
      <p>من تاريخ <b>${dDate(o.from)}</b> إلى تاريخ <b>${dDate(o.to)}</b></p>
    </div>
    <div class="stamp">
      <table>
        <tr><td>رقم التقرير</td><td dir="ltr">${reportNo}</td></tr>
        <tr><td>تاريخ الطباعة</td><td>${dDate(now)}</td></tr>
        <tr><td>وقت الطباعة</td><td>${dTime(now)}</td></tr>
        <tr><td>العملة</td><td>${esc(curLabel)}</td></tr>
      </table>
    </div>
  </header>

  <h2>أولاً: الملخص</h2>
  ${summary}

  <h2>ثانياً: كشف فواتير المبيعات</h2>
  ${invoices}

  <h2>ثالثاً: الأصناف المباعة</h2>
  ${itemsTable}

  ${breakdown ? `<h2>رابعاً: توزيع المبيعات</h2>${breakdown}` : ''}

  <h2>${breakdown ? 'خامساً' : 'رابعاً'}: المرتجعات</h2>
  ${returns}

  <h2>${breakdown ? 'سادساً' : 'خامساً'}: جرد المخزون الحالي</h2>
  ${stock}
  <p class="note">الكميات كما هي لحظة الطباعة. حد التنبيه: ${q(threshold)} قطع.</p>

  <div class="sign"><div>المحاسب</div><div>أمين المخزن</div><div>المدير</div></div>
  <div class="end">${esc(store)} · طُبع من Store Hub بتاريخ ${dDate(now)} الساعة ${dTime(now)}</div>
</div>
</body>
</html>`;
}
