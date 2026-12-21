/**
 * Dashboard — the landing screen (the "جمرة+" design).
 *
 * Top to bottom: the day's takings on a tailor's measuring tape that unrolls
 * toward the daily target, the day's pulse by hour beside the week's best
 * sellers, three small figures, the stock line, quick actions, the sales trend
 * and the day's invoices. Every block opens the thing it describes.
 */
import { icon } from '../icons.js';
import { el, fromHTML, clear, countUp, num, numInt, moneyHTML, fmtDate, fmtDayName, addDays, startOfDay } from '../utils.js';
import { stockOf } from '../db.js';
import {
  loadAll, salesOn, salesBetween, revenue, orderCount, avgBasket, profit,
  pctChange, dailySeries, hourlySeries, lowStockProducts, bestSellers,
} from '../analytics.js';
import { lineChart, destroyCharts } from '../charts.js';
import { emptyState, openSheet, toast, saleRow } from '../components.js';
import { openInvoiceSheet } from '../invoice-sheet.js';
import { openRestockPicker } from '../restock.js';
import { navigate } from '../router.js';
import { isInterim } from '../build-config.js';

let trendWindow = 7; // days shown in the trend chart (7 / 30, or 1 for today)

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

  const body = el(
    'div',
    {},
    el(
      'div.card.chart-card',
      {},
      el(
        'div.card-head',
        {},
        el('h3', { text: 'مسار المبيعات' }),
        el(
          'div.seg',
          { id: 'trend-seg' },
          ...[
            [1, 'اليوم'],
            [7, 'الأسبوع'],
            [30, 'الشهر'],
          ].map(([v, label]) =>
            el('button', {
              type: 'button',
              text: label,
              class: v === trendWindow ? 'is-active' : '',
              onClick: () => switchTrend(v),
              dataset: { win: String(v) },
            })
          )
        )
      ),
      el(
        'div',
        { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px' },
        el('span.rate-line', { id: 'trend-total', html: '…' }),
        el('span.tiny.muted', { id: 'trend-range', text: '' })
      ),
      el('div.chart-box', {}, el('canvas', { id: 'trend-chart' })),
      el(
        'div.chart-foot',
        {},
        el('span', { id: 'trend-note', text: '' }),
        el('button.card-head__action', { type: 'button', text: 'التقرير الكامل', onClick: () => navigate('reports') })
      )
    ),
    el('div.card', { id: 'dash-invoices', style: 'margin-top:14px' })
  );

  root.appendChild(el('div', { id: 'dash-backup-nag' }));
  root.appendChild(el('section', { id: 'dash-hero', class: 'tape-card skeleton', style: 'height:230px' }));
  root.appendChild(el('div.dash-pair', { id: 'dash-pair' }));
  root.appendChild(el('div.dash-mini', { id: 'dash-mini' }));
  root.appendChild(el('div', { id: 'dash-stock' }));
  root.appendChild(el('div', { id: 'dash-quick', class: 'dash-quick' }));
  root.appendChild(body);

  boot(root);
  paintBackupNag(root);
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
            'display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:16px;' +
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
  const { products, sales, settings } = await loadAll();
  // Callers pass `document.getElementById(...)`, which is null once the user
  // has left the dashboard. Nothing to repaint, so just stop.
  if (!root || !root.isConnected) return;

  const cur = settings.currency;
  const refresh = () => {
    const r = document.getElementById('screen-dashboard');
    if (r && r.isConnected) boot(r);
  };
  renderHero(root, sales, settings, refresh);
  renderPair(root, sales, products, settings);
  renderMini(root, sales, settings, refresh);
  renderStock(root, products, settings);
  renderQuick(root);
  renderDayInvoices(root, sales, settings);

  destroyCharts();
  drawTrend(root, sales, cur);
}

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
function renderHero(root, sales, settings, refresh) {
  const host = root.querySelector('#dash-hero');
  clear(host);
  host.classList.remove('skeleton');
  host.style.height = '';

  const cur = settings.currency;
  const day = viewDate;
  const today = isToday(day);
  const daySales = salesOn(sales, day);
  const rev = revenue(daySales);
  const prev = revenue(salesOn(sales, addDays(day, -1)));
  const change = pctChange(rev, prev);
  const goal = dailyTarget(sales, settings, day);
  const p = Math.max(0, Math.min(1, goal ? rev / goal : 0));
  const left = Math.max(0, goal - rev);

  const h = new Date().getHours();
  const hello = h < 12 ? 'صباح الخير' : 'مساء الخير';
  const who = (settings.ownerName || '').trim();

  host.appendChild(
    el(
      'div.tape-card__top',
      {},
      el(
        'div',
        { style: 'min-width:0' },
        el('p.tape-card__hello', { text: who ? `${hello}، ${who}` : hello }),
        el('p.tape-card__label', { text: today ? 'مبيعات اليوم' : `مبيعات ${fmtDayName(day)} ${fmtDate(day)}` })
      ),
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
    onClick: () => openDayInvoices(daySales, day, cur, refresh),
  });
  figure.appendChild(rollNumber(rev));
  figure.appendChild(el('small', { text: cur === 'ILS' ? 'شيكل' : cur }));
  if (change !== null) {
    figure.appendChild(
      el(
        `span.delta.delta--${change >= 0 ? 'up' : 'down'}`,
        { title: 'عن اليوم السابق' },
        fromHTML(icon(change >= 0 ? 'trendingUp' : 'trendingDown', 14)),
        el('span', { text: `${change >= 0 ? '+' : ''}${change.toFixed(0)}%` })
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

/* --- the day's pulse + the week's best sellers ------------------------ */
function renderPair(root, sales, products, settings) {
  const host = root.querySelector('#dash-pair');
  clear(host);

  // pulse: what sold in each hour of the open day, 9 am to 10 pm
  const key = startOfDay(viewDate).getTime();
  const hours = new Array(24).fill(0);
  for (const s of sales) {
    const t = new Date(s.timestamp);
    if (startOfDay(t).getTime() === key) hours[t.getHours()] += Number(s.total) || 0;
  }
  const first = Math.min(9, ...hours.map((v, i) => (v ? i : 24)));
  const last = Math.max(20, ...hours.map((v, i) => (v ? i : 0)));
  const shown = hours.slice(first, last + 1);
  const max = Math.max(...shown, 0);
  const peakAt = max ? first + shown.indexOf(max) : -1;
  const hourLabel = (hh) => `${hh % 12 || 12}${hh < 12 ? 'ص' : 'م'}`;

  const bars = el('div.pulse__bars', { role: 'img', 'aria-label': max ? `ذروة البيع الساعة ${hourLabel(peakAt)}` : 'لا مبيعات بعد' });
  shown.forEach((v, i) => {
    const hgt = max ? Math.max(8, Math.round((v / max) * 100)) : 8;
    bars.appendChild(el(`span${first + i === peakAt ? '.is-peak' : ''}`, { style: `--h:${hgt}%;animation-delay:${i * 35}ms`, title: `${hourLabel(first + i)}: ${numInt(v)}` }));
  });

  host.appendChild(
    el(
      'section.card.pulse',
      {},
      el('div.pulse__head', {}, el('h3', { text: 'نبض اليوم' }), max ? el('span', { text: `الذروة ${hourLabel(peakAt)}` }) : null),
      bars,
      el('div.pulse__axis', {}, el('span', { text: hourLabel(first) }), el('span', { text: hourLabel(Math.round((first + last) / 2)) }), el('span', { text: hourLabel(last) }))
    )
  );

  // best sellers of the last 7 days, as overlapping swatches
  const week = salesBetween(sales, startOfDay(addDays(new Date(), -6)), new Date());
  const top = bestSellers(week, 3);
  const byId = new Map(products.map((p) => [p.id, p]));
  const hex = new Map((settings.colors || []).map((c) => [c.name, c.hex]));
  const units = top.reduce((t, x) => t + x.qty, 0);

  const swatches = el('div.best__swatches');
  top.forEach((t, i) => {
    const p = byId.get(t.productId);
    const color = hex.get(p?.variants?.[0]?.color) || '#5a2a33';
    const sw = el('span.best__sw', { style: `--c:${color};z-index:${3 - i}`, title: t.name });
    if (p?.image) sw.appendChild(el('img', { src: p.image, alt: '' }));
    else sw.appendChild(fromHTML(icon('shirt', 20)));
    swatches.appendChild(sw);
  });

  host.appendChild(
    el(
      'section.card.best',
      { role: 'button', tabindex: '0', onClick: () => navigate('reports') },
      el('h3', { text: 'الأكثر طلباً' }),
      top.length ? swatches : el('p.tiny.muted', { text: 'لسا ما في مبيعات هالأسبوع' }),
      top.length ? el('p.best__line', { text: `${top[0].name}` }) : null,
      top.length ? el('p.tiny.muted', { text: `${numInt(units)} قطعة انباعت هالأسبوع` }) : null
    )
  );
}

/* --- three small figures ---------------------------------------------- */
function renderMini(root, sales, settings, refresh) {
  const host = root.querySelector('#dash-mini');
  clear(host);
  const cur = settings.currency;
  const daySales = salesOn(sales, viewDate);
  const items = [
    ['فواتير', orderCount(daySales), false],
    ['متوسط الفاتورة', avgBasket(daySales), true],
    ['ربح', profit(daySales), true],
  ];
  for (const [label, value] of items) {
    const v = el('b.dash-mini__v', { text: '0' });
    host.appendChild(
      el(
        'button.card.dash-mini__i',
        { type: 'button', onClick: () => openDayInvoices(daySales, viewDate, cur, refresh) },
        el('span', { text: label }),
        v
      )
    );
    countUp(v, Math.round(value), { duration: 800 });
  }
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
  } else {
    host.appendChild(
      el(
        'button.card.stock-line',
        { type: 'button', onClick: () => navigate('products') },
        el('span.stock-line__ico.stock-line__ico--ok', {}, fromHTML(icon('package', 20))),
        el('span.stock-line__txt', {}, el('b', { text: `${numInt(pieces)} قطعة بالمخزن` }), el('span', { text: `${numInt(products.length)} صنف · ولا صنف ناقص` }))
      )
    );
  }
}

/* --- the selected day's invoices, on the home screen ---------------- */
function renderDayInvoices(root, sales, settings) {
  const host = root.querySelector('#dash-invoices');
  if (!host) return;
  clear(host);

  const daySales = salesOn(sales, viewDate).slice().sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  const cur = settings.currency;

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
      stepper,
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
  for (const s of daySales.slice(0, 8)) list.appendChild(invoiceRow(s, cur, refresh));
  host.appendChild(list);

  if (daySales.length > 8) {
    host.appendChild(
      el('button.card-head__action.card-head__action--block', {
        type: 'button',
        text: `عرض كل الفواتير (${daySales.length})`,
        onClick: () => openDayInvoices(daySales, viewDate, cur, refresh),
      })
    );
  }
}

/**
 * One day-invoice. Delegates to the shared components.saleRow() so the Dashboard
 * and Reports present a sale identically — and so the row has one field per
 * line instead of the four-values-on-one-line `.inv-row` it replaced.
 */
function invoiceRow(sale, cur, refresh) {
  return saleRow(sale, cur, (s) => openInvoiceSheet(s, { onChanged: refresh, onRefund: refresh }));
}

/** Full list of a day's invoices in a sheet — opened from a stat tile. */
function openDayInvoices(daySales, day, cur, refresh) {
  const list = daySales.slice().sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  const total = list.reduce((t, s) => t + (Number(s.total) || 0), 0);

  const body = el('div.inv-list');
  if (!list.length) {
    body.appendChild(emptyState({ iconName: 'receipt', title: 'لا فواتير', text: 'لا توجد فواتير في هذا اليوم.', small: true }));
  } else {
    for (const s of list) body.appendChild(invoiceRow(s, cur, refresh));
  }

  const sheet = openSheet({
    title: isToday(day) ? 'فواتير اليوم' : `فواتير ${fmtDate(day)}`,
    body,
    foot: el(
      'div.inv-sheet-total',
      {},
      el('span', { text: `${list.length} فاتورة` }),
      el('span', { html: moneyHTML(total, cur) })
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

/* --- trend chart ---------------------------------------------------- */
function drawTrend(root, sales, cur) {
  const canvas = root.querySelector('#trend-chart');
  if (!canvas) return;

  let series;
  if (trendWindow === 1) {
    series = hourlySeries(sales);
    root.querySelector('#trend-range').textContent = 'ساعات اليوم';
    root.querySelector('#trend-note').textContent = 'صباحاً → مساءً';
  } else {
    series = dailySeries(sales, trendWindow);
    root.querySelector('#trend-range').textContent =
      trendWindow === 7 ? 'آخر ٧ أيام' : 'آخر ٣٠ يوم';
    root.querySelector('#trend-note').textContent = 'المبيعات اليومية';
  }

  const total = series.values.reduce((a, b) => a + b, 0);
  const avg = total / (series.values.length || 1);
  root.querySelector('#trend-total').innerHTML =
    `${icon('coins')} <span>${moneyHTML(total, cur)} إجمالي</span>`;
  root.querySelector('#trend-total').insertAdjacentHTML(
    'beforeend',
    ` <span style="color:var(--ink-3);font-weight:500">· متوسط ${num(Math.round(avg))}</span>`
  );

  lineChart(canvas, {
    labels: series.labels,
    values: series.values,
    currency: cur,
    color: '#ff1f3d',
  });
}

function switchTrend(win) {
  trendWindow = win;
  const root = document.getElementById('screen-dashboard');
  if (!root) return;
  root.querySelectorAll('#trend-seg button').forEach((b) => {
    b.classList.toggle('is-active', Number(b.dataset.win) === win);
  });
  // re-read data and redraw
  loadAll().then(({ sales, settings }) => {
    if (root.isConnected) drawTrend(root, sales, settings.currency);
  });
}

/** Called by the router when leaving — stops chart timers. */
export function destroy() {
  destroyCharts();
}

export default { render, destroy };
