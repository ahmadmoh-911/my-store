/**
 * What a return may and may not do, and what an invoice edit keeps.
 */
import { createFakeIndexedDB } from './fake-indexeddb.mjs';

globalThis.indexedDB = createFakeIndexedDB();
const db = await import('../js/db.js');
const cart = await import('../js/cart-store.js');

let passed = 0;
let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else { failed++; console.log(`❌ ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
}
async function refused(name, fn) {
  let threw = false;
  try { await fn(); } catch (err) { threw = Boolean(err?.message); }
  check(name, threw, true);
}
async function shop(quantity = 10) {
  for (const name of Object.values(db.STORES)) await db.clearStore(name);
  await db.saveProduct({ id: 'p', name: 'قميص', price: 100, costPrice: 40, variants: [{ size: 'M', color: '', quantity }] });
}
const sell = (qty, extra = {}) =>
  db.createSale({ items: [{ productId: 'p', name: 'قميص', size: 'M', color: '', qty, price: 100, costPrice: 40 }], ...extra });
const stock = async () => (await db.get(db.STORES.products, 'p')).variants[0].quantity;
let k = 0;
const back = (sale, qty) =>
  db.refundSale(sale.id, { idempotencyKey: `k${k++}`, ...(qty ? { items: [{ productId: 'p', size: 'M', color: '', qty }] } : {}) });

// A whole return cannot be made twice.
await shop();
let sale = await sell(3);
check('stock after the sale', await stock(), 7);
check('a full return gives back the total', (await back(sale)).refund.totalRefunded, 300);
check('stock is whole again', await stock(), 10);
await refused('a second full return is refused', () => back(sale));
await refused('a partial return after a full one is refused', () => back(sale, 1));
check('stock did not move', await stock(), 10);

// Part, then the rest.
await shop();
sale = await sell(3);
await back(sale, 1);
await refused('more than what is left is refused', () => back(sale, 3));
check('"return everything" takes only what is left', (await back(sale)).refund.totalRefunded, 200);
check('stock after both', await stock(), 10);

// A discount is shared: the customer gets back what they paid, not the tag price.
await shop();
sale = await sell(3, { discountType: 'fixed', discountValue: 50 });
check('the discounted total', sale.total, 250);
const parts = [];
for (let i = 0; i < 3; i++) parts.push((await back(sale, 1)).refund.totalRefunded);
check('piece by piece adds up to exactly what was paid', Math.round(parts.reduce((a, b) => a + b, 0) * 100) / 100, 250);
check('one piece of it', parts[0], 83.33);

// The same tap twice is one return.
await shop();
sale = await sell(2);
const one = { idempotencyKey: 'same', items: [{ productId: 'p', size: 'M', color: '', qty: 1 }] };
await db.refundSale(sale.id, one);
await db.refundSale(sale.id, one);
check('a repeated tap returns once', await stock(), 9);
check('and records once', (await db.listRefundsOf(sale.id)).length, 1);

// Editing.
await refused('an invoice with a return on it cannot be edited', () => db.updateSale(sale.id, { items: sale.items }));
await shop();
sale = await sell(2);
let saved = await db.updateSale(sale.id, { items: [{ ...sale.items[0], price: 80, priceManual: true }] });
check('a typed price is kept', (await db.get(db.STORES.sales, sale.id)).total, 160);
saved = await db.get(db.STORES.sales, sale.id);
await db.updateSale(sale.id, { items: saved.items, paymentMethod: 'card' });
saved = await db.get(db.STORES.sales, sale.id);
check('changing only the payment keeps the price', [saved.total, saved.paymentMethod], [160, 'card']);
check('and the stock', await stock(), 8);

// The basket can take everything on the shelf.
cart.clearCart();
const line = { key: 'p|M|', productId: 'p', name: 'قميص', size: 'M', color: '', price: 100, max: 4 };
const said = [];
for (let i = 0; i < 5; i++) said.push(cart.addLine(line));
check('four on the shelf, four in the basket', said, ['added', 'bumped', 'bumped', 'bumped', 'full']);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
