/**
 * Keeps the shop on the owner's account, shared by all of the shop's devices.
 *
 * Selling never waits for any of this. A sale is finished when IndexedDB has it;
 * this module sends what changed afterwards, a few seconds later when there is
 * internet, or whenever it comes back, and fetches what the other devices did.
 *
 *   phase 'full'  send the whole shop, compare totals with the server, go live
 *   phase 'join'  fetch the whole shop to this device
 *   phase 'live'  send what changed here, then take in what changed elsewhere
 *
 * Sending always comes before fetching, so nothing done here is overwritten by
 * an older picture of it. How two changes combine is in js/shop-merge.js.
 */
import { getInstallId } from './identity-store.js';
import { onShopWrite } from './db.js';
import { createSummary } from './shop-summary.js';
import { cloudClient, CloudError } from './cloud-client.js';
import {
  readCloudState, saveCloudState, settleWipe, takeSnapshot, adoptSnapshot, takeBatch, settleBatch, dropBatch, applyNews,
} from './cloud-outbox.js';

const PROTOCOL = 2;
const BATCH_RECORDS = 1000;
const BATCH_CHARS = 1_000_000;
const AFTER_WRITE_MS = 1500;
const RETRY_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** With the live line open this is only a safety net. */
const LOOK_EVERY_MS = 5 * 60_000;
/** A shop on one device only needs to hear, sooner or later, of a second one. */
const ALONE_LOOKS = 6;
const LOCK = 'storehub-cloud-save';

/**
 * Reasons that switch saving off until the owner chooses again. Everything else
 * (no internet, signed out, signed in with another account, no licence) only
 * waits: the marks stay, and saving goes on once it is sorted out.
 */
const STOPPERS = new Set(['COPY_EXISTS', 'DEVICE_REMOVED', 'REMOVED', 'TOO_MANY_DEVICES']);

let client = cloudClient;
let running = null;
let timer = null;
let failures = 0;
let again = false;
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

const newsListeners = new Set();
/** @param {() => void} fn called when another device's work has arrived here */
export function onCloudNews(fn) {
  newsListeners.add(fn);
}
const announceNews = () => newsListeners.forEach((fn) => fn());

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

const deviceName = () => (/Android|iPhone|iPad|Mobile/i.test(globalThis.navigator?.userAgent || '') ? 'تلفون' : 'كمبيوتر');

/** The parts of an answer every screen may want: who shares the shop, and notes. */
const heard = ({ devices, notes }) => ({ ...(devices ? { devices } : {}), ...(notes ? { notes } : {}) });

async function sendEverything(device, state) {
  // A device that already shares the shop (a restored file) replaces it without
  // being asked again; the restore itself asked.
  const replace = state.replace || state.gen !== null || state.cursor !== null;
  const { gen, letter, pushNo: used } = await client.begin({ v: PROTOCOL, device, name: deviceName(), replace, opened: state.opened }, state.account);
  await saveCloudState({ opened: gen });
  const all = await takeSnapshot();
  const summary = createSummary();
  for (const change of all) summary.add(change.store, change.record);

  let pushNo = Math.max(used, state.pushNo);
  for (const changes of splitChanges(all)) {
    pushNo += 1;
    await client.push({ v: PROTOCOL, device, gen, pushNo, changes }, state.account);
  }
  const result = await client.commit({ device, gen, summary: summary.result() }, state.account);
  if (!result.committed) throw new CloudError('MISMATCH');
  await adoptSnapshot(all, {
    gen, letter, pushNo, replace: false, savedAt: result.savedAt, cursor: { rev: result.rev }, ...heard(result),
  });
}

/** Fetches what changed after `cursor`, all pages, before anything is applied. */
async function fetchNews(device, { account, gen, cursor }) {
  const rows = [];
  let after = cursor;
  let asked = gen;
  let first = null;
  let page;
  do {
    page = await client.pull({ device, gen: asked, after }, account);
    first = first || page;
    // The whole shop was replaced between two pages: start over.
    if (page.gen !== first.gen) throw new CloudError('RETRY');
    rows.push(...page.rows);
    after = page.next;
    asked = page.gen;
  } while (page.more);
  return { rows, whole: first.whole, state: { gen: first.gen, cursor: page.next, savedAt: page.savedAt, ...heard(page) } };
}

/** Keeps what is on this device before another shop's copy takes its place. */
async function keepSafetyCopy() {
  const { buildBackupFile, saveSafetySnapshot, readAllStores } = await import('./data-transfer.js');
  const { products, sales } = await readAllStores();
  if (products.length || sales.length) await saveSafetySnapshot(await buildBackupFile());
}

async function joinShop(device, state) {
  const { gen, letter, pushNo } = await client.join({ v: PROTOCOL, device, name: deviceName() }, state.account);
  const news = await fetchNews(device, { account: state.account, gen, cursor: null });
  await keepSafetyCopy();
  await applyNews({
    ...news,
    discard: true,
    state: { ...news.state, letter, pushNo: Math.max(pushNo, state.pushNo), phase: 'live', replace: false },
  });
}

async function sendChanges(device, state) {
  for (;;) {
    const batch = await takeBatch();
    if (!batch) return;
    const { pushNo, gen, changes } = batch;
    let answer;
    try {
      answer = await client.push({ v: PROTOCOL, device, gen, pushNo, changes }, state.account);
    } catch (err) {
      // Another device put a whole new copy in place. What this batch carried is
      // still marked, and is worked out again on top of that copy.
      if (err.code === 'GEN_GONE') {
        await dropBatch();
        return;
      }
      throw err;
    }
    await settleBatch(batch, answer);
  }
}

/** @returns {Promise<boolean>} whether anything on this device changed */
async function takeNews(device) {
  const state = await readCloudState();
  const news = await fetchNews(device, state);
  if (news.whole) await keepSafetyCopy();
  const { taken, changed } = await applyNews(news);
  if (!taken) throw new CloudError('RETRY');
  return changed > 0;
}

async function saveOnce() {
  let state = await readCloudState();
  if (state.wiped) {
    await settleWipe();
    state = await readCloudState();
  }
  if (!state.on) return;
  const device = await getInstallId();
  if (state.phase === 'join') {
    await joinShop(device, state);
    announceNews();
  } else if (state.phase === 'full' || state.reset) await sendEverything(device, state);
  state = await readCloudState();
  await sendChanges(device, state);
  if (await takeNews(device)) announceNews();
  // Replacing the copy can leave this device with sales the new one lacks.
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
  if (running) {
    // It may already be past the point where it would have seen this.
    again = true;
    return running;
  }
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
        await saveCloudState({ on: false, phase: 'full', gen: null, cursor: null, stopped: code });
      } else {
        schedule(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]);
        failures += 1;
      }
    }
  })().finally(() => {
    running = null;
    if (again) {
      again = false;
      if (!timer) schedule(0);
    }
    announce();
  });
  return running;
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(() => { timer = null; saveNow(); }, ms);
  timer.unref?.();
}

/** What the screens show. Reads this device only, no network. */
export async function cloudStatus() {
  const state = await readCloudState();
  const { on, savedAt, stopped, pending, reset, phase, account, letter, devices, notes } = state;
  return {
    on, savedAt, stopped, account, pending, letter, devices, notes: on ? notes : [],
    uploading: on && (reset || phase !== 'live'),
    saving: Boolean(running),
    error: lastError,
    self: await getInstallId(),
  };
}

/** What the account holds, straight from the server. */
export const cloudCopy = () => client.status();

async function start(patch) {
  if (running) await running;
  await settleWipe();
  await saveCloudState({ on: true, gen: null, cursor: null, opened: null, stopped: null, ...patch });
  failures = 0;
  await saveNow();
}

/**
 * Switches saving on and sends this device's shop as the account's copy.
 *
 * @param {{account: string, replace?: boolean}} options  `replace` only after the
 *   owner was asked: it puts this device's shop in place of the saved one
 */
export const startSaving = ({ account, replace = false }) => start({ phase: 'full', account, replace });

/**
 * Opens the account's shop on this device, in place of what is here. Everything
 * is downloaded first and then replaces the data in one transaction, so losing
 * the internet half-way changes nothing. Pictures already here stay.
 */
export async function openSharedShop({ account }) {
  await start({ phase: 'join', account, replace: false });
  if ((await readCloudState()).phase === 'live') return;
  // Not left waiting: what is sold here meanwhile would be replaced later on.
  const reason = lastError || 'RETRY';
  await stopSaving();
  await saveCloudState({ stopped: null });
  throw new CloudError(reason);
}

export async function stopSaving() {
  if (running) await running;
  const { on, account } = await readCloudState();
  if (on) {
    // Off the shop's list of devices; if there is no internet the owner can take
    // it off from another device.
    await client.leave({ device: await getInstallId() }, account).catch(() => null);
  }
  await dropBatch();
  await saveCloudState({ on: false, phase: 'full', gen: null, cursor: null, stopped: 'OWNER', devices: [], notes: [] });
  clearTimeout(timer);
  lastError = null;
  announce();
}

/** Deletes the saved copy from the account. The shop on this device stays. */
export async function deleteCopy(account) {
  await client.remove(account);
  await stopSaving();
}

async function ask(call) {
  const { account } = await readCloudState();
  await saveCloudState(heard(await call(await getInstallId(), account)));
  announce();
}

/** The owner has dealt with a note. */
export const dismissNote = (note) => ask((device, account) => client.dismiss({ device, note }, account));

/** Takes another device off the shop. */
export const removeDevice = (other) => ask((device, account) => client.leave({ device, other }, account));

/* ------------------------------------------------------------------ *
 * When to save
 * ------------------------------------------------------------------ */

/**
 * The live line: the server says "something changed" and this device fetches it.
 * Only while the app is on screen and the shop has another device.
 */
let line = null;
let lineRetry = null;
let lineFailures = 0;

async function keepLine() {
  const { on, devices } = await readCloudState();
  const wanted = on && devices.length > 1 && navigator.onLine && document.visibilityState === 'visible';
  if (!wanted) {
    line?.close();
    line = null;
    return;
  }
  if (line || lineRetry) return;
  const socket = client.listen();
  line = socket;
  let answered = true;
  const beat = setInterval(() => {
    // A line cut without a word (a phone changing networks) never closes itself.
    if (!answered) socket.close();
    else if (socket.readyState === WebSocket.OPEN) {
      answered = false;
      socket.send('ping');
    }
  }, 45_000);
  socket.onopen = () => { lineFailures = 0; };
  socket.onmessage = async ({ data }) => {
    answered = true;
    if (data === 'pong') return;
    if (JSON.parse(data).from !== (await getInstallId())) saveNow();
  };
  socket.onclose = () => {
    clearInterval(beat);
    if (line === socket) line = null;
    lineFailures += 1;
    lineRetry = setTimeout(() => { lineRetry = null; keepLine(); }, Math.min(5 * 60_000, 2000 * 2 ** lineFailures));
  };
}

/** Hooks saving to the moments that matter. Called once, at boot. */
export function watchCloudSaving() {
  onShopWrite(() => {
    announce();
    if (!running && !timer) schedule(AFTER_WRITE_MS);
  });
  onCloudChange(keepLine);
  window.addEventListener('online', () => { failures = 0; saveNow(); });
  window.addEventListener('offline', keepLine);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') saveNow();
    else keepLine();
  });
  let looks = 0;
  setInterval(async () => {
    looks += 1;
    // While something is failing, the retry timer alone decides.
    if (failures || !navigator.onLine || document.visibilityState !== 'visible') return;
    const { devices } = await readCloudState();
    if (devices.length > 1 || looks % ALONE_LOOKS === 0) saveNow();
  }, LOOK_EVERY_MS);
  saveNow();
}
