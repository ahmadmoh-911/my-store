/**
 * How two devices' changes to one record are put together.
 *
 * A device remembers each shared record as it last agreed with the server (the
 * `base`). What it sends is the difference since then: quantities as movements
 * ("minus 1"), other fields only if they changed. The server adds movements up,
 * so two devices selling from one shelf both count, and a price changed on one
 * does not undo a name changed on the other.
 *
 * Pure functions with no imports, used by the device and by the server.
 */

/** Stores merged field by field. Every other record is written whole. */
export const MERGED_STORES = Object.freeze(['products', 'stockBatches', 'settings']);

const qty = (v) => Math.round(Number(v) || 0);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keyless = (store) => (store === 'products' ? ['id', 'variants'] : store === 'stockBatches' ? ['id', 'quantity'] : ['key']);

/** Variants by size and colour; a repeated pair keeps its own place. */
function byKey(variants) {
  const out = new Map();
  for (const v of variants || []) {
    let key = `${v.size || ''}|${v.color || ''}`;
    while (out.has(key)) key += '#';
    out.set(key, v);
  }
  return out;
}
const details = ({ quantity, ...rest }) => rest;

/**
 * @returns {object|null} what changed from `base` to `now`; null when nothing did
 */
export function diffRecord(store, base, now) {
  const skip = keyless(store);
  const set = {};
  const drop = [];
  for (const [field, value] of Object.entries(now)) {
    if (!skip.includes(field) && value !== undefined && !same(value, base[field])) set[field] = value;
  }
  for (const field of Object.keys(base)) {
    if (!skip.includes(field) && base[field] !== undefined && now[field] === undefined) drop.push(field);
  }
  const patch = {};
  if (Object.keys(set).length) patch.set = set;
  if (drop.length) patch.drop = drop;

  if (store === 'stockBatches') {
    const by = qty(now.quantity) - qty(base.quantity);
    if (by) patch.by = by;
  }
  if (store === 'products') {
    const before = byKey(base.variants);
    const after = byKey(now.variants);
    const variants = [];
    for (const [key, v] of after) {
      const old = before.get(key);
      const by = qty(v.quantity) - qty(old?.quantity);
      if (!old) variants.push({ key, by, as: details(v) });
      else if (by || !same(details(v), details(old))) {
        variants.push({ key, by, ...(same(details(v), details(old)) ? {} : { as: details(v) }) });
      }
    }
    for (const [key, v] of before) if (!after.has(key)) variants.push({ key, by: -qty(v.quantity), gone: true });
    if (variants.length) patch.variants = variants;
  }
  return Object.keys(patch).length ? patch : null;
}

/** Applies a patch. Quantities may come out negative; the caller decides what that means. */
export function patchRecord(store, record, patch) {
  if (!patch) return { ...record };
  const out = { ...record, ...patch.set };
  for (const field of patch.drop || []) delete out[field];
  if (store === 'stockBatches') out.quantity = qty(record.quantity) + qty(patch.by);
  if (store === 'products') {
    const variants = byKey(record.variants);
    for (const { key, by, as, gone } of patch.variants || []) {
      const old = variants.get(key);
      const left = qty(old?.quantity) + qty(by);
      // Removed here, but another device has pieces in it: it stays.
      if (gone && left <= 0) variants.delete(key);
      else if (old || as) variants.set(key, { ...old, ...as, quantity: left });
    }
    out.variants = [...variants.values()];
  }
  return out;
}

/**
 * The device's record after hearing from the server: the server's version plus
 * whatever this device has done since and not sent yet.
 *
 * A shelf cannot show less than zero, so a negative result is shown as zero. The
 * returned base is lowered by the same amount, which keeps the unsent movement
 * exact: `diffRecord(base, record)` is still what this device did.
 *
 * @returns {{record: object, base: object, pending: boolean}}
 */
export function rebaseRecord(store, { base, local, server }) {
  const patch = base && local ? diffRecord(store, base, local) : null;
  if (!patch) return { record: server, base: server, pending: false };
  const record = patchRecord(store, server, patch);
  let nextBase = server;
  if (store === 'stockBatches' && record.quantity < 0) {
    nextBase = { ...server, quantity: qty(server.quantity) - record.quantity };
    record.quantity = 0;
  }
  if (store === 'products') {
    const lifts = new Map();
    for (const [key, v] of byKey(record.variants)) if (v.quantity < 0) lifts.set(key, -v.quantity);
    if (lifts.size) {
      record.variants = record.variants.map((v) => (v.quantity < 0 ? { ...v, quantity: 0 } : v));
      nextBase = {
        ...server,
        variants: [...byKey(server.variants)].map(([key, v]) => (lifts.has(key) ? { ...v, quantity: qty(v.quantity) + lifts.get(key) } : v)),
      };
    }
  }
  return { record, base: nextBase, pending: true };
}
