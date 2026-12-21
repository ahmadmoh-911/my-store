/**
 * What is left on a supplier's bills after later payments, and what editing a
 * bill does with money already paid.
 */
import { createFakeIndexedDB } from './fake-indexeddb.mjs';

globalThis.indexedDB = createFakeIndexedDB();
const db = await import('../js/db.js');

let passed = 0;
let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else { failed++; console.log(`❌ ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
}

const s = { id: 's', openingBalance: 0 };
const bill = (id, total, day) => ({ id, supplierId: 's', total, date: `2026-01-0${day}` });
const pay = (amount, invoiceId) => ({ supplierId: 's', amount, invoiceId });
const left = (sup, bills, pays) => Object.fromEntries(db.supplierBillsLeft(sup, bills, pays));
const two = [bill('b', 100, 2), bill('a', 100, 1)];

check('own payment counts for its own bill', left(s, two, [pay(30, 'b')]), { a: 100, b: 70 });
check('money on account pays the oldest first', left(s, two, [pay(30, 'b'), pay(120)]), { a: 0, b: 50 });
check('the excess on one bill moves to the next', left(s, two, [pay(150, 'a')]), { a: 0, b: 50 });
check('the opening balance is settled first', left({ id: 's', openingBalance: 40 }, two, [pay(60)]), { a: 80, b: 100 });
check('never negative', left(s, two, [pay(500)]), { a: 0, b: 0 });
check('other suppliers are ignored', left(s, two, [{ supplierId: 'x', amount: 50 }]), { a: 100, b: 100 });

await db.saveSupplier({ id: 's', name: 'مورد', openingBalance: 0 });
const items = [{ name: 'قماش', qty: 1, price: 100 }];
const id = await db.createSupplierInvoice({ supplierId: 's', items, payStatus: 'partial', paid: 30 }).then((r) => r?.id ?? r);
await db.createSupplierPayment({ supplierId: 's', amount: 30, method: 'cash', invoiceId: id });
check('a bill is not covered twice by its own payment', await db.advanceAvailable('s', undefined), 0);
await db.createSupplierInvoice({ id, supplierId: 's', items: [{ name: 'قماش', qty: 1, price: 20 }], payStatus: 'partial', paid: 30 });
check('editing sees no credit of its own making', await db.advanceAvailable('s', id), 0);
check('a real surplus is still credit for the next bill', await db.advanceAvailable('s'), 10);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
