/**
 * Saves the shop to the owner's account.
 *
 * Selling never waits for any of this. A sale is finished when IndexedDB has it;
 * this module sends what changed afterwards, a few seconds later when there is
 * internet, or whenever it comes back.
 *
 *   phase 'full'  send the whole shop, compare totals with the server, go live
 *   phase 'live'  send the records that were marked as changed
 *
 * One device at a time writes to an account. Pictures stay on the device.
 */
import { getInstallId } from './identity-store.js';
import { exportAll, importAll, onShopWrite } from './db.js';
import { buildBackupEnvelope, prepareRestore, applyRestore } from './backup.js';
import { createSummary, sameSummary } from './shop-summary.js';
import { cloudClient, CloudError } from './cloud-client.js';
import {
  readCloudState, saveCloudState, settleWipe, takeSnapshot, takeBatch, settleBatch,
} from './cloud-outbox.js';

const BATCH_RECORDS = 200;
const BATCH_CHARS = 400_000;
const AFTER_WRITE_MS = 3000;
const RETRY_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000];
const LOCK = 'storehub-cloud-save';

/**
 * Reasons that switch saving off until the owner chooses again. Everything else
 * (no internet, signed out, signed in with another account, no licence) only
 * waits: the marks stay, and saving goes on once it is sorted out.
 */
const STOPPERS = new Set(['OTHER_DEVICE', 'REMOVED']);

let client = cloudClient;
let running = null;
let timer = null;
let failures = 0;
let lastError = null;
const listeners = new Set();

/** Tests replace the network with a server object. */
export function setCloudClientForTesting(next) {
  client = next;
}

/** @param {() => void} fn called whenever the saving state may have changed */
export function onCloudChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const announce = () => listeners.forEach((fn) => fn());

/** Splits changes so that no request is too large. */
export function splitChanges(changes) {
  const batches = [];
  let batch = [];
  let chars = 0;
  for (const change of changes) {
    const size = JSON.stringify(change).length;
    if (batch.length && (batch.length >= BATCH_RECORDS || chars + size > BATCH_CHARS)) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(change);
    chars += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function sendEverything(device, state) {
  const { gen } = await client.begin({ device, replace: state.replace }, state.account);
  const all = await takeSnapshot();
  const summary = createSummary();
  for (const change of all) summary.add(change.store, change.record);

  let { pushNo } = state;
  for (const changes of splitChanges(all)) {
    pushNo += 1;
    await client.push({ device, gen, pushNo, changes }, state.account);
  }
  const result = await client.commit({ device, gen, summary: summary.result() }, state.account);
  if (!result.committed) throw new CloudError('MISMATCH');
  await saveCloudState({ phase: 'live', gen, pushNo, replace: false, savedAt: result.savedAt });
}

async function sendChanges(device, state) {
  for (;;) {
    const batch = await takeBatch(BATCH_RECORDS);
    if (!batch) return;
    // Usually one request. Several only when the records are unusually large,
    // and then the later ones need numbers of their own.
    const parts = splitChanges(batch.changes);
    let { pushNo } = batch;
    let savedAt = null;
    for (const [i, changes] of parts.entries()) {
      if (i > 0) {
        pushNo += 1;
        await saveCloudState({ pushNo });
      }
      const answer = await client.push({ device, gen: state.gen, pushNo, changes }, state.account);
      // Another tab sent something newer first: leave the marks and go again.
      if (!answer.applied) throw new CloudError('RETRY');
      savedAt = answer.savedAt;
    }
    await settleBatch(batch.marks, savedAt);
    announce();
  }
}

async function saveOnce() {
  let state = await readCloudState();
  if (state.wiped) {
    await settleWipe();
    state = await readCloudState();
  }
  if (!state.on) return;
  const device = await getInstallId();
  if (state.phase === 'full' || state.reset) {
    await sendEverything(device, state);
    state = await readCloudState();
  }
  await sendChanges(device, state);
}

/** One tab saves at a time; the others leave it to that one. */
async function withLock(fn) {
  if (!globalThis.navigator?.locks) return fn();
  return navigator.locks.request(LOCK, { ifAvailable: true }, (lock) => {
    if (!lock) throw new CloudError('RETRY');
    return fn();
  });
}

/**
 * Saves whatever is waiting. Never throws: the outcome is in `cloudStatus()`.
 * @returns {Promise<void>}
 */
export function saveNow() {
  if (running) return running;
  clearTimeout(timer);
  timer = null;
  running = (async () => {
    try {
      await withLock(saveOnce);
      failures = 0;
      lastError = null;
      // A write that landed as this run was finishing.
      const left = await readCloudState();
      if (left.on && (left.pending || left.reset || left.wiped)) schedule(AFTER_WRITE_MS);
    } catch (err) {
      const code = err instanceof CloudError ? err.code : 'DEVICE_ERROR';
      if (code === 'DEVICE_ERROR') console.error('[cloud] saving failed', err);
      lastError = code;
      if (STOPPERS.has(code)) {
        await saveCloudState({ on: false, phase: 'full', gen: null, stopped: code });
      } else {
        if (code === 'GEN_GONE') await saveCloudState({ phase: 'full', gen: null });
        schedule(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]);
        failures += 1;
      }
    }
  })().finally(() => {
    running = null;
    announce();
  });
  return running;
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(() => { timer = null; saveNow(); }, ms);
  timer.unref?.();
}

/** What the settings screen shows. Reads this device only, no network. */
export async function cloudStatus() {
  const { on, savedAt, stopped, pending, reset, phase, account } = await readCloudState();
  return { on, savedAt, stopped, account, pending, uploading: on && (reset || phase === 'full'), saving: Boolean(running), error: lastError };
}

/** What the account holds, straight from the server. */
export const cloudCopy = () => client.status();

/**
 * Switches saving on and sends the first full copy.
 *
 * @param {{account: string, replace?: boolean}} options  `replace` only after the
 *   owner was asked: it puts this device's shop in place of the saved one
 * @returns {Promise<void>}
 */
export async function startSaving({ account, replace = false }) {
  if (running) await running;
  await settleWipe();
  await saveCloudState({ on: true, phase: 'full', gen: null, account, replace, stopped: null });
  failures = 0;
  await saveNow();
}

export async function stopSaving() {
  if (running) await running;
  await saveCloudState({ on: false, phase: 'full', gen: null, stopped: null });
  clearTimeout(timer);
  lastError = null;
  announce();
}

/** Deletes the saved copy from the account. The shop on this device stays. */
export async function deleteCopy(account) {
  await stopSaving();
  await client.remove(account);
}

/** Downloads the whole saved copy, checked against the server's own totals. */
async function download(account) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const stores = {};
    const summary = createSummary();
    let after;
    let first = null;
    let steady = true;
    do {
      const page = await client.pull({ after }, account);
      first = first || page;
      if (page.version !== first.version) {
        steady = false;
        break;
      }
      for (const { store, record } of page.rows) {
        (stores[store] ||= []).push(record);
        summary.add(store, record);
      }
      after = page.next;
    } while (after);
    if (steady && sameSummary(summary.result(), first.summary)) return stores;
  }
  throw new CloudError('MISMATCH');
}

/**
 * Puts the saved shop on this device and goes on saving from here.
 *
 * Everything is downloaded and checked first; then one transaction replaces the
 * device's data, so losing the internet half-way changes nothing. Pictures that
 * are already on the device stay.
 *
 * @param {{account: string}} options
 * @returns {Promise<object>} how many records of each kind were loaded
 */
export async function loadCopy({ account }) {
  if (running) await running;
  const stores = await download(account);
  const envelope = buildBackupEnvelope({ ...stores, settings: stores.settings?.[0] });
  const prepared = prepareRestore(envelope);
  if (!prepared.ok) throw new CloudError('MISMATCH');
  await applyRestore({ exportAll, importAll }, prepared);
  await startSaving({ account, replace: true });
  return prepared.counts;
}

/** Hooks saving to the moments that matter. Called once, at boot. */
export function watchCloudSaving() {
  onShopWrite(() => {
    announce();
    if (!running && !timer) schedule(AFTER_WRITE_MS);
  });
  window.addEventListener('online', () => { failures = 0; saveNow(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') saveNow();
  });
  saveNow();
}
