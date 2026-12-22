/**
 * Dashboard — the landing screen (the "جمرة+" design).
 *
 * Top to bottom: the day's takings on a tailor's measuring tape that unrolls
 * toward the daily target, four quick actions, a line when stock runs low,
 * and the day's invoices. Trends and breakdowns live in Reports.
 */
import { icon } from '../icons.js';
import { el, fromHTML, clear, countUp, num, numInt, moneyHTML, fmtDate, fmtDayName, greeting, addDays, startOfDay } from '../utils.js';
import { stockOf } from '../db.js';
import {
  loadAll, salesOn, salesBetween, revenue, orderCount, avgBasket, profit,
  groupRefunds, refundsTotal, pctChange, dailySeries, hourlySeries, lowStockProducts, bestSellers,
} from '../analytics.js';
import { destroyCharts } from '../charts.js';
import { emptyState, openSheet, toast, saleRow } from '../components.js';
import { openInvoiceSheet } from '../invoice-sheet.js';
import { openRestockPicker } from '../restock.js';
import { navigate } from '../router.js';
import { isInterim } from '../build-config.js';
import { paintShopNotes } from '../cloud-ui.js';

/**
 * The day the numbers describe. Defaults to today, and the arrows walk it
 * backwards and forwards — an owner checking yesterday's takings should not
 * have to leave the home screen to do it.
 */
let viewDate = new Date();

const isToday = (d) => startOfDay(d).getTime() === startOfDay(new Date()).getTime();

export function render() {
  // `render()` runs only when the Dashboard is newly navigated to; the day
  // arrows repaint through boot(). Reset the day so a sale made after leaving
  // the screen is never shown under a day the owner walked to earlier.
  viewDate = new Date();

  const root = el('div.screen.dash', { id: 'screen-dashboard' });

  // Light on purpose: the day's takings, what to do next, and the day's
  // invoices. Trends and breakdowns live in Reports.
  root.appendChild(el('div', { id: 'dash-backup-nag' }));
  root.appendChild(el('section', { id: 'dash-hero', class: 'tape-card skeleton', style: 'height:230px' }));
  root.appendChild(el('div', { id: 'dash-quick', class: 'dash-quick' }));
  const notes = el('div', { id: 'dash-shop-notes' });
  root.appendChild(notes);
  root.appendChild(el('div', { id: 'dash-stock' }));
  root.appendChild(el('div.card', { id: 'dash-invoices' }));

  boot(root);
  paintBackupNag(root);
  if (!isInterim()) paintShopNotes(notes);
  return root;
}

/**
 * Shop data lives only in this device's browser storage until Google Drive is
 * connected; the weekly backup cannot run before that. The 2026-11-10 audit
 * found every active licence with no Drive connection, so the dashboard says
 * so on every visit until it is fixed. Silent when it cannot tell (offline,
 * interim build, not licensed, server says Drive is not configured).
 */
async function paintBackupNag(root) {
  if (isInterim()) return;
  try {
    const [{ getEntitlement }, { getDriveStatus }] = await Promise.all([
      import('../entitlement.js'),
      import('../drive-auth-client.js'),
    ]);
    const ent = await getEntitlement();
    if (!ent || !ent.canSell) return;
    // Saved to the owner's account: no longer on this device only.
    const { cloudStatus } = await import('../cloud-sync.js');
    if ((await cloudStatus()).on) return;
    const drive = await getDriveStatus();
    if (!drive || drive.connected || drive.configured === false || drive.unknown) return;
    const host = root.querySelector('#dash-backup-nag');
    if (!host || !root.isConnected) return;
    clear(host);
    host.appendChild(
      el(
        'div.card',
        {
          role: 'alert',
          style:
            'display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:16px;padding:14px;' +
            'border:1px solid var(--warning);background:var(--warning-tint)',
        },
        fromHTML(icon('alert')),
        el(
          'div',
          { style: 'flex:1;min-width:200px' },
          el('b', { text: 'بياناتك محفوظة على هذا الجهاز فقط' }),
          el('div.tiny.muted', {
            text: 'إذا ضاع الجهاز أو انمسح المتصفح بتضيع المبيعات والمخزون. اربط Google Drive وبتنحفظ نسخة تلقائياً.',
          })
        ),
        el('button.btn.btn--primary', {
          type: 'button',
          text: 'اربط Google Drive',
          onClick: () => openDriveSettings(),
        })
      )
    );
  } catch {
    /* offline or server unreachable: say nothing rather than guess */
  }
}

function openDriveSettings() {
  navigate('settings');
  const started = Date.now();
  const seek = () => {
    const target = document.getElementById('settings-drive');
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (Date.now() - started < 3000) requestAnimationFrame(seek);
  };
  requestAnimationFrame(seek);
}

/* ------------------------------------------------------------------ *
 * Async fill
 * ------------------------------------------------------------------ */

async function boot(root) {
  const { products, sales, settings, refunds } = await loadAll();
  // Callers pass `document.getElementById(...)`, which is null once the user
  // has left the dashboard. Nothing to repaint, so just stop.
  if (!root || !root.isConnected) return;

  const cur = settings.currency;
  const refresh = () => {
    const r = document.getElementById('screen-dashboard');
    if (r && r.isConnected) boot(r);
  };
  renderHero(root, sales, settings, refresh, refunds);
  renderQuick(root);
  renderStock(root, products, settings);
  renderDayInvoices(root, sales, settings, refunds);
}

/** Returns made on one day, whichever day the invoice itself was. */
const refundsOn = (refunds, day) =>
  (refunds || []).filter((r) => startOfDay(new Date(r.refundDate)).getTime() === startOfDay(day).getTime());

function setDay(delta, toToday = false) {
  viewDate = toToday ? new Date() : addDays(viewDate, delta);
  // never let the owner walk into a future day that cannot have sales in it
  if (viewDate.getTime() > Date.now()) viewDate = new Date();
  const root = document.getElementById('screen-dashboard');
  if (root && root.isConnected) boot(root);
}

/* --- daily target ---------------------------------------------------- */

/**
 * The day's target. The owner's own figure from Settings when there is one;
 * otherwise 10% above the average of the days that had sales in the 30 days
 * before, rounded up to a round number. A new shop with no history gets 1,000.
 */
export function dailyTarget(sales, settings, day = new Date()) {
  const own = Number(settings?.dailyGoal) || 0;
  if (own > 0) return own;
  const end = startOfDay(day);
  const from = addDays(end, -30);
  const totals = new Map();
  for (const s of sales || []) {
    const t = new Date(s.timestamp);
    if (t >= from && t < end) {
      const k = startOfDay(t).getTime();
      totals.set(k, (totals.get(k) || 0) + (Number(s.total) || 0));
    }
  }
  const days = [...totals.values()].filter((v) => v > 0);
  if (!days.length) return 1000;
  const avg = days.reduce((a, b) => a + b, 0) / days.length;
  const step = avg >= 5000 ? 500 : 100;
  return Math.max(step, Math.ceil((avg * 1.1) / step) * step);
}

/** 12,500 → "12.5K", 3000 → "3K". */
function shortK(v) {
  if (v < 1000) return numInt(v);
  const k = v / 1000;
  return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
}

/** Digits that roll into place, each with a short motion blur. */
function rollNumber(value) {
  const text = numInt(Math.round(value));
  const wrap = el('span.roll', { 'aria-label': text });
  let i = 0;
  for (const ch of text) {
    if (!/\d/.test(ch)) {
      wrap.appendChild(el('span.roll__sep', { text: ch, 'aria-hidden': 'true' }));
      continue;
    }
    const col = el('span.roll__col', { 'aria-hidden': 'true', style: `--d:${ch};animation-delay:${i * 70}ms` });
    for (let r = 0; r < 20; r++) col.appendChild(el('span', { text: String(r % 10) }));
    wrap.appendChild(el('span.roll__dg', {}, col));
    i++;
  }
  return wrap;
}

/* --- hero: the day's takings on a measuring tape ---------------------- */
function renderHero(root, sales, settings, refresh, refunds = []) {
  const host = root.querySelector('#dash-hero');
  clear(host);
  host.classList.remove('skeleton');
  host.style.height = '';

  const cur = settings.currency;
  const day = viewDate;
  const today = isToday(day);
  const daySales = salesOn(sales, day);
  // Money that went back to a customer that day is not takings.
  const net = (d) => Math.max(0, revenue(salesOn(sales, d)) - refundsTotal(refundsOn(refunds, d)));
  const rev = net(day);
  const prev = net(addDays(day, -1));
  const change = pctChange(rev, prev);
  const goal = dailyTarget(sales, settings, day);
  const p = Math.max(0, Math.min(1, goal ? rev / goal : 0));
  const left = Math.max(0, goal - rev);

  const who = (settings.ownerName || '').trim();
  const hello = el('p.tape-card__hello');
  const greet = () => { hello.textContent = who ? `${greeting()}، ${who}` : greeting(); };
  greet();
  host.appendChild(hello);
  // The app stays open all day on the counter: morning must turn into evening
  // without anyone leaving the screen. Stops once this card is gone.
  const timer = setInterval(() => (hello.isConnected ? greet() : clearInterval(timer)), 30000);
  host.appendChild(
    el(
      'div.tape-card__top',
      {},
      el('p.tape-card__label', { text: today ? 'مبيعات اليوم' : `مبيعات ${fmtDayName(day)} ${fmtDate(day)}` }),
      el(
        'div.daystep',
        { role: 'group', 'aria-label': 'التنقل بين الأيام' },
        el('button.daystep__btn', { type: 'button', 'aria-label': 'اليوم السابق', onClick: () => setDay(-1) }, fromHTML(icon('chevronRight', 18))),
        el('button.daystep__today', {
          type: 'button',
          text: 'اليوم',
          disabled: today ? '' : null,
          'aria-current': today ? 'date' : null,
          onClick: () => setDay(0, true),
        }),
        el('button.daystep__btn', { type: 'button', 'aria-label': 'اليوم التالي', disabled: today ? '' : null, onClick: () => setDay(1) }, fromHTML(icon('chevronLeft', 18)))
      )
    )
  );

  const figure = el('button.tape-card__figure', {
    type: 'button',
    'aria-label': `مبيعات ${today ? 'اليوم' : fmtDate(day)}: ${numInt(rev)} ${cur}. افتح الفواتير`,
    onClick: () => openDayInvoices(daySales, day, cur, refresh, refunds),
  });
  figure.appendChild(rollNumber(rev));
  figure.appendChild(el('small', { text: cur === 'ILS' ? '₪' : cur }));
  if (change !== null && prev > 0) {
    figure.appendChild(
      el(
        `span.delta.delta--${change >= 0 ? 'up' : 'down'}`,
        { title: 'عن اليوم السابق' },
        fromHTML(icon(change >= 0 ? 'trendingUp' : 'trendingDown', 14)),
        el('span', { dir: 'ltr', text: `${change >= 0 ? '+' : ''}${change.toFixed(0)}%` })
      )
    );
  }
  host.appendChild(figure);

  // The tape. Marks at a quarter, half and three quarters of the target.
  const marks = el('div.tape__nums');
  [0.25, 0.5, 0.75].forEach((f) => marks.appendChild(el('span', { style: `right:${f * 100}%`, text: shortK(goal * f) })));
  const tape = el(
    'div.tape',
    { style: `--p:${p.toFixed(4)}`, role: 'img', 'aria-label': `${Math.round(p * 100)}% من هدف اليوم ${numInt(goal)}` },
    el('div.tape__track', {}, el('span.tape__goal', { text: `الهدف ${numInt(goal)}` })),
    el('div.tape__strip', {}, el('div.tape__ticks'), marks),
    el('div.tape__hook'),
    el('span.tape__need', { text: `${Math.round(p * 100)}%` }),
    el('div.tape__case', {}, el('span.tape__spin'))
  );
  host.appendChild(tape);

  host.appendChild(
    el('p.tape-card__left', {
      html:
        rev >= goal
          ? `وصلت هدف ${today ? 'اليوم' : 'هاليوم'}، وزدت عليه <b>${numInt(rev - goal)} ${cur === 'ILS' ? 'شيكل' : cur}</b>`
          : today
            ? `باقيلك <b>${numInt(left)} ${cur === 'ILS' ? 'شيكل' : cur}</b> وبتوصل هدف اليوم`
            : `كان ناقص <b>${numInt(left)} ${cur === 'ILS' ? 'شيكل' : cur}</b> عن الهدف`,
    })
  );
}

/* --- stock line --------------------------------------------------------- */
function renderStock(root, products, settings) {
  const host = root.querySelector('#dash-stock');
  clear(host);
  const threshold = Number(settings.lowStockThreshold) || 5;
  const low = lowStockProducts(products, threshold);
  const pieces = products.reduce((t, p) => t + stockOf(p), 0);

  if (low.length) {
    const first = low[0];
    host.appendChild(
      el(
        'div.card.stock-line.stock-line--low',
        {},
        el('span.stock-line__ico', {}, fromHTML(icon('alert', 20))),
        el(
          'button.stock-line__txt',
          { type: 'button', onClick: () => navigate('products') },
          el('b', { text: first.stock === 0 ? `${first.product.name} خلص` : `${first.product.name} باقي منه ${numInt(first.stock)}` }),
          el('span', { text: low.length > 1 ? `و${numInt(low.length - 1)} أصناف غيره قربت تخلص · ${numInt(pieces)} قطعة بالمخزن` : `${numInt(pieces)} قطعة بالمخزن` })
        ),
        el('button.stock-line__act', {
          type: 'button',
          text: 'جدّد',
          onClick: () => openRestockPicker({ onDone: () => boot(document.getElementById('screen-dashboard')) }),
        })
      )
    );
  }
}

/* --- the selected day's invoices, on the home screen ---------------- */
function renderDayInvoices(root, sales, settings, refunds = []) {
  const host = root.querySelector('#dash-invoices');
  if (!host) return;
  clear(host);

  const daySales = salesOn(sales, viewDate).slice().sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  const cur = settings.currency;
  const bySale = groupRefunds(refunds);

  const refresh = () => {
    const r = document.getElementById('screen-dashboard');
    if (r && r.isConnected) boot(r);
  };

  // Its own day stepper, inside the section it changes: walking to yesterday's
  // invoices should not mean scrolling back to the top of the screen first.
  //
  // Order and arrows are the RTL mirror of an LTR calendar: in RTL the eye
  // starts at the right, so "yesterday" sits on the right pointing right
  // (chevronRight) and "tomorrow" on the left pointing left (chevronLeft). The
  // date itself is always printed, "اليوم" only adds that it is today — a
  // stepper whose middle says just "اليوم" leaves you guessing which day.
  const today = isToday(viewDate);
  const stepper = el(
    'div.inv-daynav',
    { role: 'group', 'aria-label': 'التنقل بين الأيام' },
    el(
      'button.icon-btn.icon-btn--sm.inv-daynav__btn',
      {
        type: 'button',
        'aria-label': 'اليوم السابق',
        title: 'اليوم السابق',
        onClick: () => setDay(-1),
      },
      fromHTML(icon('chevronRight'))
    ),
    el(
      'div.inv-daynav__mid',
      {},
      today ? el('b.inv-daynav__now', { text: 'اليوم' }) : null,
      el('span.inv-daynav__label', { text: fmtDate(viewDate) }),
      !today ? el('span.inv-daynav__day', { text: fmtDayName(viewDate) }) : null
    ),
    el(
      'button.icon-btn.icon-btn--sm.inv-daynav__btn',
      {
        type: 'button',
        'aria-label': 'اليوم التالي',
        title: 'اليوم التالي',
        // Nowhere forward to go from today, so the button says so instead of
        // moving the date and pretending the empty day had invoices.
        disabled: today ? '' : null,
        onClick: () => setDay(1),
      },
      fromHTML(icon('chevronLeft'))
    )
  );

  host.appendChild(
    el(
      'div.card-head',
      {},
      el('h3', { text: today ? 'فواتير اليوم' : `فواتير ${fmtDate(viewDate)}` }),
      daySales.length ? el('span.tiny.muted', { text: `${daySales.length} فاتورة` }) : null
    )
  );

  if (!daySales.length) {
    host.appendChild(
      emptyState({
        iconName: 'receipt',
        title: isToday(viewDate) ? 'لا فواتير اليوم' : 'لا فواتير في هذا اليوم',
        text: 'ستظهر هنا فور إتمام أول عملية بيع.',
        small: true,
      })
    );
    return;
  }

  const list = el('div.inv-list');
  for (const s of daySales.slice(0, 8)) list.appendChild(invoiceRow(s, cur, refresh, bySale.get(s.id)));
  host.appendChild(list);

  if (daySales.length > 8) {
    host.appendChild(
      el('button.card-head__action.card-head__action--block', {
        type: 'button',
        text: `عرض كل الفواتير (${daySales.length})`,
        onClick: () => openDayInvoices(daySales, viewDate, cur, refresh, refunds),
      })
    );
  }
}

/**
 * One day-invoice. Delegates to the shared components.saleRow() so the Dashboard
 * and Reports present a sale identically — and so the row has one field per
 * line instead of the four-values-on-one-line `.inv-row` it replaced.
 */
function invoiceRow(sale, cur, refresh, refunds = []) {
  return saleRow(sale, cur, (s) => openInvoiceSheet(s, { onChanged: refresh, onRefund: refresh }), refunds);
}

/** Full list of a day's invoices in a sheet — opened from a stat tile. */
function openDayInvoices(daySales, day, cur, refresh, refunds = []) {
  const list = daySales.slice().sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  const total = list.reduce((t, s) => t + (Number(s.total) || 0), 0);

  const bySale = groupRefunds(refunds);
  const back = refundsTotal(refundsOn(refunds, day));

  const body = el('div.inv-list');
  if (!list.length) {
    body.appendChild(emptyState({ iconName: 'receipt', title: 'لا فواتير', text: 'لا توجد فواتير في هذا اليوم.', small: true }));
  } else {
    for (const s of list) body.appendChild(invoiceRow(s, cur, refresh, bySale.get(s.id)));
  }

  const sheet = openSheet({
    title: isToday(day) ? 'فواتير اليوم' : `فواتير ${fmtDate(day)}`,
    body,
    foot: el(
      'div.inv-sheet-total',
      {},
      el('span', { html: back > 0.004 ? `${list.length} فاتورة، ناقص مرتجعات ${moneyHTML(back, cur)}` : `${list.length} فاتورة` }),
      el('span', { html: moneyHTML(total - back, cur) })
    ),
  });
  return sheet;
}

/* --- quick actions ------------------------------------------------- */
function renderQuick(root) {
  const host = root.querySelector('#dash-quick');
  clear(host);
  const actions = [
    { label: 'بيع', icon: 'bag', to: 'pos', main: true },
    { label: 'تجديد كمية', icon: 'layers', onClick: () => openRestockPicker({ onDone: () => boot(document.getElementById('screen-dashboard')) }) },
    { label: 'صنف جديد', icon: 'plus', to: 'product/new' },
    { label: 'الموردون', icon: 'truck', to: 'suppliers' },
  ];
  actions.forEach((a) =>
    host.appendChild(
      el(
        `button.dash-quick__i${a.main ? '.is-main' : ''}`,
        { type: 'button', onClick: () => (a.onClick ? a.onClick() : navigate(a.to)) },
        el('span.dash-quick__ico', {}, fromHTML(icon(a.icon, 22))),
        el('span', { text: a.label })
      )
    )
  );
}

export function destroy() {
  destroyCharts();
}

export default { render, destroy };
