/**
 * js/report-pdf.js — the printed sales report.
 * Run: node tests/report-pdf.test.mjs
 */
const { buildReportHTML } = await import(new URL('../js/report-pdf.js', import.meta.url).href);

let passed = 0;
let failed = 0;
const ok = (label, cond) => {
  if (cond) passed++;
  else { failed++; console.log(`  FAIL  ${label}`); }
};

const sale = (no, ts, items, extra = {}) => ({
  receiptNo: no,
  timestamp: ts,
  items,
  subtotal: items.reduce((t, i) => t + i.qty * i.price, 0),
  discount: 0,
  total: items.reduce((t, i) => t + i.qty * i.price, 0),
  costTotal: items.reduce((t, i) => t + i.qty * i.costPrice, 0),
  paymentMethod: 'cash',
  ...extra,
});

const products = [
  { id: 'p1', name: 'قميص <كتان>', category: 'قمصان', price: 100, costPrice: 40, variants: [{ size: 'M', color: 'أسود', quantity: 3, costPrice: 40 }] },
  { id: 'p2', name: 'بنطال', category: 'بناطيل', price: 200, costPrice: 90, variants: [{ size: '32', color: '—', quantity: 0, costPrice: 90 }] },
];
const sales = [
  sale('A-1', '2026-12-01T10:00:00', [{ productId: 'p1', name: 'قميص <كتان>', size: 'M', color: 'أسود', qty: 2, price: 100, costPrice: 40 }]),
  sale('A-2', '2026-12-01T15:00:00', [{ productId: 'p2', name: 'بنطال', size: '32', color: '—', qty: 1, price: 200, costPrice: 90 }], { discount: 20, total: 180, paymentMethod: 'card' }),
  sale('A-3', '2026-12-02T11:00:00', [{ productId: 'p1', name: 'قميص <كتان>', size: 'M', color: 'أسود', qty: 1, price: 100, costPrice: 40 }]),
];
const refunds = [{ originalReceiptNo: 'A-1', refundDate: '2026-12-02T12:00:00', items: [{ name: 'قميص', qty: 1, price: 100 }], totalRefunded: 100, costTotalRefunded: 40, reason: 'مقاس' }];

const html = buildReportHTML({
  sales, refunds, products,
  settings: { storeName: 'محل <النور>', phone: '0599', currency: 'ILS', lowStockThreshold: 5 },
  from: new Date('2026-12-01T00:00:00'), to: new Date('2026-12-02T23:59:59'),
  now: new Date('2026-12-03T09:30:00'),
  ledger: { balance: 1234.5 },
});

ok('is a full document', html.startsWith('<!doctype html>') && html.includes('</html>'));
ok('title and period', html.includes('تقرير المبيعات والأرباح') && html.includes('01/12/2026') && html.includes('02/12/2026'));
ok('store name is escaped', html.includes('محل &lt;النور&gt;') && !html.includes('محل <النور>'));
ok('product name is escaped', html.includes('قميص &lt;كتان&gt;') && !html.includes('قميص <كتان>'));
ok('gross before discount = 500', html.includes('500.00'));
ok('net invoices = 480', html.includes('480.00'));
ok('net sales after refunds = 380', html.includes('380.00'));
ok('gross profit = 380 - (210 - 40) = 210', html.includes('<td class="n">210.00</td>'));
ok('two day groups with subtotals', (html.match(/مجموع اليوم/g) || []).length === 2);
ok('grand total row', html.includes('الإجمالي العام'));
ok('card payment listed', html.includes('بطاقة'));
ok('refund listed with reason', html.includes('مقاس') && html.includes('A-1'));
ok('out-of-stock row marked', html.includes('class="out"') && html.includes('نفد'));
ok('low-stock row marked', html.includes('class="low"') && html.includes('منخفض'));
ok('cash position shown', html.includes('1,234.50'));
ok('page numbers', html.includes('counter(page)') && html.includes('counter(pages)'));
ok('print button hidden on paper', html.includes('@media print { .bar { display: none; }'));

const empty = buildReportHTML({ sales: [], refunds: [], products: [], settings: {}, from: new Date(), to: new Date() });
ok('empty period still renders', empty.includes('لا توجد فواتير بيع في هذه الفترة'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
