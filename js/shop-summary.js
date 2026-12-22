/**
 * The figures that prove a cloud copy matches the shop it came from.
 *
 * Used on both sides: the device sums what it is about to send, the server
 * (server/src/shop-store.js) sums what it received, and an upload only becomes
 * the live copy when the two are equal. One definition, so the two sums cannot
 * drift apart. No imports, so it runs in the browser, the Worker and Node.
 */

/** Stores saved to the owner's account, and nothing else. */
export const CLOUD_STORES = Object.freeze([
  'products',
  'sales',
  'purchases',
  'suppliers',
  'supplierInvoices',
  'supplierPayments',
  'settings',
  'stockBatches',
  'refunds',
]);

const agorot = (value) => Math.round((Number(value) || 0) * 100);
const pieces = (value) => Math.round(Number(value) || 0);

/** @returns {{add: (store: string, record: object) => void, result: () => object}} */
export function createSummary() {
  const counts = Object.fromEntries(CLOUD_STORES.map((name) => [name, 0]));
  const totals = { salesAgorot: 0, refundsAgorot: 0, pieces: 0, lotPieces: 0 };
  return {
    add(store, record) {
      counts[store] += 1;
      if (store === 'sales') totals.salesAgorot += agorot(record.total);
      else if (store === 'refunds') totals.refundsAgorot += agorot(record.totalRefunded);
      else if (store === 'products') {
        for (const v of record.variants || []) totals.pieces += pieces(v.quantity);
      } else if (store === 'stockBatches') totals.lotPieces += pieces(record.quantity);
    },
    result: () => ({ counts, totals }),
  };
}

/** @returns {boolean} true when every count and every total is the same. */
export function sameSummary(a, b) {
  if (!a?.counts || !b?.counts || !a.totals || !b.totals) return false;
  return (
    CLOUD_STORES.every((name) => Number(a.counts[name]) === Number(b.counts[name])) &&
    ['salesAgorot', 'refundsAgorot', 'pieces', 'lotPieces'].every(
      (name) => Number(a.totals[name]) === Number(b.totals[name]),
    )
  );
}
