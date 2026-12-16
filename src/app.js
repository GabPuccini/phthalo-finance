/**
 * app.js
 *
 * All of the DOM work. Every number on screen comes from a pure function
 * in logic.js; nothing is calculated here.
 *
 * Screens: Home (net worth and the accounts), Insights (the charts),
 * Plan (the long term plan against your real accounts, worked out in
 * plan.js), Activity (every entry), Settings, and the account screen,
 * which opens over the others with its own back button, as a native app
 * would.
 */

import {
  CATEGORIES,
  STORAGE_KEY,
  VISUAL_LIBRARY,
  accountSeries,
  activeAccounts,
  addDays,
  averageMonthlyRepayment,
  balancesAt,
  categoryKey,
  checkWithdrawal,
  dateToISO,
  describeTimeRemaining,
  formatMoney,
  formatMoneyCompact,
  formatUnits,
  goalProgress,
  highestBalance,
  isValidISODate,
  isValidMonth,
  netWorthAt,
  normalisePlan,
  parseMoneyToPence,
  parseUnitsToE8,
  projectPayoff,
  quantityValuePence,
  sortedTransactions,
  transactionsToCsv,
  unitsForPence
} from './logic.js';

import {
  badge,
  columnChart,
  donutChart,
  esc,
  heroBlock,
  lineChart,
  longDate,
  monthLabel,
  planChart,
  planTable,
  renderVisual,
  shortDate,
  spendColour,
  spendTile,
  sparkBars,
  statusChip,
  tableView
} from './charts.js';
import { categoryGlyph, icon, spendGlyph } from './icons.js';
import * as P from './plan.js';
import * as S from './spending.js';
import { demoState, emptyStateWithDefaults } from './seed.js';
import * as store from './storage.js';
import { fetchPrices, describeResult } from './prices.js';

// Tells the repair check in index.html that this release's code is running.
document.documentElement.setAttribute('data-app', 'ready');

/* ------------------------------------------------------------------ */
/* Global safety net, installed before anything else can run           */
/* ------------------------------------------------------------------ */

let recoveryShown = false;

function showRecovery(what, detail) {
  if (recoveryShown) return;
  recoveryShown = true;
  try {
    const screen = document.getElementById('recovery');
    const message = document.getElementById('recovery-message');
    const pre = document.getElementById('recovery-detail');
    if (message) {
      message.textContent = `${what} Your saved data has not been touched. `
        + 'Export a copy before you do anything else, then reload the page.';
    }
    if (pre) pre.textContent = String(detail || '').slice(0, 4000);
    if (screen) screen.hidden = false;
  } catch {
    // If even this fails there is nothing sensible left to do.
  }
}

window.addEventListener('error', (event) => {
  showRecovery('The app hit an unexpected problem.',
    `${event.message}\n${event.filename}:${event.lineno}\n${event.error && event.error.stack ? event.error.stack : ''}`);
});

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  showRecovery('A background task failed unexpectedly.', reason && reason.stack ? reason.stack : String(reason));
});

/* ------------------------------------------------------------------ */
/* Application state                                                   */
/* ------------------------------------------------------------------ */

const TAB_VIEWS = ['home', 'spending', 'insights', 'plan', 'activity', 'settings'];

const app = {
  state: null,
  view: 'home',
  previousView: 'home',
  accountId: null,
  accountTab: 'overview',
  showArchived: false,
  banners: [],
  bannerSeq: 0,
  saveBlocked: false,
  lastWidth: 0,
  pendingConfirm: null,
  sheetOpen: false,
  planYear: null,
  // The Spending screen: expenses or income, the period and where it sits, and a category picked from the list.
  spend: { kind: 'expense', period: 'month', anchor: null, filter: '' },
  categoryReturn: null
};

const todayISO = () => dateToISO(new Date());
const byId = (id) => document.getElementById(id);

function nextId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function accountById(id) {
  return app.state.accounts.find((a) => a.id === id) || null;
}

/* ------------------------------------------------------------------ */
/* Banners                                                             */
/* ------------------------------------------------------------------ */

function addBanner({ kind = 'info', title, body, actions = [], key = null, dismissible = true }) {
  if (key && app.banners.some((b) => b.key === key)) return;
  app.bannerSeq += 1;
  app.banners.push({ id: `banner_${app.bannerSeq}`, kind, title, body, actions, key, dismissible });
  renderBanners();
}

function removeBanner(id) {
  app.banners = app.banners.filter((b) => b.id !== id);
  renderBanners();
}

function dropBanners(key) {
  app.banners = app.banners.filter((b) => b.key !== key);
}

function renderBanners() {
  const host = byId('banners');
  if (!host) return;
  const glyph = { error: icon.alert, success: icon.check, info: icon.info };
  host.innerHTML = app.banners.map((banner) => `
    <div class="banner is-${esc(banner.kind)}" data-banner="${esc(banner.id)}">
      <span class="banner-icon">${glyph[banner.kind] || icon.info}</span>
      <p class="banner-title">${esc(banner.title)}</p>
      <p class="banner-body">${esc(banner.body)}</p>
      ${banner.actions.length || banner.dismissible ? `<div class="banner-actions">
        ${banner.actions.map((action) => `
          <button type="button" class="button is-small${action.primary ? ' is-primary' : ''}"
                  data-action="${esc(action.action)}"
                  ${action.arg ? `data-arg="${esc(action.arg)}"` : ''}>${esc(action.label)}</button>`).join('')}
        ${banner.dismissible ? `<button type="button" class="button is-small is-quiet"
            data-action="dismiss-banner" data-arg="${esc(banner.id)}">Dismiss</button>` : ''}
      </div>` : ''}
    </div>`).join('');
}

/* ------------------------------------------------------------------ */
/* Saving                                                              */
/* ------------------------------------------------------------------ */

/** Apply a change, autosave, and redraw. The only way state ever moves. */
function commit(mutator, options = {}) {
  try {
    const draft = JSON.parse(JSON.stringify(app.state));
    const result = mutator(draft);
    const next = result === undefined ? draft : result;
    next.updatedAt = new Date().toISOString();
    app.state = next;
  } catch (error) {
    addBanner({
      kind: 'error',
      title: 'That change could not be applied',
      body: `${error.message}. Nothing was saved, so your data is as it was.`
    });
    return false;
  }

  const saved = store.save(app.state);
  if (!saved.ok) {
    if (!app.saveBlocked) {
      app.saveBlocked = true;
      addBanner({
        kind: 'error',
        key: `save-${saved.reason}`,
        title: 'Your change was not saved',
        body: saved.message,
        actions: [{ label: 'Download a backup', action: 'export-json', primary: true }],
        dismissible: false
      });
    }
  } else {
    if (app.saveBlocked) {
      app.saveBlocked = false;
      app.banners = app.banners.filter((b) => !String(b.key || '').startsWith('save-'));
    }
    if (saved.reason === 'quota-recovered') {
      addBanner({ kind: 'info', key: 'quota-recovered', title: 'Storage was full', body: saved.message });
    }
  }

  if (options.silent !== true) render();
  return true;
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

function boot() {
  const today = todayISO();
  const loaded = store.load(today);

  if (loaded.status === store.STATUS.FIRST_RUN) {
    app.state = emptyStateWithDefaults(today);
    store.save(app.state);
    addBanner({
      kind: 'info',
      key: 'welcome',
      title: 'Welcome. Everything stays on this device',
      body: 'Nothing is sent anywhere and there is no account to create. Load the demo data in '
        + 'Settings to see every chart working, or tap the plus button to add your own money.'
    });
  } else if (loaded.status === store.STATUS.DISABLED) {
    app.state = emptyStateWithDefaults(today);
    app.saveBlocked = true;
    addBanner({
      kind: 'error',
      key: 'storage-disabled',
      title: 'This browser will not let the app save',
      body: loaded.message,
      actions: [{ label: 'Download a backup', action: 'export-json', primary: true }],
      dismissible: false
    });
  } else if (loaded.status === store.STATUS.CORRUPT) {
    app.state = emptyStateWithDefaults(today);
    addBanner({
      kind: 'error',
      key: 'corrupt',
      title: 'The saved data could not be read',
      body: loaded.message,
      actions: [{ label: 'Download the damaged file', action: 'export-damaged', primary: true }],
      dismissible: false
    });
  } else {
    app.state = loaded.state;
    if (loaded.status === store.STATUS.RECOVERED) {
      addBanner({
        kind: 'error',
        key: 'recovered',
        title: 'Loaded from the rolling backup',
        body: loaded.message,
        actions: [{ label: 'Export a backup now', action: 'export-json', primary: true }]
      });
    } else if (loaded.status === store.STATUS.MIGRATED) {
      addBanner({ kind: 'info', key: 'migrated', title: 'Saved data upgraded', body: loaded.message });
    }
  }

  if (!app.state.settings.notices.iosStorage && isIosSafariNotInstalled()) {
    addBanner({
      kind: 'info',
      key: 'ios-storage',
      title: 'Add this to your home screen to keep your data',
      body: 'iOS Safari can clear the storage of a website you have not opened for a few weeks. '
        + 'Adding Phthalo to your home screen stops that happening. Tap Share, then '
        + '"Add to Home Screen".',
      actions: [{ label: 'Got it', action: 'dismiss-ios-notice', primary: true }],
      dismissible: false
    });
  }

  // A reload always starts on Home, never on a stale account address.
  if (window.location.hash) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  checkBackupReminder();
  applyTheme(app.state.settings.theme || 'system');
  render();
  registerServiceWorker();
  watchSystemTheme();
  watchOtherCopies();
}

/**
 * The app can be open twice at once, say the home screen copy and a browser tab.
 * Each takes the other's saves as they happen, so the last one to save never
 * quietly overwrites a change made in the other.
 */
function watchOtherCopies() {
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return;
    if (event.key === null || event.newValue === null) { window.location.reload(); return; }
    const loaded = store.load(todayISO());
    if (!loaded.state) return;
    app.state = loaded.state;
    applyTheme(app.state.settings.theme || 'system');
    render();
  });
}

function isIosSafariNotInstalled() {
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.navigator.standalone === true
    || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  return isIos && !standalone;
}

function checkBackupReminder() {
  const days = store.daysSinceExport(app.state, todayISO());
  if (!app.state.transactions.length) return;
  if (days === null || days >= 30) {
    addBanner({
      kind: 'info',
      key: 'backup-reminder',
      title: days === null ? 'You have never exported a backup' : `Your last backup was ${days} days ago`,
      body: 'A backup is a single file you can keep anywhere. It takes a second, and it is the only '
        + 'thing standing between a cleared browser and starting again.',
      actions: [{ label: 'Export now', action: 'export-json', primary: true }]
    });
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function render() {
  try {
    const onAccount = app.view === 'account' && accountById(app.accountId);
    if (app.view === 'account' && !onAccount) app.view = TAB_VIEWS.includes(app.previousView) ? app.previousView : 'home';

    for (const view of [...TAB_VIEWS, 'account']) {
      const el = byId(`view-${view}`);
      if (el) el.hidden = view !== app.view;
    }
    document.body.classList.toggle('is-detail', app.view === 'account');
    // Each screen wears its own glow, as in the design canvas.
    document.body.dataset.view = app.view;
    document.querySelectorAll('.tabbar button[data-view], .settings-button').forEach((button) => {
      if (button.dataset.view === app.view) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    // The add button lives where adding makes sense, and never on an archived account.
    const fab = byId('fab');
    // On an account's overview the Add money and Withdraw buttons already
    // sit in view, so the floating button would only cover them.
    const viewing = app.view === 'account' ? accountById(app.accountId) : null;
    fab.hidden = !['home', 'spending', 'activity', 'account'].includes(app.view)
      || (viewing && (viewing.archived || app.accountTab === 'overview'));

    fab.setAttribute('aria-label', app.view === 'spending' ? (app.spend.kind === 'income' ? 'Add income' : 'Add an expense') : 'Add an entry');

    if (app.view === 'home') renderHome();
    else if (app.view === 'spending') renderSpending();
    else if (app.view === 'insights') renderInsights();
    else if (app.view === 'plan') renderPlan();
    else if (app.view === 'activity') renderActivity();
    else if (app.view === 'settings') renderSettings();
    else if (app.view === 'account') renderAccount();
    app.lastWidth = window.innerWidth;
  } catch (error) {
    showRecovery('The screen could not be drawn.', error && error.stack ? error.stack : String(error));
  }
}

function contentWidth(el) {
  return Math.max(240, Math.floor(el.clientWidth || (window.innerWidth - 32)));
}

/* ---------------- Home ---------------- */

function accountCard(account, entry, today) {
  const isDebt = account.type === 'liability';
  const category = isDebt ? 'Debt' : account.category;
  const value = isDebt ? -entry.valuePence : entry.valuePence;
  let meta;
  if (account.type === 'quantity') {
    // Units only. The price is one tap away on the account screen.
    meta = `${formatUnits(entry.unitsE8, 6)} ${account.unit || 'units'}`;
  } else if (isDebt) {
    meta = account.interestRatePct ? `${account.interestRatePct}% interest` : 'Debt';
  } else {
    meta = account.note || account.category;
  }

  let progress = '';
  const p = account.goal ? goalProgress(account, entry.valuePence, today) : null;
  if (p && !account.archived) {
    const pct = Math.round(p.percent);
    const goal = p.reached ? 'Target reached'
      : p.isDebt ? `${pct}% paid off` : `${pct}% of ${formatMoney(p.targetPence, { showPence: false })}`;
    // A quantity keeps its units in view; a debt keeps its rate.
    if (account.type === 'quantity') meta = `${meta}, ${goal}`;
    else if (isDebt && account.interestRatePct) meta = `${meta}, ${goal}`;
    else meta = goal;
    progress = `
      <span class="account-progress">
        <span class="progress" role="img" aria-label="${pct} percent of the goal"><span style="width:${Math.max(p.percent, p.percent > 0 ? 2 : 0).toFixed(1)}%"></span></span>
      </span>`;
  }
  const shownMeta = account.archived ? 'Archived' : meta;

  return `
    <li data-category="${esc(category)}" data-search="${esc(`${account.name} ${category} ${shownMeta}`.toLowerCase())}">
      <button type="button" class="account-card${account.archived ? ' is-archived' : ''}"
              data-action="open-account" data-arg="${esc(account.id)}">
        ${account.archived ? `<span class="badge badge-archived" aria-hidden="true">${icon.archive}</span>` : badge(category)}
        <span class="account-main">
          <span class="account-name">${esc(account.name)}</span>
          <span class="account-meta">${esc(shownMeta)}</span>
          ${progress}
        </span>
        <span class="account-value${value < 0 ? ' is-negative' : ''}">${esc(account.archived ? '' : formatMoney(value))}</span>
      </button>
    </li>`;
}

/** Wide screens only: assets by category, and what is owed. */
function summaryCards(totals, accounts, entryFor) {
  const byCategory = new Map();
  for (const a of accounts) {
    if (a.type === 'liability') continue;
    const v = entryFor(a).valuePence;
    if (v > 0) byCategory.set(a.category, (byCategory.get(a.category) || 0) + v);
  }
  const parts = Array.from(byCategory.entries()).sort((x, y) => y[1] - x[1]);
  const sum = parts.reduce((n, [, v]) => n + v, 0) || 1;
  const words = parts.map(([c, v]) => `${c} ${Math.round((v / sum) * 100)} percent`).join(', ');
  const bar = parts.length ? `<div class="share-bar" role="img" aria-label="${esc(`Assets by category: ${words}`)}">
      ${parts.map(([c, v]) => `<span style="flex:${v} 1 0;background:var(--cat-${categoryKey(c)})" title="${esc(c)}"></span>`).join('')}
    </div>` : '';
  const debts = accounts.filter((a) => a.type === 'liability');
  return `
    <section class="summary-card" aria-label="Assets">
      <p class="summary-label">Assets</p>
      <p class="summary-value">${esc(formatMoney(totals.assetsPence))}</p>
      ${bar}
    </section>
    <section class="summary-card" aria-label="Owed">
      <p class="summary-label">Owed</p>
      <p class="summary-value${totals.liabilitiesPence > 0 ? ' is-negative' : ''}">${esc(formatMoney(totals.liabilitiesPence))}</p>
      <p class="summary-note">${debts.length ? `Across ${debts.length} debt${debts.length === 1 ? '' : 's'}` : 'Nothing owed'}</p>
    </section>`;
}

/** Search and the category chip hide rows in place, so typing never loses focus. */
function applyHomeFilter() {
  const host = byId('view-home');
  if (!host) return;
  const query = (app.homeQuery || '').trim().toLowerCase();
  const category = app.homeCategory || '';
  let shown = 0;
  host.querySelectorAll('.account-list').forEach((list) => {
    let inList = 0;
    list.querySelectorAll(':scope > li').forEach((li) => {
      const ok = (!category || li.dataset.category === category) && (!query || li.dataset.search.includes(query));
      li.hidden = !ok;
      if (ok) inList += 1;
    });
    list.hidden = inList === 0;
    const head = list.previousElementSibling;
    if (head && head.classList.contains('section-head')) head.hidden = inList === 0;
    shown += inList;
  });
  const none = byId('home-no-match');
  if (none) none.hidden = shown > 0;
}

function renderHome() {
  const host = byId('view-home');
  const today = todayISO();
  const balances = balancesAt(app.state, today);
  const accounts = activeAccounts(app.state);
  const assets = accounts.filter((a) => a.type !== 'liability');
  const debts = accounts.filter((a) => a.type === 'liability');
  const archived = app.state.accounts.filter((a) => a.archived);
  const totals = netWorthAt(app.state, today);
  const entryFor = (a) => balances.get(a.id) || { valuePence: 0, unitsE8: 0, pricePence: 0 };
  const counts = new Map();
  for (const a of accounts) {
    const c = a.type === 'liability' ? 'Debt' : a.category;
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  if (app.homeCategory && !counts.has(app.homeCategory)) app.homeCategory = '';
  const order = CATEGORIES.filter((c) => counts.has(c));

  host.innerHTML = `
    <div class="home-layout">
      <label class="search home-search">
        <span class="visually-hidden">Search accounts</span>
        ${icon.search}
        <input class="search-input" id="home-search" type="search" placeholder="Search accounts"
               autocomplete="off" spellcheck="false" data-input="home-search" value="${esc(app.homeQuery || '')}">
      </label>
      <div id="hero-slot" class="hero-card"></div>
      <div class="home-side">${summaryCards(totals, accounts, entryFor)}${homeSpendCard(today, 'is-side')}</div>
      <div class="home-list">
        ${planCardSafely(today)}
        ${homeSpendCard(today, 'is-inline')}
        <div class="list-tools">
          <span class="chip-select">
            <label class="visually-hidden" for="home-filter">Show accounts</label>
            <select id="home-filter" data-change="home-filter">
              <option value="">All (${accounts.length})</option>
              ${order.map((c) => `<option value="${esc(c)}"${c === app.homeCategory ? ' selected' : ''}>${esc(c)} (${counts.get(c)})</option>`).join('')}
            </select>
          </span>
          <span class="list-tools-total">Assets <strong>${esc(formatMoney(totals.assetsPence))}</strong></span>
        </div>
        ${assets.length
    ? `<ul class="account-list">${assets.map((a) => accountCard(a, entryFor(a), today)).join('')}</ul>`
    : `<div class="empty"><p class="empty-title">No assets yet</p>
         <p class="empty-body">Add an account for each thing you want to track.</p></div>`}
        ${debts.length ? `
          <div class="section-head">
            <h2 class="section-title">Owed</h2>
            <span class="section-total is-negative">${esc(formatMoney(-totals.liabilitiesPence))}</span>
          </div>
          <ul class="account-list">${debts.map((a) => accountCard(a, entryFor(a), today)).join('')}</ul>` : ''}
        <p class="no-match" id="home-no-match" hidden>No account matches that.</p>
        <div class="section-head">
          <button type="button" class="text-button" data-action="add-account">${icon.plus}Add an account</button>
          ${archived.length ? `<button type="button" class="text-button" data-action="toggle-archived-list">
            ${app.showArchived ? 'Hide' : 'Show'} archived (${archived.length})</button>` : ''}
        </div>
        ${archived.length && app.showArchived
    ? `<ul class="account-list">${archived.map((a) => accountCard(a, entryFor(a), today)).join('')}</ul>` : ''}
      </div>
    </div>`;

  const slot = byId('hero-slot');
  const pad = getComputedStyle(slot);
  const inner = contentWidth(slot) - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight);
  slot.innerHTML = heroBlock({ state: app.state, today, width: Math.max(240, Math.floor(inner)) });
  attachScrub(slot.querySelector('[data-scrub]'), slot.querySelector('[data-readout]'));
  applyHomeFilter();
}

/* ---------------- Insights ---------------- */

/** The line under the Insights title: where your assets sit today. */
function insightsLine() {
  const { assetsPence, liabilitiesPence } = netWorthAt(app.state, todayISO());
  if (!assetsPence && !liabilitiesPence) return 'Your accounts, once there is money in them';
  return `Where your ${formatMoney(assetsPence)} of assets sits today`;
}

function renderInsights() {
  const host = byId('view-insights');
  const enabled = app.state.visuals.filter((v) => v.enabled && VISUAL_LIBRARY[v.id]);

  if (!enabled.length) {
    host.innerHTML = `
      <div class="empty" style="margin-top:8px">
        <p class="empty-title">Every chart is switched off</p>
        <p class="empty-body">Open the list of charts to put some back.</p>
        <button type="button" class="button is-primary" data-action="open-gallery">Choose charts</button>
      </div>`;
    return;
  }

  const arranging = Boolean(app.arrangeInsights);
  host.innerHTML = `
    <div class="page-head">
      <div>
        <h2 class="page-title">Insights</h2>
        <p class="page-sub" data-insights-sub></p>
      </div>
      <button type="button" class="pill-button${arranging ? ' is-on' : ''}" data-action="arrange-insights" aria-pressed="${arranging}">${arranging ? `${icon.check}Done` : `${icon.sliders}Arrange`}</button>
    </div>
    <div class="visual-list${arranging ? ' is-arranging' : ''}">
      ${enabled.map((visual, index) => {
    const meta = VISUAL_LIBRARY[visual.id];
    return `
        <article class="card" data-visual-id="${esc(visual.id)}">
          <div class="card-head">
            <div>
              <h2 class="card-title">${esc(meta.name)}</h2>
              <p class="card-subtitle">${esc(meta.name)}</p>
            </div>
            ${arranging ? `<div class="card-tools">
              <button type="button" class="icon-button" data-action="move-visual" data-arg="${esc(visual.id)}"
                      data-dir="up" ${index === 0 ? 'disabled' : ''} aria-label="Move ${esc(meta.name)} up">${icon.up}</button>
              <button type="button" class="icon-button" data-action="move-visual" data-arg="${esc(visual.id)}"
                      data-dir="down" ${index === enabled.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(meta.name)} down">${icon.down}</button>
              <button type="button" class="icon-button" data-action="hide-visual" data-arg="${esc(visual.id)}"
                      aria-label="Remove ${esc(meta.name)}">${icon.close}</button>
            </div>` : ''}
          </div>
          <div class="card-body"></div>
        </article>`;
  }).join('')}
    </div>
    <div class="section-head">
      <button type="button" class="button is-block" data-action="open-gallery">${icon.sliders}Add or remove charts</button>
    </div>`;
  host.querySelector('[data-insights-sub]').textContent = insightsLine();

  // Second pass: measure each card and draw at real pixel size.
  const today = todayISO();
  host.querySelectorAll('[data-visual-id]').forEach((card) => {
    const id = card.dataset.visualId;
    const body = card.querySelector('.card-body');
    const result = renderVisual(id, { state: app.state, today, width: contentWidth(body) });
    card.querySelector('.card-title').textContent = result.title;
    card.querySelector('.card-subtitle').textContent = result.subtitle || VISUAL_LIBRARY[id].name;
    body.innerHTML = result.body;
  });
}

/* ---------------- Activity ---------------- */

function recordRow(tx, account, { showAccount = true } = {}) {
  const out = tx.direction === 'out';
  const isDebt = account && account.type === 'liability';
  // For a debt, money in means borrowing more, which is shown as money out.
  const label = !account ? 'Deleted account' : showAccount ? account.name : longDate(tx.date);
  const subParts = [];
  const spendCat = tx.spendCategoryId ? (spendCategoryById(tx.spendCategoryId) || spendCategoryById(S.OTHER_EXPENSE_ID)) : null;
  if (spendCat) subParts.push(spendCat.name);
  if (showAccount && tx.note) subParts.push(tx.note);
  if (!showAccount && (tx.note || !spendCat)) subParts.push(tx.note || (out ? (isDebt ? 'Payment' : 'Money out') : (isDebt ? 'Added to debt' : 'Money in')));
  if (tx.unitsE8) subParts.push(`${formatUnits(tx.unitsE8, 6)} ${account && account.unit ? account.unit : 'units'}`);
  const sub = subParts.join(' · ') || (out ? 'Money out' : 'Money in');
  const lead = showAccount
    ? (account ? badge(isDebt ? 'Debt' : account.category, 'small') : `<span class="badge is-small badge-archived">${icon.archive}</span>`)
    : '';
  const amount = formatMoney(out ? -tx.amountPence : tx.amountPence, { showSign: true });
  return `
    <button type="button" class="list-row${showAccount ? '' : ' no-lead'}" data-action="edit-tx" data-arg="${esc(tx.id)}"
            data-search="${esc(`${label} ${sub} ${amount} ${rowDate(tx.date)}`.toLowerCase())}">
      ${lead}
      <span class="row-main">
        <span class="row-title">${esc(label)}</span>
        <span class="row-sub">${esc(sub)}</span>
      </span>
      <span class="row-end"><span class="row-amount ${out ? 'is-out' : 'is-in'}">${esc(amount)}</span>${showAccount
    ? `<span class="row-date">${esc(rowDate(tx.date))}</span>` : ''}</span>
    </button>`;
}

/** A date as it reads under an amount: 12 Dec, with the year only when it is not this year. */
function rowDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1];
  return y === Number(todayISO().slice(0, 4)) ? `${d} ${month}` : `${d} ${month} ${y}`;
}

const MONTH_WORDS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * The heading an entry sits under: this week, earlier this month, then a
 * month at a time, with the year once it is not this year.
 */
function activityGroup(iso, today) {
  const now = new Date(`${today}T12:00:00Z`);
  const weekStart = new Date(now);
  weekStart.setUTCDate(now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
  const startISO = weekStart.toISOString().slice(0, 10);
  if (iso >= startISO) return 'This week';
  const [y, m] = iso.split('-').map(Number);
  if (iso.slice(0, 7) === today.slice(0, 7)) return `Earlier in ${MONTH_WORDS[m - 1]}`;
  return y === Number(today.slice(0, 4)) ? MONTH_WORDS[m - 1] : `${MONTH_WORDS[m - 1]} ${y}`;
}

/** The entries the account and direction chips let through. */
function activityTransactions() {
  const all = sortedTransactions(app.state).slice().reverse();
  return all.filter((tx) => (!app.activityAccount || tx.accountId === app.activityAccount)
    && (!app.activityDir || tx.direction === app.activityDir));
}

function renderActivity() {
  const host = byId('view-activity');
  const txs = sortedTransactions(app.state).slice().reverse();

  if (!txs.length) {
    host.innerHTML = `
      <div class="empty" style="margin-top:8px">
        <p class="empty-title">Nothing recorded yet</p>
        <p class="empty-body">Every entry you add, on any account, appears here newest first.</p>
        <button type="button" class="button is-primary" data-action="fab">${icon.plus}Add an entry</button>
      </div>`;
    return;
  }

  // The account chip lists every account with an entry, live ones first.
  const withEntries = new Set(txs.map((tx) => tx.accountId));
  const choices = app.state.accounts.filter((a) => withEntries.has(a.id))
    .sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || a.name.localeCompare(b.name));
  if (app.activityAccount && !choices.some((a) => a.id === app.activityAccount)) app.activityAccount = '';
  const dirs = [['', 'In and out'], ['in', 'Money in'], ['out', 'Money out']];

  host.innerHTML = `
    <div class="page-head">
      <div>
        <h2 class="page-title">Activity</h2>
        <p class="page-sub">${esc(`${txs.length} ${txs.length === 1 ? 'entry' : 'entries'} on every account, newest first`)}</p>
      </div>
    </div>
    <div class="search-row">
      <label class="search">
        <span class="visually-hidden">Search entries</span>
        ${icon.search}
        <input class="search-input" id="activity-search" type="search" placeholder="Search entries and notes"
               autocomplete="off" spellcheck="false" data-input="activity-search" value="${esc(app.activityQuery || '')}">
      </label>
      <button type="button" class="search-add" data-action="fab" aria-label="Add an entry">${icon.plus}</button>
    </div>
    <div class="filter-row">
      <span class="chip-select has-icon">
        ${icon.grid}
        <label class="visually-hidden" for="activity-account">Show the account</label>
        <select id="activity-account" data-change="activity-account">
          <option value="">All accounts</option>
          ${choices.map((a) => `<option value="${esc(a.id)}"${a.id === app.activityAccount ? ' selected' : ''}>${esc(a.archived ? `${a.name}, archived` : a.name)}</option>`).join('')}
        </select>
      </span>
      <span class="chip-select has-icon">
        ${icon.inOut}
        <label class="visually-hidden" for="activity-dir">Show money in or out</label>
        <select id="activity-dir" data-change="activity-dir">
          ${dirs.map(([v, w]) => `<option value="${v}"${v === (app.activityDir || '') ? ' selected' : ''}>${w}</option>`).join('')}
        </select>
      </span>
    </div>
    <div id="activity-list"></div>
    <p class="no-match" id="activity-no-match" hidden>No entry matches that.</p>`;
  renderActivityList();
}

/*
 * A year of entries is hundreds of rows, so the list starts with the most
 * recent and grows on request. A search looks through everything.
 */
const ACTIVITY_PAGE = 80;

function renderActivityList(txs = activityTransactions(),
  accounts = new Map(app.state.accounts.map((a) => [a.id, a]))) {
  const holder = byId('activity-list');
  if (!holder) return;
  const searching = Boolean((app.activityQuery || '').trim());
  const limit = searching ? txs.length : Math.max(ACTIVITY_PAGE, app.activityLimit || ACTIVITY_PAGE);
  const shown = txs.slice(0, limit);
  const today = todayISO();
  const groups = new Map();
  for (const tx of shown) {
    const key = activityGroup(tx.date, today);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tx);
  }
  const more = txs.length - shown.length;
  holder.innerHTML = `
    ${shown.length ? `<section class="activity-panel">${Array.from(groups.entries()).map(([title, list]) => `
      <h3 class="date-head">${esc(title)}</h3>
      <div class="list-group">${list.map((tx) => recordRow(tx, accounts.get(tx.accountId))).join('')}</div>`).join('')}
    </section>` : ''}
    ${more > 0 ? `<p class="list-more"><button type="button" class="button is-small" data-action="activity-more">
      Show older entries</button><span class="section-note">${esc(`${shown.length} of ${txs.length} shown`)}</span></p>` : ''}`;
  holder.dataset.all = String(more === 0);
  applyActivityFilter();
}

function applyActivityFilter() {
  const host = byId('view-activity');
  if (!host) return;
  const query = (app.activityQuery || '').trim().toLowerCase();
  let shown = 0;
  host.querySelectorAll('.list-group').forEach((group) => {
    let inGroup = 0;
    group.querySelectorAll('.list-row').forEach((row) => {
      const ok = !query || (row.dataset.search || '').includes(query);
      row.hidden = !ok;
      if (ok) inGroup += 1;
    });
    group.hidden = inGroup === 0;
    const head = group.previousElementSibling;
    if (head && head.classList.contains('date-head')) head.hidden = inGroup === 0;
    shown += inGroup;
  });
  const panel = host.querySelector('.activity-panel');
  if (panel) panel.hidden = shown === 0;
  const none = byId('activity-no-match');
  if (none) none.hidden = shown > 0;
}

/* ---------------- Spending ---------------- */

/*
 * Expenses and income on everyday accounts. Each one is an ordinary entry
 * on the account with a spending category attached, so the balance, net
 * worth and every chart see it with no extra bookkeeping.
 */

const PERIOD_WORDS = { day: 'Day', week: 'Week', month: 'Month', year: 'Year' };
const PERIOD_NOUN = { day: 'day', week: 'week', month: 'month', year: 'year' };

function spendCategories(kind = null) {
  const all = app.state.spendCategories || [];
  return kind ? all.filter((c) => c.kind === kind) : all;
}

function spendCategoryById(id) {
  return spendCategories().find((c) => c.id === id) || null;
}

/** Money as it reads on a spending row: out is a minus, a refund or income a plus. */
function spendAmountText(tx) {
  return formatMoney(tx.direction === 'out' ? -tx.amountPence : tx.amountPence, { showSign: true });
}

function spendRow(tx, category, account, { showAccount = true } = {}) {
  const out = tx.direction === 'out';
  const loose = category.id === NO_CATEGORY;
  const sub = loose
    ? ['No category', showAccount && account ? account.name : ''].filter(Boolean).join(' · ')
    : [tx.note, showAccount || !account ? (account ? account.name : 'Deleted account') : ''].filter(Boolean).join(' · ')
      || (account ? account.name : 'Deleted account');
  const amount = spendAmountText(tx);
  return `
    <button type="button" class="list-row" data-action="edit-tx" data-arg="${esc(tx.id)}">
      ${spendTile(category, 'small')}
      <span class="row-main">
        <span class="row-title">${esc(loose ? (tx.note || 'Money out') : category.name)}${!loose && !out && category.kind === 'expense' ? ' refund' : ''}</span>
        <span class="row-sub">${esc(sub)}</span>
      </span>
      <span class="row-end"><span class="row-amount ${out ? 'is-out' : 'is-in'}">${esc(amount)}</span></span>
    </button>`;
}

function ordinal(n) {
  const rest = n % 100;
  if (rest >= 11 && rest <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
}

const NO_CATEGORY = '__none';

/**
 * A short sentence comparing an amount with the usual, and its tone.
 * Spending more than usual reads as a warning; for income, more is good.
 */
function changeWords(change, usual, isExpense) {
  const verdict = S.changeVerdict(change, usual);
  if (verdict === 'none') return null;
  if (verdict === 'same') return { verdict, tone: 'is-flat', arrow: '', text: 'About the same as usual' };
  const more = verdict === 'more';
  return {
    verdict,
    tone: more === isExpense ? 'is-negative' : 'is-positive',
    arrow: more ? icon.up : icon.down,
    text: `${formatMoney(Math.abs(change))} ${more ? 'more' : 'less'}`
  };
}

function renderSpending() {
  const host = byId('view-spending');
  const today = todayISO();
  const ui = app.spend;
  if (!ui.anchor || ui.anchor > today) ui.anchor = today;
  const kind = ui.kind;
  const isExpense = kind === 'expense';
  const range = S.periodRange(ui.period, ui.anchor);
  const summary = S.spendingSummary(app.state, { kind, start: range.start, end: range.end });
  const loose = kind === 'expense' ? S.uncategorisedOut(app.state, { start: range.start, end: range.end }) : [];
  if (ui.filter === NO_CATEGORY ? !loose.length : (ui.filter && !summary.rows.some((r) => r.category.id === ui.filter))) ui.filter = '';
  const looseCategory = { id: NO_CATEGORY, name: 'No category', kind: 'expense', icon: 'dots', slot: -1 };
  const entries = ui.filter === NO_CATEGORY
    ? loose.map((tx) => ({ tx, category: looseCategory }))
    : S.spendEntries(app.state, kind, range.start, range.end).filter((r) => !ui.filter || r.category.id === ui.filter);
  const accountsById = new Map(app.state.accounts.map((a) => [a.id, a]));
  const usable = S.spendAccounts(activeAccounts(app.state));
  const isCurrent = range.start <= today && today <= range.end;
  const order = spendCategories().map((c) => c.id);
  const word = isExpense ? 'spent' : 'received';
  const addLabel = isExpense ? 'Add an expense' : 'Add income';

  const tabs = `
    <div class="tabs" role="tablist" aria-label="Expenses or income">
      <button type="button" role="tab" data-action="spend-kind" data-arg="expense" aria-selected="${isExpense}">Expenses</button>
      <button type="button" role="tab" data-action="spend-kind" data-arg="income" aria-selected="${!isExpense}">Income</button>
    </div>`;

  const periodBar = `
    <div class="period-bar" role="group" aria-label="Period">
      ${S.PERIODS.map((p) => `<button type="button" data-action="spend-period" data-arg="${p}" aria-pressed="${p === ui.period}">${PERIOD_WORDS[p]}</button>`).join('')}
    </div>
    <div class="period-nav">
      <button type="button" class="icon-button is-round" data-action="spend-shift" data-arg="-1" aria-label="Previous ${PERIOD_NOUN[ui.period]}">${icon.back}</button>
      <p class="period-label" aria-live="polite">${esc(range.label)}</p>
      <button type="button" class="icon-button is-round" data-action="spend-shift" data-arg="1" aria-label="Next ${PERIOD_NOUN[ui.period]}"${range.end >= today ? ' disabled' : ''}>${icon.chevron}</button>
    </div>`;

  const trends = S.categoryTrends(app.state, { kind, anchor: ui.anchor, today });
  const monthName = monthLabel(trends.month).split(' ')[0];
  const byThe = trends.partial ? ` by the ${ordinal(trends.throughDay)}` : '';
  let heroCompare = '';
  if (ui.period === 'month' && trends.compared) {
    const words = changeWords(trends.total.change, trends.total.usual, isExpense);
    if (words) {
      const tail = words.verdict === 'same' ? byThe : ` than usual${byThe}`;
      heroCompare = `<p class="spend-compare"><span class="delta-chip ${words.tone}">${words.arrow}${esc(words.text + tail)}</span></p>`;
    }
  }

  const total = formatMoney(summary.totalPence);
  const donut = donutChart({
    rows: summary.rows,
    order,
    size: Math.min(232, Math.max(180, contentWidth(host) - 120)),
    label: summary.totalPence
      ? `${isExpense ? 'Spending' : 'Income'} by category, ${range.label}: ${summary.rows.map((r) => `${r.category.name} ${formatMoney(r.pence)}`).join(', ')}`
      : `Nothing ${word} in ${range.label}`,
    value: total,
    sub: word
  });

  let lead;
  if (!usable.length) {
    lead = `<div class="spend-empty"><p class="empty-title">No everyday account yet</p>
      <p class="empty-body">Expenses come out of an account you record a balance for, such as a current account.</p>
      <button type="button" class="button is-primary" data-action="add-account">${icon.plus}Add an account</button></div>`;
  } else if (!summary.totalPence && !summary.rows.length) {
    lead = `${donut}<div class="spend-empty"><p class="empty-body">Nothing ${word} ${ui.period === 'day' ? 'on this day' : `in this ${PERIOD_NOUN[ui.period]}`}.</p>
      <button type="button" class="button is-primary is-small" data-action="new-spend">${icon.plus}${addLabel}</button></div>`;
  } else {
    lead = donut;
  }

  const categoryList = summary.rows.length ? `
    <div class="section-head"><h3 class="section-title">By category</h3>
      ${ui.filter ? '<button type="button" class="button is-quiet is-small" data-action="spend-filter" data-arg="">Show all</button>' : ''}</div>
    <div class="list-group">
      ${summary.rows.map((r) => {
    const pct = Math.round(r.share * 100);
    const pressed = ui.filter === r.category.id;
    return `
      <button type="button" class="list-row spend-cat-row" data-action="spend-filter" data-arg="${esc(pressed ? '' : r.category.id)}" aria-pressed="${pressed}">
        ${spendTile(r.category)}
        <span class="row-main">
          <span class="row-title">${esc(r.category.name)}</span>
          <span class="row-sub">${r.count} ${r.count === 1 ? 'entry' : 'entries'} · ${pct < 1 && r.pence ? 'under 1' : pct}%</span>
          <span class="share-track" aria-hidden="true"><span style="width:${Math.max(r.pence ? 2 : 0, r.share * 100).toFixed(1)}%;background:${spendColour(r.category.slot)}"></span></span>
        </span>
        <span class="row-end"><span class="row-amount">${esc(formatMoney(r.pence))}</span></span>
      </button>`;
  }).join('')}
    </div>` : '';

  // Money that left an everyday account with no category: shown, not counted.
  const loosePence = loose.reduce((n, tx) => n + tx.amountPence, 0);
  const looseOn = ui.filter === NO_CATEGORY;
  const looseRow = loose.length ? `
    <div class="list-group spend-loose">
      <button type="button" class="list-row spend-cat-row" data-action="spend-filter" data-arg="${looseOn ? '' : NO_CATEGORY}" aria-pressed="${looseOn}">
        ${spendTile(looseCategory)}
        <span class="row-main">
          <span class="row-title">Not in a category</span>
          <span class="row-sub">${loose.length} ${loose.length === 1 ? 'entry' : 'entries'} out of your account, not counted as spending</span>
        </span>
        <span class="row-end"><span class="row-amount">${esc(formatMoney(loosePence))}</span></span>
      </button>
    </div>` : '';

  // Each category against the owner's usual, for the month on screen.
  const compareRows = trends.rows.filter((r) => r.pence || r.usual);
  const compareCard = compareRows.length ? `
    <article class="card spend-habits">
      <h3 class="card-title">${esc(`${monthName} against your usual`)}</h3>
      <p class="card-subtitle">${esc(!trends.compared
    ? 'Comparisons start once a month before this one has been recorded.'
    : trends.partial
      ? `So far this month, against the average of the last ${trends.compared === 1 ? 'month' : `${trends.compared} months`} up to the ${ordinal(trends.throughDay)}.`
      : `Against the average of the ${trends.compared === 1 ? 'month' : `${trends.compared} months`} before.`)}</p>
      <div class="list-group is-flush habit-list">
        ${compareRows.map((r) => {
    const words = changeWords(r.change, r.usual, isExpense);
    const pressed = ui.filter === r.category.id;
    return `
        <button type="button" class="list-row habit-row" data-action="spend-filter" data-arg="${esc(pressed ? '' : r.category.id)}" aria-pressed="${pressed}">
          ${spendTile(r.category, 'small')}
          <span class="row-main">
            <span class="row-title">${esc(r.category.name)}</span>
            <span class="row-sub">${r.usual === null ? 'No earlier month yet' : `Usual ${esc(formatMoney(r.usual))}`}</span>
            ${sparkBars(r.series, spendColour(r.category.slot), { width: 78, height: 18 })}
          </span>
          <span class="row-end">
            <span class="row-amount">${esc(formatMoney(r.pence))}</span>
            ${words ? `<span class="habit-change ${words.tone}">${words.arrow}${esc(words.verdict === 'same' ? 'As usual' : words.text)}</span>` : ''}
          </span>
        </button>`;
  }).join('')}
      </div>
      ${tableView(`${isExpense ? 'Spending' : 'Income'} by category and month`,
    ['Category', ...trends.months.map((m, i) => {
      const short = monthLabel(m).split(' ')[0].slice(0, 3);
      return i === trends.months.length - 1 && trends.partial ? `${short} so far` : short;
    }), 'Usual'],
    compareRows.map((r) => [r.category.name, ...r.series.map((p) => formatMoney(p)), r.usual === null ? 'None yet' : formatMoney(r.usual)]))}
    </article>` : '';

  // The month by month chart follows the chosen category, with its average.
  const filtered = ui.filter && ui.filter !== NO_CATEGORY ? spendCategoryById(ui.filter) || spendCategoryById(S.OTHER_EXPENSE_ID) : null;
  const months = filtered
    ? S.categoryMonthly(app.state, { categoryId: filtered.id, anchor: ui.anchor, months: 6 })
    : S.monthlySpending(app.state, { kind, anchor: ui.anchor, months: 6 });
  const firstMonth = S.firstSpendMonth(app.state, kind);
  const thisMonth = today.slice(0, 7);
  const settled = months.filter((m) => firstMonth && m.month >= firstMonth && m.month !== thisMonth);
  const averagePence = settled.length ? Math.round(settled.reduce((n, m) => n + m.pence, 0) / settled.length) : 0;
  const seriesName = filtered ? filtered.name : (isExpense ? 'Spent' : 'Received');
  const trendBody = months.some((m) => m.pence)
    ? `${columnChart({
      rows: months,
      width: Math.max(240, Math.min(contentWidth(host), 560) - 36),
      label: `${filtered ? filtered.name : (isExpense ? 'Spending' : 'Income')} in each of the six months to ${monthLabel(months[months.length - 1].month)}${averagePence ? `, averaging ${formatMoney(averagePence)}` : ''}`,
      series: [{ key: 'pence', name: seriesName, colour: filtered ? spendColour(filtered.slot) : 'var(--accent)' }],
      reference: averagePence && settled.length > 1 ? { value: averagePence, label: `Average ${formatMoney(averagePence, { showPence: false })}` } : null
    })}
      ${tableView(`${seriesName} by month`, ['Month', isExpense ? 'Spent' : 'Received'], months.map((m) => [monthLabel(m.month), formatMoney(m.pence)]))}`
    : '';
  const trend = trendBody ? `
    <article class="card spend-trend">
      <h3 class="card-title">${esc(filtered ? `${filtered.name} month by month` : 'Month by month')}</h3>
      <p class="card-subtitle">${esc(averagePence
    ? `${filtered ? 'Spent on it' : (isExpense ? 'Total spent' : 'Total received')} each month, ${formatMoney(averagePence)} on average over ${settled.length === 1 ? 'one full month' : `${settled.length} full months`}`
    : (isExpense ? 'Total spent each month' : 'Total received each month'))}</p>
      <div style="margin-top:12px">${trendBody}</div>
    </article>` : '';

  const groups = new Map();
  for (const row of entries) {
    if (!groups.has(row.tx.date)) groups.set(row.tx.date, []);
    groups.get(row.tx.date).push(row);
  }
  const filterName = ui.filter === NO_CATEGORY ? 'Not in a category'
    : ui.filter ? (spendCategoryById(ui.filter) || { name: 'Other' }).name : '';
  // The account is only worth naming when the money came from more than one.
  const showAccount = new Set(entries.map((r) => r.tx.accountId)).size > 1;
  const list = entries.length ? `
    <div class="section-head"><h3 class="section-title">${esc(ui.filter ? filterName : 'Entries')}</h3>
      <span class="section-note">${esc(`${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}${showAccount ? '' : `, from ${(accountsById.get(entries[0].tx.accountId) || { name: 'a deleted account' }).name}`}`)}</span></div>
    <div class="list-group spend-entries">
      ${Array.from(groups.entries()).map(([date, rows]) => `
      <h4 class="inset-date">${esc(longDate(date))}</h4>
      ${rows.map((r) => spendRow(r.tx, r.category, accountsById.get(r.tx.accountId), { showAccount })).join('')}`).join('')}
    </div>` : '';

  host.innerHTML = `
    <h2 class="page-title">Spending</h2>
    ${tabs}
    <div class="spend-layout">
      <div class="spend-main">
        <section class="card spend-hero" aria-label="${esc(`${isExpense ? 'Spending' : 'Income'}, ${range.label}`)}">
          ${periodBar}
          ${lead}
          ${heroCompare}
          ${!isCurrent ? `<p class="spend-back"><button type="button" class="button is-quiet is-small" data-action="spend-today">Back to this ${PERIOD_NOUN[ui.period]}</button></p>` : ''}
        </section>
        ${categoryList}
        ${looseRow}
        ${compareCard}
      </div>
      <div class="spend-side">
        ${list}
        ${trend}
        <div class="spend-foot">
          <button type="button" class="button is-small" data-action="manage-categories">${icon.sliders}Categories</button>
        </div>
      </div>
    </div>`;
}

/* The sheet for adding or changing an expense or income. */

function spendForm({ kind = null, txId = null, draft = null } = {}) {
  const existing = txId ? app.state.transactions.find((t) => t.id === txId) : null;
  const today = todayISO();
  const accounts = S.spendAccounts(activeAccounts(app.state));
  const existingCat = existing ? spendCategoryById(existing.spendCategoryId) || spendCategoryById(S.OTHER_EXPENSE_ID) : null;
  const k = (draft && draft.kind) || (existingCat ? existingCat.kind : (kind || app.spend.kind));
  if (!accounts.length && !existing) {
    openSheet('Add an expense', `
      <p class="sheet-body">Expenses come out of an account you record a balance for, such as a current account. Add one first.</p>
      <div class="form-actions"><button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="button" class="button is-primary" data-action="add-account">Add an account</button></div>`);
    return;
  }
  // An entry on an account that has since been archived stays editable.
  if (existing && !accounts.some((a) => a.id === existing.accountId)) {
    const own = accountById(existing.accountId);
    if (own) accounts.push(own);
  }
  const value = (field, fallback) => (draft && draft[field] !== undefined ? draft[field] : fallback);
  const remembered = app.state.settings.spendAccountId;
  const accountId = value('accountId', existing ? existing.accountId
    : (accounts.some((a) => a.id === remembered) ? remembered : accounts[0].id));
  const firstOfKind = spendCategories(k)[0];
  const categoryId = value('categoryId', existing ? existingCat.id : (firstOfKind ? firstOfKind.id : ''));
  const refund = value('refund', existing ? (k === 'expense' && existing.direction === 'in') : false);
  const amount = value('amount', existing ? (existing.amountPence / 100).toFixed(2) : '');
  const date = value('date', existing ? existing.date : today);
  const note = value('note', existing ? existing.note : '');
  const title = existing ? (k === 'expense' ? 'Edit expense' : 'Edit income') : (k === 'expense' ? 'Add an expense' : 'Add income');

  openSheet(title, `
    <form data-form="spend" data-arg="${esc(existing ? existing.id : '')}" novalidate>
      <div class="field">
        <div class="segmented" role="group" aria-label="Expense or income">
          <button type="button" data-set-spend-kind="expense" aria-pressed="${k === 'expense'}">Expense</button>
          <button type="button" data-set-spend-kind="income" aria-pressed="${k === 'income'}">Income</button>
        </div>
        <input type="hidden" name="kind" value="${esc(k)}">
      </div>
      <div class="field">
        <label for="sp-amount">Amount</label>
        <input class="input input-money" id="sp-amount" name="amount" type="text" inputmode="decimal"
               value="${esc(amount)}" placeholder="£0.00" autocomplete="off">
        <p class="field-error" data-error="amount" hidden></p>
      </div>
      <fieldset class="field cat-field">
        <legend class="field-label">Category</legend>
        <div class="cat-grid">
          ${spendCategories().map((c) => `
          <label class="cat-choice" data-kind="${esc(c.kind)}"${c.kind === k ? '' : ' hidden'}>
            <input type="radio" name="category" value="${esc(c.id)}"${c.id === categoryId ? ' checked' : ''}>
            ${spendTile(c)}<span class="cat-name">${esc(c.name)}</span>
          </label>`).join('')}
          <button type="button" class="cat-choice cat-new" data-action="spend-new-category">
            <span class="spend-tile is-new" aria-hidden="true">${icon.plus}</span><span class="cat-name">New</span>
          </button>
        </div>
        <p class="field-error" data-error="category" hidden></p>
      </fieldset>
      <div class="field-row is-account-date">
        <div class="field">
          <label for="sp-account" data-account-label data-expense="Paid from" data-income="Paid into">${k === 'expense' ? 'Paid from' : 'Paid into'}</label>
          <select class="select" id="sp-account" name="account">
            ${accounts.map((a) => `<option value="${esc(a.id)}"${a.id === accountId ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="sp-date">Date</label>
          <input class="input" id="sp-date" name="date" type="date" value="${esc(date)}" max="${esc(today)}">
          <p class="field-error" data-error="date" hidden></p>
        </div>
      </div>
      <div class="field">
        <label for="sp-note">Note</label>
        <input class="input" id="sp-note" name="note" type="text" value="${esc(note)}" maxlength="120" autocomplete="off" placeholder="Optional, such as the shop">
      </div>
      <label class="check-row" data-refund-row${k === 'expense' ? '' : ' hidden'}>
        <input type="checkbox" class="check" name="refund"${refund ? ' checked' : ''}>
        <span><span class="check-title">This is a refund</span><span class="check-sub">Money back into the account, taken off this category</span></span>
      </label>
      <p class="field-error" data-error="form" hidden style="margin-top:12px"></p>
      <div class="form-actions">
        <button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="submit" class="button is-primary">${existing ? 'Save changes' : 'Save'}</button>
      </div>
      ${existing ? `<button type="button" class="button is-danger is-block" style="margin-top:10px"
          data-action="delete-tx" data-arg="${esc(existing.id)}">${icon.trash}Delete this entry</button>` : ''}
    </form>`);

  const sheet = byId('sheet');
  const form = sheet.querySelector('form');
  sheet.querySelectorAll('[data-set-spend-kind]').forEach((button) => {
    button.addEventListener('click', () => {
      const next = button.dataset.setSpendKind;
      sheet.querySelectorAll('[data-set-spend-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
      form.querySelector('input[name="kind"]').value = next;
      form.querySelectorAll('.cat-choice[data-kind]').forEach((choice) => { choice.hidden = choice.dataset.kind !== next; });
      const checked = form.querySelector('input[name="category"]:checked');
      if (!checked || checked.closest('.cat-choice').hidden) {
        const first = form.querySelector(`.cat-choice[data-kind="${next}"] input`);
        if (first) first.checked = true;
      }
      const label = form.querySelector('[data-account-label]');
      label.textContent = label.dataset[next];
      form.querySelector('[data-refund-row]').hidden = next !== 'expense';
      form.dataset.forceNext = '';
      setFieldError(form, 'form', '');
    });
  });
}

/** What the person has typed so far, so a detour to make a category loses nothing. */
function spendDraft(form) {
  const data = new FormData(form);
  return {
    txId: form.dataset.arg || null,
    kind: String(data.get('kind') || 'expense'),
    amount: String(data.get('amount') || ''),
    categoryId: String(data.get('category') || ''),
    accountId: String(data.get('account') || ''),
    date: String(data.get('date') || ''),
    note: String(data.get('note') || ''),
    refund: data.get('refund') === 'on'
  };
}

function handleSpendSubmit(form, { force = false } = {}) {
  clearErrors(form);
  const data = new FormData(form);
  const txId = form.dataset.arg || null;
  const kind = data.get('kind') === 'income' ? 'income' : 'expense';
  const parsed = parseMoneyToPence(String(data.get('amount') || ''));
  if (!parsed.ok) { setFieldError(form, 'amount', parsed.error); return; }
  const category = spendCategoryById(String(data.get('category') || ''));
  if (!category || category.kind !== kind) { setFieldError(form, 'category', 'Choose a category.'); return; }
  const account = accountById(String(data.get('account') || ''));
  if (!account || account.type !== 'balance') { setFieldError(form, 'form', 'Choose an account.'); return; }
  const date = String(data.get('date') || '');
  if (!isValidISODate(date)) { setFieldError(form, 'date', 'That is not a real date.'); return; }
  const today = todayISO();
  if (date > today) { setFieldError(form, 'date', 'Entries cannot be dated in the future.'); return; }
  const direction = kind === 'expense' && data.get('refund') !== 'on' ? 'out' : 'in';
  const amountPence = parsed.pence;
  const note = String(data.get('note') || '').trim();

  // The same check as any withdrawal: warn before the account goes below zero.
  if (direction === 'out' && !force) {
    const entry = balancesAt(app.state, today).get(account.id) || { valuePence: 0 };
    const existing = txId ? app.state.transactions.find((t) => t.id === txId) : null;
    const original = existing && existing.accountId === account.id ? originalSigned(txId) : { pence: 0 };
    const check = checkWithdrawal(account, entry.valuePence - original.pence, amountPence);
    if (!check.ok) {
      setFieldError(form, 'form', `${check.warning} Press save again to record it anyway.`);
      form.dataset.forceNext = '1';
      return;
    }
  }

  commit((draft) => {
    if (txId) {
      const target = draft.transactions.find((t) => t.id === txId);
      if (!target) throw new Error('That entry no longer exists');
      Object.assign(target, { accountId: account.id, date, direction, amountPence, unitsE8: 0, unitPricePence: null, note, spendCategoryId: category.id });
    } else {
      draft.transactions.push({
        id: nextId('tx'),
        accountId: account.id,
        date,
        direction,
        amountPence,
        unitsE8: 0,
        unitPricePence: null,
        note,
        spendCategoryId: category.id,
        createdAt: new Date().toISOString()
      });
    }
    draft.settings.spendAccountId = account.id;
  }, { silent: true });

  closeSheet();
  if (app.view === 'spending') {
    app.spend.kind = kind;
    const range = S.periodRange(app.spend.period, app.spend.anchor || today);
    if (date < range.start || date > range.end) app.spend.anchor = date;
  }
  render();
}

/* Categories: a list to manage them, and a form for one. */

function categoriesSheet() {
  const section = (kind, title) => `
    <div class="section-head"><h3 class="section-title">${title}</h3></div>
    <div class="list-group">
      ${spendCategories(kind).map((c) => `
      <button type="button" class="list-row" data-action="edit-category" data-arg="${esc(c.id)}">
        ${spendTile(c, 'small')}
        <span class="row-main"><span class="row-title">${esc(c.name)}</span>
          <span class="row-sub">${esc(c.id === S.CASH_ID ? 'Cash taken out of an account, counted as spent' : S.isFixedCategory(c.id) ? 'Catches anything without a category of its own' : `${(c.slot >= 0 ? S.SLOT_NAMES[c.slot] : 'Grey')}`)}</span></span>
        <span class="row-end">${icon.chevron}</span>
      </button>`).join('')}
    </div>`;
  openSheet('Categories', `
    <p class="sheet-body">Every expense and every piece of income is filed under one of these.</p>
    ${section('expense', 'Expenses')}
    ${section('income', 'Income')}
    <div class="form-actions">
      <button type="button" class="button" data-action="close-sheet">Done</button>
      <button type="button" class="button is-primary" data-action="new-category">${icon.plus}New category</button>
    </div>`);
}

function categoryForm({ id = null, kind = 'expense', returnTo = null } = {}) {
  const existing = id ? spendCategoryById(id) : null;
  const k = existing ? existing.kind : kind;
  const used = new Set(spendCategories(k).map((c) => c.slot));
  const freeSlot = [0, 1, 2, 3, 4, 5, 6, 7].find((s) => !used.has(s));
  const c = existing || { id: null, name: '', kind: k, icon: 'basket', slot: freeSlot === undefined ? 0 : freeSlot };
  const fixed = existing && S.isFixedCategory(existing.id);
  const slots = [...[0, 1, 2, 3, 4, 5, 6, 7], -1];
  app.categoryReturn = returnTo;

  openSheet(existing ? `Edit ${existing.name}` : 'New category', `
    <form data-form="spend-category" data-arg="${esc(existing ? existing.id : '')}" novalidate>
      <div class="cat-preview" style="--c:${spendColour(c.slot)}" data-preview>${spendTile(c, 'large')}</div>
      <div class="field">
        <label for="cat-name">Name</label>
        <input class="input" id="cat-name" name="name" type="text" value="${esc(c.name)}" maxlength="40" autocomplete="off" required>
        <p class="field-error" data-error="name" hidden></p>
      </div>
      ${existing ? `<input type="hidden" name="kind" value="${esc(k)}">
        <p class="field-hint" style="margin:-8px 0 16px">${k === 'expense' ? 'An expense category.' : 'An income category.'}</p>` : `
      <div class="field">
        <span class="field-label" id="cat-kind-label">For</span>
        <div class="segmented" role="group" aria-labelledby="cat-kind-label">
          <button type="button" data-set-cat-kind="expense" aria-pressed="${k === 'expense'}">Expenses</button>
          <button type="button" data-set-cat-kind="income" aria-pressed="${k === 'income'}">Income</button>
        </div>
        <input type="hidden" name="kind" value="${esc(k)}">
      </div>`}
      <fieldset class="field">
        <legend class="field-label">Icon</legend>
        <div class="icon-grid">
          ${S.SPEND_ICONS.map((key) => `
          <label class="icon-choice"><input type="radio" name="icon" value="${key}"${key === c.icon ? ' checked' : ''} aria-label="${esc(key)}">
            <span class="spend-tile" aria-hidden="true" style="--c:${spendColour(c.slot)}">${spendGlyph(key)}</span></label>`).join('')}
        </div>
      </fieldset>
      <fieldset class="field">
        <legend class="field-label">Colour</legend>
        <div class="swatch-grid">
          ${slots.map((s) => `
          <label class="swatch-choice"><input type="radio" name="slot" value="${s}"${s === c.slot ? ' checked' : ''}
            aria-label="${esc(s >= 0 ? S.SLOT_NAMES[s] : 'Grey')}"><span style="background:${spendColour(s)}"></span></label>`).join('')}
        </div>
        <p class="field-hint">Each colour was checked so neighbours on the chart stay apart for colour blind eyes.</p>
      </fieldset>
      <div class="form-actions">
        <button type="button" class="button" data-action="${returnTo ? 'category-back' : 'manage-categories'}">Cancel</button>
        <button type="submit" class="button is-primary">${existing ? 'Save changes' : 'Add category'}</button>
      </div>
      ${existing && !fixed ? `<button type="button" class="button is-danger is-block" style="margin-top:10px"
          data-action="delete-category" data-arg="${esc(existing.id)}">${icon.trash}Delete this category</button>` : ''}
    </form>`);

  const sheet = byId('sheet');
  const form = sheet.querySelector('form');
  const paint = () => {
    const slot = Number(form.querySelector('input[name="slot"]:checked').value);
    const glyph = form.querySelector('input[name="icon"]:checked').value;
    form.querySelectorAll('.icon-choice .spend-tile').forEach((t) => { t.style.setProperty('--c', spendColour(slot)); });
    form.querySelector('[data-preview]').innerHTML = spendTile({ slot, icon: glyph }, 'large');
  };
  form.addEventListener('change', (event) => {
    if (event.target.name === 'slot' || event.target.name === 'icon') paint();
  });
  sheet.querySelectorAll('[data-set-cat-kind]').forEach((button) => {
    button.addEventListener('click', () => {
      sheet.querySelectorAll('[data-set-cat-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
      form.querySelector('input[name="kind"]').value = button.dataset.setCatKind;
    });
  });
}

function handleCategorySubmit(form) {
  clearErrors(form);
  const data = new FormData(form);
  const id = form.dataset.arg || null;
  const existing = id ? spendCategoryById(id) : null;
  const kind = existing ? existing.kind : (data.get('kind') === 'income' ? 'income' : 'expense');
  const name = String(data.get('name') || '').trim().replace(/\s+/g, ' ');
  if (!name) { setFieldError(form, 'name', 'Give the category a name.'); return; }
  if (spendCategories(kind).some((c) => c.id !== id && c.name.toLowerCase() === name.toLowerCase())) {
    setFieldError(form, 'name', 'There is already a category with that name.');
    return;
  }
  const iconKey = S.SPEND_ICONS.includes(String(data.get('icon'))) ? String(data.get('icon')) : 'dots';
  const slotRaw = Number(data.get('slot'));
  const slot = Number.isInteger(slotRaw) && slotRaw >= -1 && slotRaw < S.SPEND_SLOTS ? slotRaw : -1;
  let newId = id;
  commit((draft) => {
    if (existing) {
      Object.assign(draft.spendCategories.find((c) => c.id === id), { name, icon: iconKey, slot });
    } else {
      newId = nextId('sc');
      // Kept just ahead of Other, which stays last in its group.
      const other = draft.spendCategories.findIndex((c) => c.id === (kind === 'expense' ? S.OTHER_EXPENSE_ID : S.OTHER_INCOME_ID));
      const item = { id: newId, name, kind, icon: iconKey, slot };
      if (other >= 0) draft.spendCategories.splice(other, 0, item);
      else draft.spendCategories.push(item);
    }
  }, { silent: true });
  const back = app.categoryReturn;
  app.categoryReturn = null;
  render();
  if (back) spendForm({ txId: back.txId, draft: { ...back, kind, categoryId: newId } });
  else categoriesSheet();
}

/* ---------------- Settings ---------------- */

function settingsRow({ action, arg, glyph, title, sub, danger = false }) {
  return `
    <button type="button" class="list-row${danger ? ' row-danger' : ''}" data-action="${esc(action)}"${arg ? ` data-arg="${esc(arg)}"` : ''}>
      <span class="row-icon">${glyph}</span>
      <span class="row-main">
        <span class="row-title">${esc(title)}</span>
        ${sub ? `<span class="row-sub">${esc(sub)}</span>` : ''}
      </span>
      <span class="row-chevron">${icon.chevron}</span>
    </button>`;
}

function renderSettings() {
  const host = byId('view-settings');
  const days = store.daysSinceExport(app.state, todayISO());
  const theme = app.state.settings.theme || 'system';
  const archived = app.state.accounts.filter((a) => a.archived);
  const exported = days === null ? 'Never exported'
    : days === 0 ? 'Last exported today' : `Last exported ${days} day${days === 1 ? '' : 's'} ago`;

  const overdue = days === null || days >= 30;
  const notice = !app.state.transactions.length ? '' : `
    <section class="notice-card${overdue ? '' : ' is-calm'}" aria-label="Backup">
      <span class="notice-icon">${overdue ? icon.alert : icon.check}</span>
      <p class="notice-title">${esc(days === null ? 'You have never exported a backup'
    : overdue ? `Your last backup was ${days} days ago` : exported)}</p>
      <p class="notice-body">${overdue
    ? 'A backup is one file you can keep anywhere. It is the only way back if this browser is cleared.'
    : 'Export again after a big change, so the file stays current.'}</p>
      ${overdue ? '<button type="button" class="button is-primary is-small" data-action="export-json">Export now</button>' : ''}
    </section>`;

  host.innerHTML = `
    <h2 class="page-title">Settings</h2>
    ${notice}
    <div class="section-head"><h2 class="section-title">Backup</h2></div>
    <div class="list-group">
      ${settingsRow({ action: 'export-json', glyph: icon.download, title: 'Export to JSON', sub: `A complete backup. ${exported}.` })}
      ${settingsRow({ action: 'export-csv', glyph: icon.table, title: 'Export to CSV', sub: 'Every entry, for Excel or Numbers' })}
      ${settingsRow({ action: 'import-json', glyph: icon.upload, title: 'Import from JSON', sub: 'Replaces what is here with a backup' })}
    </div>

    <div class="section-head"><h2 class="section-title">Appearance</h2></div>
    <div class="card">
      <p class="field-label" id="theme-label" style="margin-bottom:8px">Theme</p>
      <div class="segmented" role="group" aria-labelledby="theme-label">
        ${['system', 'dark', 'light'].map((value) => `
          <button type="button" data-action="set-theme" data-value="${value}" aria-pressed="${theme === value}">
            ${{ system: 'Automatic', dark: 'Dark', light: 'Light' }[value]}</button>`).join('')}
      </div>
      <p class="field-hint" style="margin-top:8px">Automatic follows your phone, and uses dark when it has no preference.</p>
    </div>

    <div class="section-head"><h2 class="section-title">Spending</h2></div>
    <div class="list-group">
      ${settingsRow({ action: 'manage-categories', glyph: icon.sliders, title: 'Spending categories', sub: `${spendCategories('expense').length} for expenses, ${spendCategories('income').length} for income` })}
    </div>

    <div class="section-head"><h2 class="section-title">Accounts and prices</h2></div>
    <div class="list-group">
      ${settingsRow({ action: 'add-account', glyph: icon.plus, title: 'Add an account' })}
      ${settingsRow({ action: 'refresh-prices', glyph: icon.refresh, title: 'Refresh prices now', sub: 'Keeps your typed price if it fails' })}
      ${archived.map((a) => settingsRow({ action: 'open-account', arg: a.id, glyph: icon.archive, title: a.name, sub: 'Archived' })).join('')}
    </div>

    <div class="section-head"><h2 class="section-title">Sample data</h2></div>
    <div class="list-group">
      ${settingsRow({ action: 'load-demo', glyph: icon.sparkle, title: 'Load demo data', sub: 'Twelve months of made up activity' })}
      ${settingsRow({ action: 'clear-all', glyph: icon.trash, title: 'Clear all data', danger: true })}
    </div>

    <div class="section-head"><h2 class="section-title">About</h2></div>
    <div class="card">
      <p class="muted" style="font-size:14.5px">Phthalo stores everything in this browser and nowhere else.
        Nothing is uploaded and there is no account. If the browser data is cleared, an exported backup
        is the only way back, so export one now and then.
        ${app.state.accounts.length} accounts and ${app.state.transactions.length} entries are stored here.</p>
    </div>`;
}

/* ---------------- Plan ---------------- */

const monthText = (index) => monthLabel(P.monthFromIndex(index));
const pounds = (pence) => formatMoney(pence, { showPence: false });

/** "3 months", "1 year", "2 years and 5 months". */
function spanText(months) {
  const years = Math.floor(months / 12);
  const rest = months % 12;
  const part = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (!years) return part(rest, 'month');
  return rest ? `${part(years, 'year')} and ${part(rest, 'month')}` : part(years, 'year');
}

const PLAN_CHIPS = {
  ahead: ['is-good', 'trendUp', 'Ahead of plan'],
  behind: ['is-bad', 'alert', 'Behind plan'],
  'on plan': ['is-info', 'check', 'On plan'],
  'not started': ['', 'clock', 'Not started'],
  'not linked': ['is-warn', 'info', 'Nothing to compare yet']
};

/** A status always carries an icon and words, never colour alone. */
function chip([tone, glyph, text]) {
  return `<span class="status ${tone}">${icon[glyph]}${esc(text)}</span>`;
}

function planSentence(status) {
  const t = status.today;
  if (t.status === 'not started') return `The plan starts in ${monthText(status.baseline.startIndex)}. Until then there is nothing to compare.`;
  if (t.status === 'not linked') return 'Link a line to one of your accounts, and record something in it, to compare the plan with your real money.';
  const plan = `the ${pounds(t.planPence)} the plan has for these lines today`;
  if (t.status === 'ahead') return `${pounds(t.differencePence)} more than ${plan}.`;
  if (t.status === 'behind') return `${pounds(-t.differencePence)} less than ${plan}.`;
  return `Within ${pounds(t.tolerancePence)} of ${plan}.`;
}

/** What a milestone row says, worked out from its planned and forecast months. */
function milestoneWords(m, compare) {
  if (m.done) return { chip: ['is-good', 'check', 'Done'], sub: m.planIndex === null ? 'Not in the plan' : `Planned for ${monthText(m.planIndex)}` };
  if (!compare) {
    return m.planIndex === null
      ? { chip: ['is-warn', 'alert', 'Not reached'], sub: 'Not reached within the plan' }
      : { chip: ['', 'clock', 'Planned'], sub: monthText(m.planIndex) };
  }
  if (m.planIndex === null && m.forecastIndex === null) return { chip: ['is-warn', 'alert', 'Not reached'], sub: 'Not reached within the plan' };
  if (m.planIndex === null) return { chip: ['is-good', 'trendUp', 'Now in reach'], sub: `Not in the plan, now on course for ${monthText(m.forecastIndex)}` };
  if (m.forecastIndex === null) return { chip: ['is-bad', 'alert', 'Off course'], sub: `Planned for ${monthText(m.planIndex)}, not reached on current figures` };
  const diff = m.forecastIndex - m.planIndex;
  if (diff === 0) return { chip: ['is-info', 'check', 'On course'], sub: monthText(m.planIndex) };
  if (diff < 0) return { chip: ['is-good', 'trendUp', `${spanText(-diff)} early`], sub: `${monthText(m.forecastIndex)}, planned for ${monthText(m.planIndex)}` };
  return { chip: ['is-bad', 'alert', `${spanText(diff)} late`], sub: `${monthText(m.forecastIndex)}, planned for ${monthText(m.planIndex)}` };
}

function lineName(plan, id) {
  const line = plan.lines.find((l) => l.id === id);
  return line ? line.name : 'nowhere';
}

/** The purchase, as the forecast now has it, or as planned. */
function purchaseCard(plan, status, compare) {
  const forecastBuy = compare && status.forecast ? status.forecast.purchase : null;
  const bought = forecastBuy || status.baseline.purchase;
  const purchase = plan.purchase;
  if (!bought) {
    return `<article class="card">
      <h2 class="card-title">The house</h2>
      <p class="muted" style="margin-top:8px;font-size:14.5px">${esc(`The purchase is set for ${monthLabel(purchase.month)}, which is outside the plan's ${plan.years} years.`)}</p>
    </article>`;
  }
  const pots = purchase.depositLines.map((id) => lineName(plan, id)).join(' and ') || 'no deposit pot';
  const savings = bought.leftoverTo ? lineName(plan, bought.leftoverTo) : null;
  const notes = [];
  if (bought.costsShortPence > 0 || bought.fromSavingsPence > 0) {
    let text = `The buying costs need ${pounds(bought.costsPence)} in cash, and a Lifetime ISA can only go toward the price. `
      + `The ${pots} holds ${pounds(Math.max(0, bought.cashPence))}`;
    if (bought.fromSavingsPence > 0) text += `, so ${pounds(bought.fromSavingsPence)} comes out of ${savings}`;
    if (bought.costsShortPence > 0) text += `${bought.fromSavingsPence > 0 ? ' and' : ', so'} ${pounds(bought.costsShortPence)} is not covered by any pot${savings ? `, which leaves ${savings} below zero` : ''}`;
    notes.push(`${text}.`);
  }
  if (bought.depositShortPence > 0) {
    notes.push(`The deposit is ${pounds(bought.depositShortPence)} short of the ${purchase.minDepositPct}% a lender asks for.`);
  }
  const leftover = bought.leftoverPence > 0 && savings
    ? `<p class="chart-note">${esc(`${pounds(bought.leftoverPence)} left in the ${pots} moves to ${savings}.`)}</p>` : '';
  const split = [];
  if (bought.lisaPence > 0) split.push(`${pounds(bought.lisaPence)} from the Lifetime ISA`);
  if (bought.topUpPence > 0) split.push(`${pounds(bought.topUpPence)} from the ${pots}`);
  const facts = [
    ['Price', pounds(bought.pricePence)],
    ['Deposit', `${pounds(bought.depositPence)}, ${Math.round(bought.depositPct)}%`],
    ['Mortgage', `${pounds(bought.mortgagePence)}, ${Math.round(bought.loanToValuePct)}%`],
    ['Each month', `${pounds(bought.monthlyPaymentPence)}${bought.overpaymentPence ? ` plus ${pounds(bought.overpaymentPence)} extra` : ''}`],
    ['Buying costs', pounds(bought.costsPence)],
    ['Interest rate', `${purchase.mortgageRatePct}% over ${purchase.mortgageYears} years`]
  ];
  return `<article class="card">
    <div class="card-head"><div>
      <h2 class="card-title">${esc(`The house, ${monthText(bought.index)}`)}</h2>
      <p class="card-subtitle">${forecastBuy ? 'On current figures' : 'As planned'}</p>
    </div></div>
    <dl class="info-grid">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
    ${split.length ? `<p class="chart-note">${esc(`The deposit is ${split.join(' and ')}.`)}</p>` : ''}
    ${notes.map((n) => `<div class="plan-alert">${icon.alert}<p>${esc(n)}</p></div>`).join('')}
    ${leftover}
  </article>`;
}

/** Real balances on a past date for the keys that are linked, in the plan's terms. */
function actualOn(plan, dateISO) {
  return P.linkedActuals(plan, app.state, dateISO);
}

function yearCard(plan, status, today) {
  const rows = P.yearlyCheckpoints(plan, status.baseline);
  if (!rows.length) return '';
  const nowMonth = today.slice(0, 7);
  const current = rows.find((r) => r.month > nowMonth) || rows[rows.length - 1];
  const chosen = rows.find((r) => r.year === app.planYear) || current;
  const forecastPoint = status.forecast ? P.pointAt(status.forecast, chosen.month) : null;
  const past = !forecastPoint && chosen.month <= nowMonth;
  const actual = past ? actualOn(plan, `${chosen.month}-01`) : null;
  const keys = P.planKeys(plan);
  const debt = (key) => key === 'mortgage' || (plan.lines.find((l) => l.id === key) || {}).kind === 'debt';
  const signed = (key, v) => (debt(key) ? -Math.max(0, v) : v);
  const other = (key) => {
    if (forecastPoint) return signed(key, forecastPoint.values[key] || 0);
    if (actual && actual[key] !== null) return signed(key, actual[key]);
    return null;
  };
  const shown = keys.filter((key) => (chosen.values[key] || 0) !== 0 || (other(key) || 0) !== 0);
  const otherHead = forecastPoint ? 'Forecast' : (past ? 'You' : '');
  const totalOther = forecastPoint ? forecastPoint.netWorthPence : null;
  return `<article class="card">
    <h2 class="card-title">Year by year</h2>
    <div class="field" style="margin:12px 0 4px">
      <label for="plan-year">At the end of</label>
      <select class="select" id="plan-year" data-change="plan-year">
        ${rows.map((r) => `<option value="${r.year}"${r.year === chosen.year ? ' selected' : ''}>${esc(`Year ${r.year}, ${monthText(r.index - 1)}`)}</option>`).join('')}
      </select>
    </div>
    <table class="data-table">
      <caption class="visually-hidden">${esc(`Every line at the end of year ${chosen.year}`)}</caption>
      <thead><tr><th scope="col">Line</th><th scope="col">Plan</th>${otherHead ? `<th scope="col">${otherHead}</th>` : ''}</tr></thead>
      <tbody>
        ${shown.map((key) => `<tr><td>${esc(P.keyName(plan, key))}</td><td>${esc(pounds(signed(key, chosen.values[key] || 0)))}</td>${otherHead ? `<td>${esc(other(key) === null ? 'Not linked' : pounds(other(key)))}</td>` : ''}</tr>`).join('')}
        <tr class="is-total"><td>Net worth</td><td>${esc(pounds(chosen.netWorthPence))}</td>${otherHead ? `<td>${esc(totalOther === null ? '' : pounds(totalOther))}</td>` : ''}</tr>
      </tbody>
    </table>
    ${past ? '<p class="chart-note">For a year that has ended, the right hand column is the real balance of each linked account.</p>' : ''}
  </article>`;
}

function lineSummary(line) {
  const parts = [];
  if (line.kind === 'debt') {
    parts.push(`${pounds(line.startPence)} at ${line.aprPct}% APR`, `${pounds(line.paymentPence)} a month`);
  } else {
    parts.push(`${pounds(line.startPence)} at the start`);
    if (line.growthPct) parts.push(`${line.growthPct}% a year`);
    if (line.lisa) parts.push('Lifetime ISA');
    const n = line.phases.length;
    parts.push(n ? `${n} monthly amount${n === 1 ? '' : 's'}` : 'No monthly amounts');
  }
  parts.push(line.accountIds.length ? 'Linked' : 'Not linked');
  return parts.join(' · ');
}

function lineGlyph(line) {
  if (line.kind === 'debt') return categoryGlyph('debt');
  if (line.lisa) return categoryGlyph('property');
  return categoryGlyph(line.growthPct ? 'investments' : 'cash');
}

function emptyPlan() {
  return `
    <div class="empty" style="margin-top:8px">
      <p class="empty-title">Plan the years ahead</p>
      <p class="empty-body">Set out what goes into each pot every month, when a loan clears and when you buy a house.
        The app works it through month by month and checks your accounts against it.</p>
      <div class="plan-start">
        <button type="button" class="button is-primary" data-action="plan-create" data-arg="house">Set up the house plan</button>
        <button type="button" class="button" data-action="plan-create" data-arg="blank">Start a blank plan</button>
      </div>
      <p class="field-hint" style="margin-top:14px">The house plan is the ten year plan to buy in October 2031,
        linked to your accounts. Every figure in it can be changed.</p>
    </div>`;
}

function renderPlan() {
  const host = byId('view-plan');
  const plan = app.state.plan;
  if (!plan) { host.innerHTML = emptyPlan(); return; }
  try {
    drawPlan(host, plan);
  } catch (error) {
    // A plan that cannot be worked out should never cost the rest of the app.
    host.innerHTML = `
      <p class="chart-error" style="margin-top:8px">${esc(`The plan could not be worked out (${error.message}). Your accounts and entries are safe.`)}</p>
      <button type="button" class="button is-block is-quiet-danger" data-action="plan-delete" style="margin-top:12px">${icon.trash}Delete the plan</button>`;
  }
}

const YEAR_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
function yearsWord(n) { return YEAR_WORDS[n] || String(n); }

/** The colour family of a plan line's tile, matching the account categories. */
function lineTone(line) {
  if (line.kind === 'debt') return 'debt';
  if (line.lisa) return 'property';
  return line.growthPct ? 'investments' : 'cash';
}

/** When a monthly amount starts or ends, in words. */
function whenWords(plan, cond) {
  if (Number.isFinite(cond)) return monthText(cond);
  if (cond && cond.type === 'purchase') return 'the purchase';
  if (cond && cond.type === 'cleared') return `${lineName(plan, cond.line)} is cleared`;
  return '';
}

/** A plan line in one sentence, as in the design: what goes in and when. */
function lineSentence(plan, line) {
  if (line.kind === 'debt') {
    return `${pounds(line.startPence)} at ${line.aprPct}%, ${pounds(line.paymentPence)} a month`;
  }
  const parts = [];
  const last = line.phases.length - 1;
  line.phases.forEach((phase, i) => {
    const amount = line.lisa && phase.amountPence * 12 >= 400000 ? 'the £4,000 limit' : `${pounds(phase.amountPence)} a month`;
    const from = phase.start !== undefined && phase.start !== null ? whenWords(plan, phase.start) : '';
    parts.push(`${i > 0 && i === last ? 'then ' : ''}${amount}${from ? ` from ${from}` : ''}`);
  });
  const caps = [...new Set(line.phases.map((p) => p.capPence).filter(Number.isFinite))];
  if (caps.length) parts.push(`up to ${caps.map((c) => pounds(c)).join(', then ')}`);
  if (!parts.length) parts.push(`${pounds(line.startPence)}, nothing added each month`);
  if (line.growthPct) parts.push(`growing ${line.growthPct}% a year`);
  return parts.join(', ');
}

/** The purchase, large, at the top of the plan: when, how far away, and the three numbers that matter. */
function planHero(plan, status, compare) {
  if (!plan.purchase) return '';
  const forecastBuy = compare && status.forecast ? status.forecast.purchase : null;
  const bought = forecastBuy || status.baseline.purchase;
  if (!bought) return '';
  const away = bought.index - status.nowIndex;
  const when = away > 0 ? `${spanText(away)} away` : away === 0 ? 'This month' : 'Bought';
  return `
    <section class="card plan-hero">
      <div class="plan-hero-head">
        <span class="plan-hero-tile">${categoryGlyph('property')}</span>
        <div>
          <p class="plan-hero-kicker">${forecastBuy ? 'Buy the house in' : 'The plan buys the house in'}</p>
          <p class="plan-hero-when">${esc(monthText(bought.index))}</p>
        </div>
      </div>
      <p class="plan-hero-away"><span>${esc(when)}</span></p>
      <div class="plan-hero-stats">
        <div><p>Price</p><p>${esc(pounds(bought.pricePence))}</p></div>
        <div><p>${esc(`Deposit, ${Math.round(bought.depositPct)}%`)}</p><p>${esc(pounds(bought.depositPence))}</p></div>
        <div><p>Costs</p><p>${esc(pounds(bought.costsPence))}</p></div>
      </div>
    </section>`;
}

/**
 * The milestones as a timeline: the start, what is done, a marker for
 * today, then what comes next, each with its own month and status chip.
 */
function planTimeline(plan, status, compare) {
  if (!status.milestones.length) return '';
  const startIndex = status.baseline.startIndex;
  const at = (m) => {
    if (m.done) return m.planIndex === null ? -Infinity : m.planIndex;
    const i = compare ? m.forecastIndex : m.planIndex;
    return i === null ? Infinity : i;
  };
  const items = status.milestones.map((m) => ({ m, at: at(m) })).sort((a, b) => a.at - b.at);
  const node = (state, date, title, extra = '') => `
      <li class="timeline-item is-${state}">
        <span class="timeline-dot" aria-hidden="true"></span>
        <div class="timeline-body"><p class="timeline-date">${esc(date)}</p><p class="timeline-title">${esc(title)}</p>${extra}</div>
      </li>`;
  const out = [node(status.nowIndex >= startIndex ? 'done' : 'next', monthText(startIndex), 'The plan starts')];
  let placedToday = status.nowIndex < startIndex;
  for (const { m, at: when } of items) {
    if (!placedToday && !m.done && when > status.nowIndex) {
      out.push(node('today', 'Today', `You are here, ${spanText(Math.max(0, status.nowIndex - startIndex))} in`));
      placedToday = true;
    }
    const words = milestoneWords(m, compare);
    out.push(node(m.done ? 'done' : 'next', words.sub, m.title, `<p class="timeline-chip">${chip(words.chip)}</p>`));
  }
  if (!placedToday) out.push(node('today', 'Today', `You are here, ${spanText(Math.max(0, status.nowIndex - startIndex))} in`));
  return `<article class="card">
      <h2 class="card-title">Milestones</h2>
      <ol class="timeline">${out.join('')}</ol>
    </article>`;
}

function drawPlan(host, plan) {
  const today = todayISO();
  const status = P.planStatus(plan, app.state, today);
  const series = P.planSeries(plan, app.state, today, status);
  const t = status.today;
  const compare = t.status !== 'not started' && t.status !== 'not linked';
  const startIndex = P.monthIndex(plan.startMonth);
  const endIndex = startIndex + (plan.years * 12);
  const baselineEnd = status.baseline.points[status.baseline.points.length - 1].netWorthPence;
  const forecastEnd = compare && status.forecast ? status.forecast.points[status.forecast.points.length - 1].netWorthPence : null;

  let title;
  if (forecastEnd === null) title = `The plan reaches ${formatMoneyCompact(baselineEnd)} by ${monthText(endIndex)}`;
  else {
    const gap = forecastEnd - baselineEnd;
    const near = Math.max(50000, Math.round(Math.abs(baselineEnd) * 0.01));
    if (Math.abs(gap) <= near) title = `On course for ${formatMoneyCompact(forecastEnd)} by ${monthText(endIndex)}`;
    else title = `Heading for ${formatMoneyCompact(forecastEnd)} by ${monthText(endIndex)}, ${formatMoneyCompact(Math.abs(gap))} ${gap > 0 ? 'above' : 'below'} the plan`;
  }

  // The chart's table twin: each plan year end, against where you are or are heading.
  const yours = new Map([...series.you, ...series.forecast].filter((p) => p.date.endsWith('-01')).map((p) => [p.date.slice(0, 7), p.valuePence]));
  const tableRows = P.yearlyCheckpoints(plan, status.baseline).map((r) => ({
    month: P.monthFromIndex(r.index - 1),
    planPence: r.netWorthPence,
    forecastPence: compare && yours.has(r.month) ? yours.get(r.month) : null
  }));

  const linkedRows = status.perLine.filter((r) => r.actualPence !== null);
  // Lines the plan has nothing in yet, such as the house before it is bought, need no mention.
  const notCompared = status.perLine.filter((r) => r.actualPence === null && (r.linked || r.planPence !== 0))
    .map((r) => `${r.name} (${r.linked ? 'nothing recorded yet' : 'not linked'})`);
  const signed = (r, v) => (r.debt ? -Math.max(0, v) : v);
  const todayCard = status.nowIndex >= startIndex ? `
    <article class="card">
      <h2 class="card-title">Today, line by line</h2>
      ${linkedRows.length ? `<table class="data-table" style="margin-top:10px">
        <caption class="visually-hidden">Each linked line today against the plan</caption>
        <thead><tr><th scope="col">Line</th><th scope="col">You</th><th scope="col">Plan</th></tr></thead>
        <tbody>${linkedRows.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(pounds(signed(r, r.actualPence)))}</td><td>${esc(pounds(signed(r, r.planPence)))}</td></tr>`).join('')}</tbody>
      </table>` : ''}
      ${notCompared.length ? `<p class="chart-note">${esc(`Not compared: ${notCompared.join(', ')}. The forecast uses the plan's own figures for these.`)}</p>` : ''}
      ${status.outside.length ? `<p class="chart-note">${esc(`Not in the plan: ${status.outside.map((a) => `${a.name} ${pounds(a.debt ? -a.valuePence : a.valuePence)}`).join(', ')}.`)}</p>` : ''}
    </article>` : '';

  const milestones = planTimeline(plan, status, compare);

  host.innerHTML = `
    <div class="page-head">
      <div>
        <h2 class="page-title">${esc(plan.name)}</h2>
        <p class="page-sub">${esc(`A ${yearsWord(plan.years)} year plan, worked out month by month`)}</p>
      </div>
      <button type="button" class="pill-button" data-action="plan-settings" aria-label="Edit the plan's name, start and length">${icon.edit}Edit</button>
    </div>
    <div class="plan-layout">
      <div class="plan-main">
        ${planHero(plan, status, compare)}

        <article class="card plan-status-card">
          <div class="card-head">
            <div><h2 class="card-title">Against the plan today</h2>
              <p class="card-subtitle">${esc(`${monthText(startIndex)} to ${monthText(endIndex)}`)}</p></div>
            ${chip(PLAN_CHIPS[t.status])}
          </div>
          ${compare ? `<p class="stat-label">Linked accounts today</p>
            <p class="stat-big">${esc(formatMoney(t.actualPence))}</p>
            <p class="muted" style="font-size:14.5px;margin-top:4px">${esc(planSentence(status))}</p>`
    : `<p class="muted" style="font-size:14.5px">${esc(planSentence(status))}</p>`}
        </article>

        <article class="card" id="plan-chart-card">
          <div class="card-head"><div>
            <h2 class="card-title">${esc(title)}</h2>
            <p class="card-subtitle">Plan against real money: net worth, counting the house at its value less the mortgage</p>
          </div></div>
          ${plan.lines.length ? `<p class="hero-readout" data-readout data-default="Touch the chart to read any month" style="margin-top:0">Touch the chart to read any month</p>
          <div data-scrub id="plan-chart"></div>
          ${planTable(tableRows)}` : '<div class="chart-empty"><p class="chart-empty-title">Nothing in the plan yet</p><p class="chart-empty-hint">Add a line below for each pot of money or debt.</p></div>'}
        </article>

        ${plan.lines.length ? `<div class="list-group plan-lines" aria-label="The lines of the plan">
          ${plan.lines.map((line) => `
          <button type="button" class="list-row plan-line-row" data-action="plan-line" data-arg="${esc(line.id)}">
            <span class="row-icon plan-line-tile is-${lineTone(line)}">${lineGlyph(line)}</span>
            <span class="row-main"><span class="plan-line-name">${esc(line.name)}</span><span class="plan-line-text">${esc(lineSentence(plan, line))}</span></span>
            <span class="row-end">${icon.chevron}</span>
          </button>`).join('')}
        </div>` : ''}

        ${milestones}

        ${plan.purchase ? purchaseCard(plan, status, compare) : ''}
      </div>
      <div class="plan-side">
        ${todayCard}
        ${plan.lines.length ? yearCard(plan, status, today) : ''}

        <div class="section-head"><h2 class="section-title">Assumptions</h2></div>
        <div class="list-group is-wrapping">
          ${settingsRow({ action: 'plan-settings', glyph: icon.edit, title: 'Name, start and length', sub: `${monthText(startIndex)}, ${plan.years} years` })}
          ${settingsRow({ action: 'plan-line', glyph: icon.plus, title: 'Add a line', sub: 'A pot of money or a debt' })}
          ${settingsRow({ action: 'plan-purchase', glyph: categoryGlyph('property'), title: plan.purchase ? 'House purchase' : 'Add a house purchase',
    sub: plan.purchase ? `${monthLabel(plan.purchase.month)}, ${pounds(plan.purchase.pricePence)}` : 'A deposit, a mortgage and the buying costs' })}
        </div>

        <div class="card" style="margin-top:12px">
          <p class="info-card-title">How the plan is worked out</p>
          ${plan.notes ? `<p style="font-size:14.5px;margin-bottom:10px">${esc(plan.notes)}</p>` : ''}
          <ul class="plan-notes">
            <li>Each month runs in the same order: growth, then debt payments, then the monthly amounts, then the purchase.</li>
            <li>A Lifetime ISA takes up to £4,000 a tax year, counted from April, and the 25% bonus is added as money goes in. Anything over the limit moves on to the line it sends money to.</li>
            <li>At the purchase all of the Lifetime ISA goes toward the price. The buying costs come from the deposit pots, then from the line named for what is left over.</li>
            <li>The forecast starts next month from today's balance of each linked account, and uses the plan's own figures for anything not linked.</li>
            <li>A debt account only moves with what you record. Add each month's interest to it, or set it to the lender's statement, so it compares fairly with the plan.</li>
          </ul>
        </div>
        <button type="button" class="button is-block is-quiet-danger" data-action="plan-delete" style="margin-top:12px">${icon.trash}Delete the plan</button>
      </div>
    </div>`;

  const chartHost = byId('plan-chart');
  if (chartHost) {
    chartHost.innerHTML = planChart({
      planned: series.planned,
      you: compare ? series.you : [],
      forecast: compare ? series.forecast : [],
      today,
      width: contentWidth(chartHost),
      label: `${plan.name}: net worth in the plan${compare ? ', where you have been, and the forecast from today' : ''}`
    });
    attachScrub(chartHost, byId('plan-chart-card').querySelector('[data-readout]'));
  }
}

/** The small plan card on Home: where you stand and what comes next. */
function homePlanCard(today) {
  const plan = app.state.plan;
  if (!plan) return '';
  const status = P.planStatus(plan, app.state, today);
  const t = status.today;
  const compare = t.status !== 'not started' && t.status !== 'not linked';
  const next = status.milestones.find((m) => !m.done && (compare ? m.forecastIndex : m.planIndex) !== null);
  const when = next ? (compare ? next.forecastIndex : next.planIndex) : null;
  let line;
  if (t.status === 'ahead') line = `${pounds(t.differencePence)} ahead of the plan today`;
  else if (t.status === 'behind') line = `${pounds(-t.differencePence)} behind the plan today`;
  else if (t.status === 'on plan') line = 'Level with the plan today';
  else line = planSentence(status);
  return `
    <button type="button" class="plan-card" data-action="go" data-view="plan">
      <span class="plan-card-head"><span class="plan-card-name">${esc(plan.name)}</span>${chip(PLAN_CHIPS[t.status])}</span>
      <span class="plan-card-line">${esc(line)}</span>
      ${next ? `<span class="plan-card-next">${esc(`Next: ${next.title}, ${monthText(when)}`)}</span>` : ''}
    </button>`;
}

/** This month's spending on Home: the total, the split and the biggest categories. */
function homeSpendCard(today, where = '') {
  if (!S.spendAccounts(activeAccounts(app.state)).length) return '';
  const range = S.periodRange('month', today);
  const summary = S.spendingSummary(app.state, { kind: 'expense', start: range.start, end: range.end });
  const month = range.label.split(' ')[0];
  if (!summary.totalPence) {
    const ever = app.state.transactions.some((t) => t.spendCategoryId);
    return `
    <button type="button" class="plan-card spend-home ${where}" data-action="go" data-view="spending">
      <span class="plan-card-head"><span class="plan-card-name">Spending</span><span class="plan-card-figure">£0.00</span></span>
      <span class="plan-card-next">${esc(ever ? `Nothing spent in ${month} yet.` : 'Record what leaves your current account and see where it goes.')}</span>
    </button>`;
  }
  const order = spendCategories('expense').map((c) => c.id);
  const parts = summary.rows.filter((r) => r.pence > 0)
    .sort((a, b) => order.indexOf(a.category.id) - order.indexOf(b.category.id));
  const top = summary.rows.slice(0, 3).map((r) => `${r.category.name} ${formatMoney(r.pence)}`).join(', ');
  return `
    <button type="button" class="plan-card spend-home ${where}" data-action="go" data-view="spending">
      <span class="plan-card-head"><span class="plan-card-name">Spent in ${esc(month)}</span><span class="plan-card-figure">${esc(formatMoney(summary.totalPence))}</span></span>
      <span class="share-bar is-tight" aria-hidden="true">${parts.map((r) => `<span style="flex:${r.pence} 1 0;background:${spendColour(r.category.slot)}"></span>`).join('')}</span>
      <span class="plan-card-next">${esc(`Most on ${top}`)}</span>
    </button>`;
}

/** The Home card must never take Home down with it. */
function planCardSafely(today) {
  try {
    return homePlanCard(today);
  } catch (error) {
    return `<p class="chart-error" style="margin-top:6px">${esc(`The plan could not be worked out (${error.message}). Open the Plan tab to change or delete it.`)}</p>`;
  }
}

/* ---------------- Account screen ---------------- */

function ring(fraction) {
  const r = 52;
  const c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(1, fraction));
  return `<svg viewBox="0 0 120 120" aria-hidden="true">
    <circle class="ring-track" cx="60" cy="60" r="${r}" stroke-width="10"/>
    ${f > 0 ? `<circle class="ring-fill" cx="60" cy="60" r="${r}" stroke-width="10"
      stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${(c * (1 - f)).toFixed(2)}"/>` : ''}
  </svg>`;
}

function goalOverview(account, entry, today) {
  const p = goalProgress(account, entry.valuePence, today);
  const isDebt = p.isDebt;
  const pct = p.exceeded ? Math.round(p.rawPercent) : Math.round(p.percent);

  let countdown;
  if (p.reached) countdown = `<span class="target-countdown is-positive">${p.exceeded ? 'Target passed' : 'Target reached'}</span>`;
  else if (p.overdue) countdown = `<span class="target-countdown is-negative">Passed ${esc(describeTimeRemaining(p.timeRemaining))}</span>`;
  else if (p.timeRemaining) countdown = `<span class="target-countdown">${esc(describeTimeRemaining(p.timeRemaining))} to go</span>`;
  else countdown = '';

  let rates = '';
  if (!p.reached && p.rates.achievable) {
    rates = `<div class="stat-trio">
      <div><p class="stat-label">Daily</p><p class="stat-mid">${esc(formatMoney(p.rates.perDayPence))}</p></div>
      <div><p class="stat-label">Weekly</p><p class="stat-mid">${esc(formatMoney(p.rates.perWeekPence))}</p></div>
      <div><p class="stat-label">Monthly</p><p class="stat-mid">${esc(formatMoney(p.rates.perMonthPence))}</p></div>
    </div>`;
  } else if (!p.reached && !p.rates.achievable) {
    rates = '<p class="muted" style="margin-top:16px;font-size:14.5px">The target date has passed, so no saving rate arrives on time. Edit the goal to set a new date.</p>';
  }

  let pace = '';
  if (p.pace && !p.reached && !p.overdue) {
    const diff = formatMoney(Math.abs(p.pace.differencePence));
    const words = p.pace.status === 'ahead' ? `${diff} ahead of a straight line to the target`
      : p.pace.status === 'behind' ? `${diff} behind a straight line to the target`
        : 'Level with a straight line to the target';
    pace = `<div style="margin-top:18px;display:grid;justify-items:center;gap:6px">
      ${statusChip(p.pace.status)}<p class="muted" style="font-size:13.5px">${esc(words)}</p></div>`;
  }

  const bigLabel = isDebt ? 'Owed' : 'Saved';
  const pair = isDebt
    ? [['Paid off', formatMoney(Math.max(0, p.startPence - p.currentPence))], ['Started at', formatMoney(p.startPence)]]
    : [['Remaining', formatMoney(p.remainingPence)], ['Goal', formatMoney(p.targetPence)]];

  return `
    <div class="goal-hero">
      <div class="ring" role="img" aria-label="${pct} percent of the goal reached">
        ${ring(p.fraction)}
        <div class="ring-centre">
          <span class="ring-percent">${pct}%</span>
          <span class="ring-caption">${isDebt ? 'paid off' : 'of goal'}</span>
        </div>
      </div>
      <p class="stat-label" style="margin-top:18px">${bigLabel}</p>
      <p class="stat-big">${esc(formatMoney(p.currentPence))}</p>
      <div class="stat-pair">
        ${pair.map(([k, v]) => `<div><p class="stat-label">${k}</p><p class="stat-mid">${esc(v)}</p></div>`).join('')}
      </div>
      ${p.targetDate ? `<div class="target">
        <span class="target-pill">${p.overdue ? 'Target was' : 'Target on'} ${esc(shortDate(p.targetDate))}</span>
        ${countdown}
      </div>` : ''}
      ${rates}
      ${pace}
    </div>`;
}

function plainOverview(account, entry) {
  const isDebt = account.type === 'liability';
  return `
    <div class="value-block">
      <p class="stat-label">${isDebt ? 'Owed' : 'Value'}</p>
      <p class="stat-big${isDebt && entry.valuePence > 0 ? ' is-negative' : ''}">${esc(formatMoney(isDebt ? -entry.valuePence : entry.valuePence))}</p>
      ${account.type === 'quantity' ? `<p class="value-sub">${esc(formatUnits(entry.unitsE8, 8))} ${esc(account.unit || 'units')} at ${esc(formatMoney(entry.pricePence))}</p>` : ''}
    </div>`;
}

function renderAccount() {
  const host = byId('view-account');
  const account = accountById(app.accountId);
  if (!account) return;
  const today = todayISO();
  const entry = balancesAt(app.state, today).get(account.id) || { valuePence: 0, unitsE8: 0, pricePence: 0 };
  const isDebt = account.type === 'liability';
  const isQuantity = account.type === 'quantity';
  const txs = sortedTransactions(app.state).filter((t) => t.accountId === account.id).reverse();
  const ordered = activeAccounts(app.state);
  const position = ordered.findIndex((a) => a.id === account.id);
  const tab = app.accountTab;

  let panel;
  if (tab === 'records') {
    panel = txs.length
      ? `<div class="list-group">${txs.map((tx) => recordRow(tx, account, { showAccount: false })).join('')}</div>
         <p class="page-intro" style="margin-top:12px">${txs.length} entr${txs.length === 1 ? 'y' : 'ies'}. Tap one to change or delete it.</p>`
      : `<div class="empty"><p class="empty-title">No entries yet</p>
          <p class="empty-body">Every amount added to or taken from ${esc(account.name)} is listed here.</p>
          <button type="button" class="button is-primary" data-action="new-tx" data-arg="${esc(account.id)}" data-dir="in">${icon.plus}Add the first entry</button></div>`;
  } else {
    const head = account.goal && !account.archived ? goalOverview(account, entry, today) : plainOverview(account, entry);

    let payoff = '';
    if (isDebt && entry.valuePence > 0) {
      const monthly = averageMonthlyRepayment(app.state, account.id, { today, windowMonths: 6 });
      const projection = projectPayoff(entry.valuePence, monthly, account.interestRatePct || 0, today);
      payoff = `<div class="info-card">
        <p class="info-card-title">When it clears</p>
        <p>${projection.months === null
    ? `No payoff date can be worked out: ${esc(projection.reason)}.${monthly > 0 ? ` You are paying about ${esc(formatMoney(monthly))} a month.` : ''}`
    : `At ${esc(formatMoney(monthly))} a month${account.interestRatePct ? ` and ${esc(account.interestRatePct)}% interest` : ''}, this clears in ${projection.months} month${projection.months === 1 ? '' : 's'}, around ${esc(longDate(projection.payoffDate))}.${projection.totalInterestPence ? ` That includes about ${esc(formatMoney(projection.totalInterestPence))} of interest.` : ''}`}</p>
      </div>`;
    }

    let holding = '';
    if (isQuantity) {
      holding = `<div class="info-card">
        <p class="info-card-title">Holding</p>
        <dl class="info-grid">
          <div><dt>Held</dt><dd>${esc(formatUnits(entry.unitsE8, 8))} ${esc(account.unit || 'units')}</dd></div>
          <div><dt>Price per ${esc(account.unit || 'unit')}</dt><dd>${esc(formatMoney(account.unitPricePence || 0))}</dd></div>
        </dl>
        <div class="price-editor">
          <div class="field">
            <label for="unit-price">New price</label>
            <input class="input" id="unit-price" type="text" inputmode="decimal" autocomplete="off"
                   value="${esc(((account.unitPricePence || 0) / 100).toFixed(2))}">
          </div>
          <button type="button" class="button is-primary" data-action="save-price" data-arg="${esc(account.id)}">Save</button>
        </div>
        <p class="field-hint" id="price-hint" style="margin-top:8px">${account.priceUpdatedAt
    ? `Updated ${esc(longDate(account.priceUpdatedAt))}, ${esc(account.priceSource === 'live' ? 'from the price service' : 'typed in')}.`
    : 'Never set. Type the price today, or the price you paid.'}</p>
      </div>`;
    }

    panel = `
      ${head}
      ${account.archived ? '' : `<div class="quick-actions">
        <button type="button" class="button is-primary" data-action="new-tx" data-arg="${esc(account.id)}" data-dir="in">${icon.plus}${isDebt ? 'Add to debt' : 'Add money'}</button>
        <button type="button" class="button" data-action="new-tx" data-arg="${esc(account.id)}" data-dir="out">${icon.minus}${isDebt ? 'Repay' : 'Withdraw'}</button>
      </div>`}
      <div class="info-card" id="account-chart-card">
        <p class="info-card-title">${isDebt ? 'Owed over time' : 'Value over time'}</p>
        <p class="hero-readout" data-readout data-default="Touch the line to see any day" style="margin-top:0">Touch the line to see any day</p>
        <div data-scrub id="account-chart"></div>
      </div>
      ${holding}
      ${payoff}
      <div class="section-head"><h2 class="section-title">Manage</h2></div>
      <div class="list-group">
        ${account.goal ? settingsRow({ action: 'edit-goal', arg: account.id, glyph: icon.flag, title: 'Edit goal' })
    : account.archived ? '' : settingsRow({ action: 'edit-goal', arg: account.id, glyph: icon.flag, title: 'Set a goal', sub: 'A target amount, and a date if you like' })}
        ${account.goal ? settingsRow({ action: 'clear-goal', arg: account.id, glyph: icon.close, title: 'Remove goal' }) : ''}
        ${settingsRow({ action: 'edit-account', arg: account.id, glyph: icon.edit, title: 'Edit account', sub: 'Name, category, unit or interest rate' })}
        ${account.archived ? '' : `
          <button type="button" class="list-row" data-action="move-account" data-arg="${esc(account.id)}" data-dir="up" ${position <= 0 ? 'disabled' : ''}>
            <span class="row-icon">${icon.up}</span><span class="row-main"><span class="row-title">Move up the list</span></span><span></span></button>
          <button type="button" class="list-row" data-action="move-account" data-arg="${esc(account.id)}" data-dir="down" ${position === -1 || position === ordered.length - 1 ? 'disabled' : ''}>
            <span class="row-icon">${icon.down}</span><span class="row-main"><span class="row-title">Move down the list</span></span><span></span></button>`}
        ${settingsRow({ action: 'toggle-archive', arg: account.id, glyph: icon.archive, title: account.archived ? 'Restore' : 'Archive', sub: account.archived ? 'Back into your totals' : 'Keeps its history, out of totals' })}
        ${settingsRow({ action: 'delete-account', arg: account.id, glyph: icon.trash, title: 'Delete this account', danger: true })}
      </div>`;
  }

  const kind = account.archived ? 'Archived' : isDebt ? 'Debt' : account.category;
  host.innerHTML = `
    <div class="detail-bar"><div class="detail-bar-inner">
      <button type="button" class="icon-button is-round" data-action="back" aria-label="Back">${icon.back}</button>
      <div class="detail-actions">
        <button type="button" class="pill-button" data-action="edit-account" data-arg="${esc(account.id)}" aria-label="Edit ${esc(account.name)}">${icon.edit}Edit</button>
        ${account.archived ? '' : `<button type="button" class="icon-button is-round" data-action="edit-goal" data-arg="${esc(account.id)}"
          aria-label="${account.goal ? 'Edit the goal' : 'Set a goal'}" title="${account.goal ? 'Edit the goal' : 'Set a goal'}">${icon.flag}</button>`}
      </div>
    </div></div>
    <div class="detail-head">
      ${account.archived ? `<span class="badge badge-archived is-large" aria-hidden="true">${icon.archive}</span>` : badge(isDebt ? 'Debt' : account.category, 'large')}
      <div><h1 class="detail-title">${esc(account.name)}</h1><p class="detail-kind">${esc(kind)}</p></div>
    </div>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" data-action="account-tab" data-tab="overview" aria-selected="${tab === 'overview'}">${account.goal ? 'Goal' : 'Overview'}</button>
      <button type="button" role="tab" data-action="account-tab" data-tab="records" aria-selected="${tab === 'records'}">Records</button>
    </div>
    <div role="tabpanel">${panel}</div>`;

  const chartHost = byId('account-chart');
  if (chartHost) {
    const series = accountSeries(app.state, account.id, { today }).map((p) => ({ date: p.date, value: p.valuePence }));
    if (series.length >= 2) {
      chartHost.innerHTML = lineChart({ series, width: contentWidth(chartHost), height: 150, label: `${account.name} over time` });
      attachScrub(chartHost, byId('account-chart-card').querySelector('[data-readout]'));
    } else {
      const card = byId('account-chart-card');
      card.querySelector('[data-readout]').remove();
      chartHost.innerHTML = '<div class="chart-empty"><p class="chart-empty-title">Not enough history yet</p><p class="chart-empty-hint">The line appears once there are entries on two different days.</p></div>';
    }
  }
}

/* ------------------------------------------------------------------ */
/* Crosshair scrubbing on line charts                                  */
/* ------------------------------------------------------------------ */

function attachScrub(container, readout) {
  if (!container || !readout) return;
  const svg = container.querySelector('svg[data-points]');
  if (!svg) return;
  let points;
  try { points = JSON.parse(svg.dataset.points); } catch { return; }
  if (!points.length) return;
  const group = svg.querySelector('.crosshair-group');
  const line = group.querySelector('line');
  const dot = group.querySelector('circle');
  let index = points.length - 1;

  const show = (i) => {
    index = Math.max(0, Math.min(points.length - 1, i));
    const [x, y, date, value, suffix] = points[index];
    line.setAttribute('x1', x);
    line.setAttribute('x2', x);
    dot.setAttribute('cx', x);
    dot.setAttribute('cy', y);
    group.setAttribute('visibility', 'visible');
    readout.textContent = '';
    const strong = document.createElement('strong');
    strong.textContent = formatMoney(value);
    readout.append(strong, document.createTextNode(suffix || ` on ${longDate(date)}`));
  };
  const nearest = (clientX) => {
    const box = svg.getBoundingClientRect();
    const scale = svg.viewBox.baseVal.width / (box.width || 1);
    const x = (clientX - box.left) * scale;
    let best = 0;
    for (let i = 1; i < points.length; i += 1) {
      if (Math.abs(points[i][0] - x) < Math.abs(points[best][0] - x)) best = i;
    }
    return best;
  };
  const reset = () => {
    group.setAttribute('visibility', 'hidden');
    readout.textContent = readout.dataset.default || '';
  };

  svg.setAttribute('tabindex', '0');
  svg.addEventListener('pointerdown', (e) => show(nearest(e.clientX)));
  svg.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) show(nearest(e.clientX));
  });
  svg.addEventListener('pointerleave', reset);
  svg.addEventListener('pointercancel', reset);
  svg.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') window.setTimeout(reset, 1400); });
  svg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); show(index - 1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); show(index + 1); }
    if (e.key === 'Home') { e.preventDefault(); show(0); }
    if (e.key === 'End') { e.preventDefault(); show(points.length - 1); }
    if (e.key === 'Escape') reset();
  });
  svg.addEventListener('blur', reset);
}

/* ------------------------------------------------------------------ */
/* Navigation                                                          */
/* ------------------------------------------------------------------ */

function goTo(view) {
  if (app.view === 'account' && history.state && history.state.phthalo === 'account') {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  app.view = view;
  app.accountId = null;
  render();
  window.scrollTo(0, 0);
}

function openAccount(id, tab = 'overview') {
  if (!accountById(id)) return;
  if (app.sheetOpen) closeSheet();
  if (app.view !== 'account') {
    app.previousView = app.view;
    history.pushState({ phthalo: 'account', id }, '', '#account');
  } else {
    history.replaceState({ phthalo: 'account', id }, '', '#account');
  }
  app.view = 'account';
  app.accountId = id;
  app.accountTab = tab;
  render();
  window.scrollTo(0, 0);
}

function leaveAccount() {
  app.view = TAB_VIEWS.includes(app.previousView) ? app.previousView : 'home';
  app.accountId = null;
  render();
  window.scrollTo(0, 0);
}

// The phone's own back gesture closes a sheet first, then the account screen.
window.addEventListener('popstate', (event) => {
  if (app.sheetOpen) {
    closeSheet();
    if (app.view === 'account' && app.accountId) {
      history.pushState({ phthalo: 'account', id: app.accountId }, '', '#account');
    }
    return;
  }
  const st = event.state;
  if (st && st.phthalo === 'account' && accountById(st.id)) {
    app.view = 'account';
    app.accountId = st.id;
    render();
  } else if (app.view === 'account') {
    leaveAccount();
  }
});

/* ------------------------------------------------------------------ */
/* Sheet                                                               */
/* ------------------------------------------------------------------ */

let lastFocus = null;

function openSheet(title, html) {
  if (!app.sheetOpen) lastFocus = document.activeElement;
  const sheet = byId('sheet');
  sheet.innerHTML = `
    <div class="sheet-grab" aria-hidden="true"></div>
    <div class="sheet-head">
      <h2 class="sheet-title" id="sheet-title">${esc(title)}</h2>
      <button type="button" class="icon-button" data-action="close-sheet" aria-label="Close">${icon.close}</button>
    </div>
    ${html}`;
  byId('sheet-backdrop').hidden = false;
  app.sheetOpen = true;
  const focusable = sheet.querySelector('input:not([type="hidden"]), select, textarea');
  if (focusable && window.matchMedia('(pointer: fine)').matches) focusable.focus();
  else sheet.focus({ preventScroll: true });
  sheet.scrollTop = 0;
}

function closeSheet() {
  byId('sheet-backdrop').hidden = true;
  byId('sheet').innerHTML = '';
  app.sheetOpen = false;
  if (lastFocus && document.body.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
  lastFocus = null;
}

function confirmSheet({ title, body, confirmLabel, danger = false, extraAction = null, onConfirm }) {
  app.pendingConfirm = onConfirm;
  openSheet(title, `
    <p class="sheet-body">${esc(body)}</p>
    ${extraAction ? `<button type="button" class="button is-block" data-action="${esc(extraAction.action)}" style="margin-bottom:10px">${icon.download}${esc(extraAction.label)}</button>` : ''}
    <div class="form-actions" style="margin-top:0">
      <button type="button" class="button" data-action="close-sheet">Cancel</button>
      <button type="button" class="button ${danger ? 'is-danger' : 'is-primary'}" data-action="run-confirm">${esc(confirmLabel)}</button>
    </div>`);
}

/* ------------------------------------------------------------------ */
/* Forms                                                               */
/* ------------------------------------------------------------------ */

function accountPicker() {
  const today = todayISO();
  const balances = balancesAt(app.state, today);
  const accounts = activeAccounts(app.state);
  if (!accounts.length) { accountForm(null); return; }
  openSheet('Add an entry to', `
    <div class="list-group">
      ${accounts.map((a) => {
    const entry = balances.get(a.id) || { valuePence: 0 };
    const isDebt = a.type === 'liability';
    return `<button type="button" class="list-row" data-action="new-tx" data-arg="${esc(a.id)}" data-dir="in">
          ${badge(isDebt ? 'Debt' : a.category, 'small')}
          <span class="row-main"><span class="row-title">${esc(a.name)}</span><span class="row-sub">${esc(a.category)}</span></span>
          <span class="row-end"><span class="row-amount">${esc(formatMoney(isDebt ? -entry.valuePence : entry.valuePence))}</span></span>
        </button>`;
  }).join('')}
    </div>`);
}

function accountForm(accountId) {
  const existing = accountId ? accountById(accountId) : null;
  const a = existing || { id: null, name: '', type: 'balance', category: 'Cash', unit: '', unitPricePence: 0, interestRatePct: '', note: '' };

  openSheet(existing ? `Edit ${existing.name}` : 'Add an account', `
    <form data-form="account" data-arg="${esc(accountId || '')}" novalidate>
      <div class="field">
        <label for="acc-name">Name</label>
        <input class="input" id="acc-name" name="name" type="text" value="${esc(a.name)}" maxlength="60" autocomplete="off" required>
        <p class="field-error" data-error="name" hidden></p>
      </div>
      <div class="field">
        <label for="acc-type">Type</label>
        <select class="select" id="acc-type" name="type" ${existing ? 'disabled' : ''}>
          <option value="balance"${a.type === 'balance' ? ' selected' : ''}>Balance, I record a value</option>
          <option value="quantity"${a.type === 'quantity' ? ' selected' : ''}>Quantity, I record units and a price</option>
          <option value="liability"${a.type === 'liability' ? ' selected' : ''}>Debt, money I owe</option>
        </select>
        ${existing ? '<p class="field-hint">The type cannot change once there is history against it.</p>' : ''}
      </div>
      <div class="field">
        <label for="acc-category">Category</label>
        <select class="select" id="acc-category" name="category">
          ${CATEGORIES.map((c) => `<option value="${esc(c)}"${a.category === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
      </div>
      <div data-when-type="quantity" ${a.type === 'quantity' ? '' : 'hidden'}>
        <div class="field-row">
          <div class="field">
            <label for="acc-unit">Unit name</label>
            <input class="input" id="acc-unit" name="unit" type="text" value="${esc(a.unit || '')}" placeholder="BTC, oz" maxlength="12" autocomplete="off">
          </div>
          <div class="field">
            <label for="acc-price">Price per unit</label>
            <input class="input" id="acc-price" name="unitPrice" type="text" inputmode="decimal"
                   value="${esc(a.unitPricePence ? (a.unitPricePence / 100).toFixed(2) : '')}">
          </div>
        </div>
        <p class="field-error" data-error="unitPrice" hidden></p>
      </div>
      <div class="field" data-when-type="liability" ${a.type === 'liability' ? '' : 'hidden'}>
        <label for="acc-rate">Annual interest rate, optional</label>
        <input class="input" id="acc-rate" name="interestRatePct" type="text" inputmode="decimal"
               value="${esc(a.interestRatePct === '' || a.interestRatePct === undefined ? '' : a.interestRatePct)}" placeholder="6.9">
        <p class="field-hint">Used to work out when the debt clears at your current payments.</p>
        <p class="field-error" data-error="interestRatePct" hidden></p>
      </div>
      <div class="field">
        <label for="acc-note">Note, optional</label>
        <input class="input" id="acc-note" name="note" type="text" value="${esc(a.note || '')}" maxlength="120">
      </div>
      <div class="form-actions">
        <button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="submit" class="button is-primary">${existing ? 'Save changes' : 'Add account'}</button>
      </div>
    </form>`);

  const typeSelect = byId('acc-type');
  typeSelect.addEventListener('change', () => {
    const value = typeSelect.value;
    document.querySelectorAll('[data-when-type]').forEach((el) => { el.hidden = el.dataset.whenType !== value; });
    const categorySelect = byId('acc-category');
    if (value === 'liability') categorySelect.value = 'Debt';
    else if (categorySelect.value === 'Debt') categorySelect.value = 'Cash';
  });
}

function transactionForm({ accountId, direction = 'in', txId = null }) {
  const existing = txId ? app.state.transactions.find((t) => t.id === txId) : null;
  const account = accountById(existing ? existing.accountId : accountId);
  if (!account) return;

  const dir = existing ? existing.direction : direction;
  const isDebt = account.type === 'liability';
  const isQuantity = account.type === 'quantity';
  const today = todayISO();
  const entry = balancesAt(app.state, today).get(account.id) || { valuePence: 0, pricePence: 0 };
  const inLabel = isDebt ? 'Add to debt' : 'Add money';
  const outLabel = isDebt ? 'Repay' : 'Withdraw';
  const price = existing && existing.unitPricePence ? existing.unitPricePence : (account.unitPricePence || entry.pricePence || 0);

  openSheet(existing ? 'Edit entry' : account.name, `
    <form data-form="transaction" data-arg="${esc(existing ? existing.id : '')}" data-account="${esc(account.id)}" novalidate>
      <div class="field">
        <div class="segmented" role="group" aria-label="Direction">
          <button type="button" data-set-direction="in" aria-pressed="${dir === 'in'}">${esc(inLabel)}</button>
          <button type="button" data-set-direction="out" aria-pressed="${dir === 'out'}">${esc(outLabel)}</button>
        </div>
        <input type="hidden" name="direction" value="${esc(dir)}">
      </div>
      ${isQuantity ? `
        <div class="field">
          <span class="field-label" id="mode-label">Record this in</span>
          <div class="segmented" role="group" aria-labelledby="mode-label">
            <button type="button" data-set-mode="money" aria-pressed="true">Pounds</button>
            <button type="button" data-set-mode="units" aria-pressed="false">${esc(account.unit || 'Units')}</button>
          </div>
          <input type="hidden" name="mode" value="money">
        </div>` : ''}
      <div class="field" data-mode-field="money">
        <label for="tx-amount">Amount</label>
        <input class="input input-money" id="tx-amount" name="amount" type="text" inputmode="decimal"
               value="${esc(existing ? (existing.amountPence / 100).toFixed(2) : '')}" placeholder="£0.00" autocomplete="off">
        <p class="field-error" data-error="amount" hidden></p>
      </div>
      ${isQuantity ? `
        <div class="field" data-mode-field="units" hidden>
          <label for="tx-units">Quantity in ${esc(account.unit || 'units')}</label>
          <input class="input input-money" id="tx-units" name="units" type="text" inputmode="decimal"
                 value="${esc(existing && existing.unitsE8 ? formatUnits(existing.unitsE8, 8).replace(/,/g, '') : '')}" placeholder="0.00000000" autocomplete="off">
          <p class="field-error" data-error="units" hidden></p>
        </div>
        <div class="field">
          <label for="tx-price">Price per ${esc(account.unit || 'unit')} on that day</label>
          <input class="input" id="tx-price" name="unitPrice" type="text" inputmode="decimal" value="${esc(price ? (price / 100).toFixed(2) : '')}" autocomplete="off">
          <p class="field-hint">Converts between pounds and ${esc(account.unit || 'units')}, and values the holding on that day.</p>
          <p class="field-error" data-error="unitPrice" hidden></p>
        </div>` : ''}
      <div class="field-row">
        <div class="field">
          <label for="tx-date">Date</label>
          <input class="input" id="tx-date" name="date" type="date" value="${esc(existing ? existing.date : today)}" max="${esc(today)}">
          <p class="field-error" data-error="date" hidden></p>
        </div>
        <div class="field">
          <label for="tx-note">Note</label>
          <input class="input" id="tx-note" name="note" type="text" value="${esc(existing ? existing.note : '')}" maxlength="120" autocomplete="off" placeholder="Optional">
        </div>
      </div>
      <p class="field-hint" style="margin-top:-8px">Backdate freely. Every chart puts the entry in its right place.</p>
      ${account.type === 'balance' ? `
      <div class="field" style="margin-top:16px">
        <label for="tx-spend">Spending category</label>
        <select class="select" id="tx-spend" name="spendCategoryId">
          <option value="">None, not spending or income</option>
          <optgroup label="Expenses">${spendCategories('expense').map((c) => `<option value="${esc(c.id)}"${existing && existing.spendCategoryId === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>
          <optgroup label="Income">${spendCategories('income').map((c) => `<option value="${esc(c.id)}"${existing && existing.spendCategoryId === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>
        </select>
        <p class="field-hint">Choose one and the entry counts on the Spending tab. Leave it for moving money between your own accounts.</p>
      </div>` : ''}
      <p class="field-error" data-error="form" hidden style="margin-top:12px"></p>
      <div class="form-actions">
        <button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="submit" class="button is-primary">${existing ? 'Save changes' : 'Save'}</button>
      </div>
      ${existing ? `<button type="button" class="button is-danger is-block" style="margin-top:10px"
          data-action="delete-tx" data-arg="${esc(existing.id)}">${icon.trash}Delete this entry</button>` : ''}
    </form>`);

  const sheet = byId('sheet');
  sheet.querySelectorAll('[data-set-direction]').forEach((button) => {
    button.addEventListener('click', () => {
      sheet.querySelectorAll('[data-set-direction]').forEach((b) => b.setAttribute('aria-pressed', 'false'));
      button.setAttribute('aria-pressed', 'true');
      sheet.querySelector('input[name="direction"]').value = button.dataset.setDirection;
      const form = sheet.querySelector('form');
      form.dataset.forceNext = '';
      setFieldError(form, 'form', '');
    });
  });
  sheet.querySelectorAll('[data-set-mode]').forEach((button) => {
    button.addEventListener('click', () => {
      const mode = button.dataset.setMode;
      sheet.querySelectorAll('[data-set-mode]').forEach((b) => b.setAttribute('aria-pressed', 'false'));
      button.setAttribute('aria-pressed', 'true');
      sheet.querySelector('input[name="mode"]').value = mode;
      sheet.querySelectorAll('[data-mode-field]').forEach((field) => { field.hidden = field.dataset.modeField !== mode; });
    });
  });
}

function goalForm(accountId) {
  const account = accountById(accountId);
  if (!account) return;
  const isDebt = account.type === 'liability';
  const today = todayISO();
  const entry = balancesAt(app.state, today).get(account.id) || { valuePence: 0 };
  const goal = account.goal;
  // A savings pace line starts from today's balance. A debt starts from the
  // highest it has been, so the goal does not open at 0 percent paid off.
  const defaultStart = isDebt ? highestBalance(app.state, account.id) : entry.valuePence;

  openSheet(`Goal for ${account.name}`, `
    <form data-form="goal" data-arg="${esc(account.id)}" novalidate>
      ${isDebt ? '<p class="sheet-body">For a debt the goal is a payoff date. The target is normally zero, meaning cleared in full.</p>' : ''}
      <div class="field">
        <label for="goal-target">${esc(isDebt ? 'Target balance, normally 0' : 'Target amount')}</label>
        <input class="input input-money" id="goal-target" name="target" type="text" inputmode="decimal"
               value="${esc(goal ? (goal.targetPence / 100).toFixed(2) : (isDebt ? '0.00' : ''))}" placeholder="£0.00" autocomplete="off">
        <p class="field-error" data-error="target" hidden></p>
      </div>
      <div class="field">
        <label for="goal-date">Target date</label>
        <input class="input" id="goal-date" name="date" type="date" value="${esc(goal && goal.targetDate ? goal.targetDate : addDays(today, 365))}">
        <p class="field-error" data-error="date" hidden></p>
      </div>
      <div class="field">
        <label for="goal-start">Starting point</label>
        <input class="input" id="goal-start" name="start" type="text" inputmode="decimal"
               value="${esc(goal ? (goal.startPence / 100).toFixed(2) : (defaultStart / 100).toFixed(2))}" autocomplete="off">
        <p class="field-hint">${isDebt
    ? 'What you owed when you started paying it down. Progress is measured from here.'
    : 'Only used for the pace check, a straight line from here to the target. The percentage is always what you have saved over the target.'}</p>
        <p class="field-error" data-error="start" hidden></p>
      </div>
      <div class="form-actions">
        <button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="submit" class="button is-primary">Save goal</button>
      </div>
    </form>`);
}

function galleryForm() {
  const visuals = app.state.visuals.filter((v) => VISUAL_LIBRARY[v.id]);
  const on = visuals.filter((v) => v.enabled).length;
  openSheet('Charts', `
    <p class="sheet-body">Switch charts on and off, and use the arrows to put them in the order you want.
      ${on} of ${visuals.length} showing.</p>
    <div class="list-group">
      ${visuals.map((visual, index) => {
    const meta = VISUAL_LIBRARY[visual.id];
    return `
        <div class="gallery-item">
          <div><p class="gallery-name">${esc(meta.name)}</p><p class="gallery-blurb">${esc(meta.blurb)}</p></div>
          <button type="button" class="icon-button" data-action="move-visual" data-arg="${esc(visual.id)}" data-dir="up"
                  ${index === 0 ? 'disabled' : ''} aria-label="Move ${esc(meta.name)} up">${icon.up}</button>
          <button type="button" class="icon-button" data-action="move-visual" data-arg="${esc(visual.id)}" data-dir="down"
                  ${index === visuals.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(meta.name)} down">${icon.down}</button>
          <button type="button" class="toggle" data-action="toggle-visual" data-arg="${esc(visual.id)}"
                  aria-pressed="${visual.enabled}" aria-label="${esc(meta.name)} ${visual.enabled ? 'on' : 'off'}">${visual.enabled ? 'On' : 'Off'}</button>
        </div>`;
  }).join('')}
    </div>
    <div class="form-actions"><button type="button" class="button is-primary" data-action="close-sheet">Done</button></div>`);
}

/* ------------------------------------------------------------------ */
/* Form validation and submission                                      */
/* ------------------------------------------------------------------ */

function setFieldError(form, name, message) {
  const holder = form.querySelector(`[data-error="${name}"]`);
  const input = form.querySelector(`[name="${name}"]`);
  if (holder) { holder.textContent = message || ''; holder.hidden = !message; }
  if (input) input.classList.toggle('has-error', Boolean(message));
}

function clearErrors(form) {
  form.querySelectorAll('[data-error]').forEach((el) => { el.hidden = true; el.textContent = ''; });
  form.querySelectorAll('.has-error').forEach((el) => el.classList.remove('has-error'));
}

function handleAccountSubmit(form) {
  clearErrors(form);
  const data = new FormData(form);
  const id = form.dataset.arg || null;
  const existing = id ? accountById(id) : null;

  const name = String(data.get('name') || '').trim();
  if (!name) { setFieldError(form, 'name', 'Give the account a name.'); return; }
  if (app.state.accounts.some((a) => a.id !== id && a.name.toLowerCase() === name.toLowerCase())) {
    setFieldError(form, 'name', 'Another account already has that name.');
    return;
  }

  const type = existing ? existing.type : String(data.get('type') || 'balance');
  const category = type === 'liability' ? 'Debt' : String(data.get('category') || 'Cash');

  let unitPricePence = existing ? (existing.unitPricePence || 0) : 0;
  if (type === 'quantity') {
    const raw = String(data.get('unitPrice') || '').trim();
    if (raw !== '') {
      const parsed = parseMoneyToPence(raw, { allowZero: true });
      if (!parsed.ok) { setFieldError(form, 'unitPrice', parsed.error); return; }
      unitPricePence = parsed.pence;
    }
  }

  let interestRatePct = existing ? existing.interestRatePct : undefined;
  if (type === 'liability') {
    const raw = decimalComma(String(data.get('interestRatePct') || '').trim().replace(/%$/, ''));
    if (raw === '') interestRatePct = undefined;
    else if (!/^\d{1,3}(\.\d{1,2})?$/.test(raw)) {
      setFieldError(form, 'interestRatePct', 'Enter a rate like 6.9, or leave it blank.');
      return;
    } else interestRatePct = Number(raw);
  }

  let newId = null;
  commit((draft) => {
    if (existing) {
      const target = draft.accounts.find((a) => a.id === id);
      target.name = name;
      target.category = category;
      target.note = String(data.get('note') || '').trim();
      if (type === 'quantity') {
        target.unit = String(data.get('unit') || '').trim() || 'units';
        if (target.unitPricePence !== unitPricePence) {
          target.unitPricePence = unitPricePence;
          target.priceUpdatedAt = todayISO();
          target.priceSource = 'manual';
        }
      }
      if (type === 'liability') {
        if (interestRatePct === undefined) delete target.interestRatePct;
        else target.interestRatePct = interestRatePct;
      }
    } else {
      newId = nextId('acc');
      const account = {
        id: newId,
        name,
        type,
        category,
        order: draft.accounts.length,
        colourIndex: 0,
        archived: false,
        goal: null,
        note: String(data.get('note') || '').trim()
      };
      if (type === 'quantity') {
        account.unit = String(data.get('unit') || '').trim() || 'units';
        account.unitPricePence = unitPricePence;
        account.priceUpdatedAt = unitPricePence ? todayISO() : null;
        account.priceSource = 'manual';
      }
      if (type === 'liability' && interestRatePct !== undefined) account.interestRatePct = interestRatePct;
      draft.accounts.push(account);
    }
  }, { silent: true });

  closeSheet();
  render();
}

function handleTransactionSubmit(form, { force = false } = {}) {
  clearErrors(form);
  const data = new FormData(form);
  const txId = form.dataset.arg || null;
  const account = accountById(form.dataset.account);
  if (!account) return;

  const direction = data.get('direction') === 'out' ? 'out' : 'in';
  const isQuantity = account.type === 'quantity';
  const mode = isQuantity ? String(data.get('mode') || 'money') : 'money';

  const date = String(data.get('date') || '');
  if (!isValidISODate(date)) { setFieldError(form, 'date', 'That is not a real date.'); return; }
  const today = todayISO();
  if (date > today) { setFieldError(form, 'date', 'Entries cannot be dated in the future.'); return; }

  let unitPricePence = null;
  if (isQuantity) {
    const parsedPrice = parseMoneyToPence(String(data.get('unitPrice') || ''), { allowZero: true });
    if (!parsedPrice.ok) { setFieldError(form, 'unitPrice', parsedPrice.error); return; }
    unitPricePence = parsedPrice.pence;
    if (mode === 'units' && unitPricePence === 0) {
      setFieldError(form, 'unitPrice', 'A price is needed to work out what those units are worth.');
      return;
    }
  }

  let amountPence = 0;
  let unitsE8 = 0;
  if (mode === 'units') {
    const parsed = parseUnitsToE8(String(data.get('units') || ''));
    if (!parsed.ok) { setFieldError(form, 'units', parsed.error); return; }
    unitsE8 = parsed.unitsE8;
    amountPence = quantityValuePence(unitsE8, unitPricePence);
  } else {
    const parsed = parseMoneyToPence(String(data.get('amount') || ''));
    if (!parsed.ok) { setFieldError(form, 'amount', parsed.error); return; }
    amountPence = parsed.pence;
    if (isQuantity) {
      if (!unitPricePence) {
        setFieldError(form, 'unitPrice', 'A price is needed to work out how many units this buys.');
        return;
      }
      unitsE8 = unitsForPence(amountPence, unitPricePence);
    }
  }

  // Warn before a withdrawal that takes an asset below zero.
  if (direction === 'out' && !force) {
    const entry = balancesAt(app.state, today).get(account.id) || { valuePence: 0, unitsE8: 0 };
    const original = txId ? originalSigned(txId) : { pence: 0, unitsE8: 0 };
    const check = isQuantity
      ? checkWithdrawal(account, 0, 0, { heldUnitsE8: entry.unitsE8 - original.unitsE8, unitsE8 })
      : checkWithdrawal(account, entry.valuePence - original.pence, amountPence);
    if (!check.ok) {
      setFieldError(form, 'form', `${check.warning} Press save again to record it anyway.`);
      form.dataset.forceNext = '1';
      return;
    }
  }

  const spendId = account.type === 'balance' ? String(data.get('spendCategoryId') || '') : '';
  const spendCategoryId = spendCategoryById(spendId) ? spendId : '';

  commit((draft) => {
    const note = String(data.get('note') || '').trim();
    if (txId) {
      const target = draft.transactions.find((t) => t.id === txId);
      Object.assign(target, { direction, amountPence, unitsE8, unitPricePence, date, note });
      if (spendCategoryId) target.spendCategoryId = spendCategoryId;
      else delete target.spendCategoryId;
    } else {
      const tx = {
        id: nextId('tx'),
        accountId: account.id,
        date,
        direction,
        amountPence,
        unitsE8,
        unitPricePence,
        note,
        createdAt: new Date().toISOString()
      };
      if (spendCategoryId) tx.spendCategoryId = spendCategoryId;
      draft.transactions.push(tx);
    }
  }, { silent: true });

  closeSheet();
  render();
}

/** How much an existing entry currently contributes, so an edit compares fairly. */
function originalSigned(txId) {
  const tx = app.state.transactions.find((t) => t.id === txId);
  if (!tx) return { pence: 0, unitsE8: 0 };
  const sign = tx.direction === 'out' ? -1 : 1;
  return { pence: sign * (tx.amountPence || 0), unitsE8: sign * (tx.unitsE8 || 0) };
}

function handleGoalSubmit(form) {
  clearErrors(form);
  const data = new FormData(form);
  const account = accountById(form.dataset.arg);
  if (!account) return;

  const target = parseMoneyToPence(String(data.get('target') || ''), { allowZero: true });
  if (!target.ok) { setFieldError(form, 'target', target.error); return; }
  const date = String(data.get('date') || '');
  if (!isValidISODate(date)) { setFieldError(form, 'date', 'That is not a real date.'); return; }
  const start = parseMoneyToPence(String(data.get('start') || '0'), { allowZero: true, allowNegative: true });
  if (!start.ok) { setFieldError(form, 'start', start.error); return; }

  commit((draft) => {
    const acc = draft.accounts.find((a) => a.id === account.id);
    acc.goal = {
      targetPence: target.pence,
      targetDate: date,
      startDate: (acc.goal && acc.goal.startDate) || todayISO(),
      startPence: start.pence
    };
  }, { silent: true });
  closeSheet();
  app.accountTab = 'overview';
  render();
}

/* ---------------- Plan editors ---------------- */

/*
 * Every editor works on a copy of the plan and saves it through
 * normalisePlan, so a deleted line or account can never leave the plan
 * pointing at nothing. Monthly amounts are edited in a sheet of their own
 * and saved as soon as they are, so a line's form never holds unsaved work
 * underneath another sheet.
 */

const penceText = (pence) => (pence / 100).toFixed(2);

function checkList(name, options, chosen) {
  if (!options.length) return '<p class="field-hint">Nothing to choose from yet.</p>';
  return `<div class="check-list">${options.map((o) => `
    <label class="check-row"><input type="checkbox" class="check" name="${esc(name)}" value="${esc(o.value)}"${chosen.includes(o.value) ? ' checked' : ''}>
      <span><span class="check-title">${esc(o.label)}</span>${o.sub ? `<span class="check-sub">${esc(o.sub)}</span>` : ''}</span></label>`).join('')}</div>`;
}

function accountOptions() {
  return activeAccounts(app.state).map((a) => ({ value: a.id, label: a.name, sub: a.category }));
}

function planSettingsForm() {
  const plan = app.state.plan;
  openSheet('Name, start and length', `
    <form data-form="plan-settings" novalidate>
      <div class="field">
        <label for="plan-name">Name</label>
        <input class="input" id="plan-name" name="name" type="text" maxlength="60" value="${esc(plan.name)}" autocomplete="off">
        <p class="field-error" data-error="name" hidden></p>
      </div>
      <div class="field-row">
        <div class="field">
          <label for="plan-start">Starts</label>
          <input class="input" id="plan-start" name="startMonth" type="month" value="${esc(plan.startMonth)}">
          <p class="field-error" data-error="startMonth" hidden></p>
        </div>
        <div class="field">
          <label for="plan-years">Years</label>
          <input class="input" id="plan-years" name="years" type="text" inputmode="numeric" value="${plan.years}" autocomplete="off">
          <p class="field-error" data-error="years" hidden></p>
        </div>
      </div>
      <p class="field-hint" style="margin:-6px 0 16px">The balance on each line is what it held at the start.</p>
      <div class="field">
        <label for="plan-notes">Notes</label>
        <textarea class="input" id="plan-notes" name="notes" rows="4">${esc(plan.notes)}</textarea>
      </div>
      <div class="form-actions">
        <button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="submit" class="button is-primary">Save</button>
      </div>
    </form>`);
}

function lineForm(lineId) {
  const plan = app.state.plan;
  const existing = lineId ? plan.lines.find((l) => l.id === lineId) : null;
  const line = existing || { id: null, name: '', kind: 'asset', accountIds: [], startPence: 0, growthPct: 0, lisa: false, aprPct: 0, paymentPence: 0, redirectTo: null, phases: [] };
  const isDebt = line.kind === 'debt';
  const others = plan.lines.filter((l) => l.id !== line.id && l.kind === 'asset');
  const phaseRows = line.phases.map((phase) => `
    <button type="button" class="list-row no-lead" data-action="plan-phase" data-arg="${esc(line.id)}" data-phase="${esc(phase.id)}">
      <span class="row-main"><span class="row-title">${esc(`${pounds(phase.amountPence)} a month`)}</span>
        <span class="row-sub">${esc(phaseSummary(phase, plan))}</span></span>
      <span class="row-chevron">${icon.chevron}</span>
    </button>`).join('');

  openSheet(existing ? existing.name : 'Add a line', `
    <form data-form="plan-line" data-arg="${esc(line.id || '')}" novalidate>
      <div class="field">
        <label for="line-name">Name</label>
        <input class="input" id="line-name" name="name" type="text" maxlength="60" value="${esc(line.name)}" autocomplete="off">
        <p class="field-error" data-error="name" hidden></p>
      </div>
      <div class="field">
        <label for="line-kind">Kind</label>
        <select class="select" id="line-kind" name="kind" ${existing ? 'disabled' : ''} data-change="line-kind">
          <option value="asset"${!isDebt ? ' selected' : ''}>A pot of money</option>
          <option value="debt"${isDebt ? ' selected' : ''}>A debt</option>
        </select>
      </div>
      <div class="field">
        <label for="line-start">Balance at the start of the plan</label>
        <input class="input" id="line-start" name="start" type="text" inputmode="decimal" value="${esc(penceText(line.startPence))}" autocomplete="off">
        <p class="field-error" data-error="start" hidden></p>
      </div>
      <div data-kind-field="asset"${isDebt ? ' hidden' : ''}>
        <div class="field">
          <label for="line-growth">Growth, percent a year</label>
          <input class="input" id="line-growth" name="growth" type="text" inputmode="decimal" value="${esc(line.growthPct)}" autocomplete="off">
          <p class="field-error" data-error="growth" hidden></p>
        </div>
        <label class="check-row" style="margin-bottom:16px"><input type="checkbox" class="check" name="lisa" value="1"${line.lisa ? ' checked' : ''}>
          <span><span class="check-title">This is a Lifetime ISA</span><span class="check-sub">£4,000 a tax year at most, with a 25% bonus on top</span></span></label>
      </div>
      <div data-kind-field="debt"${isDebt ? '' : ' hidden'}>
        <div class="field-row">
          <div class="field">
            <label for="line-apr">Interest, APR</label>
            <input class="input" id="line-apr" name="apr" type="text" inputmode="decimal" value="${esc(line.aprPct)}" autocomplete="off">
            <p class="field-error" data-error="apr" hidden></p>
          </div>
          <div class="field">
            <label for="line-payment">Paid each month</label>
            <input class="input" id="line-payment" name="payment" type="text" inputmode="decimal" value="${esc(penceText(line.paymentPence))}" autocomplete="off">
            <p class="field-error" data-error="payment" hidden></p>
          </div>
        </div>
      </div>
      <div class="field">
        <label for="line-redirect" data-kind-label data-asset="Money this line cannot take goes to" data-debt="Once it is paid off, the payment goes to">${isDebt ? 'Once it is paid off, the payment goes to' : 'Money this line cannot take goes to'}</label>
        <select class="select" id="line-redirect" name="redirectTo">
          <option value="">Nowhere, count it as unplanned</option>
          ${others.map((l) => `<option value="${esc(l.id)}"${line.redirectTo === l.id ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}
        </select>
        <p class="field-hint" data-kind-label data-asset="Used when the line is full, closed at the purchase, or over the Lifetime ISA limit." data-debt="The monthly payment carries on, into this pot.">${isDebt ? 'The monthly payment carries on, into this pot.' : 'Used when the line is full, closed at the purchase, or over the Lifetime ISA limit.'}</p>
      </div>
      <fieldset class="field">
        <legend class="field-label">Linked accounts</legend>
        ${checkList('accounts', accountOptions(), line.accountIds)}
        <p class="field-hint">Their real balance is compared with this line. Leave all unticked to follow the plan's own figures.</p>
      </fieldset>
      <div data-kind-field="asset"${isDebt ? ' hidden' : ''}>
        <p class="field-label" style="margin-bottom:6px">Monthly amounts</p>
        ${existing ? `<div class="list-group">
          ${phaseRows}
          <button type="button" class="list-row" data-action="plan-phase" data-arg="${esc(line.id)}">
            <span class="row-icon">${icon.plus}</span><span class="row-main"><span class="row-title">Add a monthly amount</span></span><span></span>
          </button>
        </div>` : '<p class="field-hint">Save the line first, then add what goes into it each month.</p>'}
      </div>
      <p class="field-error" data-error="form" hidden></p>
      <div class="form-actions">
        <button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="submit" class="button is-primary">${existing ? 'Save' : 'Add the line'}</button>
      </div>
      ${existing ? `<button type="button" class="button is-block is-quiet-danger" style="margin-top:10px" data-action="plan-line-delete" data-arg="${esc(line.id)}">${icon.trash}Delete this line</button>` : ''}
    </form>`);
}

/** When a monthly amount runs, in words. */
function phaseSummary(phase, plan) {
  const cond = (c, from) => {
    if (!c) return from ? 'from the start' : 'to the end';
    if (c.type === 'month') return `${from ? 'from' : 'until'} ${monthLabel(c.month)}`;
    if (c.type === 'cleared') return `${from ? 'once' : 'until'} ${lineName(plan, c.line)} is paid off`;
    return from ? 'after the purchase' : 'until the purchase';
  };
  const parts = [`${cond(phase.start, true)} ${cond(phase.end, false)}`];
  if (phase.capPence !== null) parts.push(`up to a balance of ${pounds(phase.capPence)}`);
  return parts.join(', ');
}

function conditionField(name, label, cond, plan, isStart) {
  const debts = plan.lines.filter((l) => l.kind === 'debt');
  const value = !cond ? '' : cond.type === 'cleared' ? `cleared:${cond.line}` : cond.type;
  const options = [
    ['', isStart ? 'From the start of the plan' : 'To the end of the plan'],
    ['month', isStart ? 'From a month' : 'Until a month, included'],
    ...debts.map((d) => [`cleared:${d.id}`, isStart ? `Once ${d.name} is paid off` : `Until ${d.name} is paid off`]),
    ...(plan.purchase ? [['purchase', isStart ? 'After the house purchase' : 'Until the house purchase']] : [])
  ];
  return `
    <div class="field">
      <label for="phase-${name}">${esc(label)}</label>
      <select class="select" id="phase-${name}" name="${name}" data-change="phase-when" data-target="${name}Month">
        ${options.map(([v, text]) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(text)}</option>`).join('')}
      </select>
    </div>
    <div class="field" data-month-for="${name}Month"${value === 'month' ? '' : ' hidden'}>
      <label for="phase-${name}-month">${isStart ? 'First month' : 'Last month'}</label>
      <input class="input" id="phase-${name}-month" name="${name}Month" type="month" value="${esc(cond && cond.type === 'month' ? cond.month : '')}">
      <p class="field-error" data-error="${name}Month" hidden></p>
    </div>`;
}

function phaseForm(lineId, phaseId) {
  const plan = app.state.plan;
  const line = plan.lines.find((l) => l.id === lineId);
  if (!line) return;
  const existing = phaseId ? line.phases.find((p) => p.id === phaseId) : null;
  const phase = existing || { amountPence: 0, capPence: null, start: null, end: null };
  openSheet(existing ? `Monthly amount into ${line.name}` : `Add to ${line.name}`, `
    <form data-form="plan-phase" data-arg="${esc(lineId)}" data-phase="${esc(phaseId || '')}" novalidate>
      <div class="field">
        <label for="phase-amount">Each month</label>
        <input class="input input-money" id="phase-amount" name="amount" type="text" inputmode="decimal" value="${existing ? esc(penceText(phase.amountPence)) : ''}" placeholder="£0.00" autocomplete="off">
        <p class="field-error" data-error="amount" hidden></p>
      </div>
      ${conditionField('start', 'Starts', phase.start, plan, true)}
      ${conditionField('end', 'Stops', phase.end, plan, false)}
      <div class="field">
        <label for="phase-cap">Stop filling at a balance of</label>
        <input class="input" id="phase-cap" name="cap" type="text" inputmode="decimal" value="${phase.capPence === null ? '' : esc(penceText(phase.capPence))}" placeholder="No limit" autocomplete="off">
        <p class="field-hint">Optional. Once the line holds this much, the rest goes where the line sends its overflow.</p>
        <p class="field-error" data-error="cap" hidden></p>
      </div>
      <div class="form-actions">
        <button type="button" class="button" data-action="plan-line" data-arg="${esc(lineId)}">Back</button>
        <button type="submit" class="button is-primary">Save</button>
      </div>
      ${existing ? `<button type="button" class="button is-block is-quiet-danger" style="margin-top:10px" data-action="plan-phase-delete" data-arg="${esc(lineId)}" data-phase="${esc(phaseId)}">${icon.trash}Delete this amount</button>` : ''}
    </form>`);
}

function purchaseForm() {
  const plan = app.state.plan;
  const p = plan.purchase || {
    month: P.monthFromIndex(P.monthIndex(plan.startMonth) + 60), pricePence: 0, minDepositPct: 10, costsPence: 0,
    mortgageRatePct: 5, mortgageYears: 30, overpaymentPence: 0, houseGrowthPct: 0,
    lisaLine: null, depositLines: [], leftoverTo: null, houseAccountIds: [], mortgageAccountIds: []
  };
  const assets = plan.lines.filter((l) => l.kind === 'asset');
  const lineOption = (l, chosen) => `<option value="${esc(l.id)}"${chosen === l.id ? ' selected' : ''}>${esc(l.name)}</option>`;
  const money = (name, label, pence, hint = '') => `
    <div class="field">
      <label for="buy-${name}">${esc(label)}</label>
      <input class="input" id="buy-${name}" name="${name}" type="text" inputmode="decimal" value="${esc(penceText(pence))}" autocomplete="off">
      ${hint ? `<p class="field-hint">${esc(hint)}</p>` : ''}
      <p class="field-error" data-error="${name}" hidden></p>
    </div>`;
  const number = (name, label, value) => `
    <div class="field">
      <label for="buy-${name}">${esc(label)}</label>
      <input class="input" id="buy-${name}" name="${name}" type="text" inputmode="decimal" value="${esc(value)}" autocomplete="off">
      <p class="field-error" data-error="${name}" hidden></p>
    </div>`;

  openSheet(plan.purchase ? 'House purchase' : 'Add a house purchase', `
    <form data-form="plan-purchase" novalidate>
      <div class="field">
        <label for="buy-month">Month</label>
        <input class="input" id="buy-month" name="month" type="month" value="${esc(p.month)}">
        <p class="field-error" data-error="month" hidden></p>
      </div>
      <div class="field-row">
        ${money('price', 'Price', p.pricePence)}
        ${number('minDeposit', 'Minimum deposit, %', p.minDepositPct)}
      </div>
      ${money('costs', 'Buying costs', p.costsPence, 'Fees, survey, moving and furnishing. These need cash: a Lifetime ISA can only go toward the price.')}
      <div class="field-row">
        ${number('rate', 'Mortgage rate, %', p.mortgageRatePct)}
        ${number('term', 'Term, years', p.mortgageYears)}
      </div>
      <div class="field-row">
        ${money('overpay', 'Extra each month', p.overpaymentPence)}
        ${number('growth', 'House growth, % a year', p.houseGrowthPct)}
      </div>
      <div class="field">
        <label for="buy-lisa">Lifetime ISA</label>
        <select class="select" id="buy-lisa" name="lisaLine">
          <option value="">None</option>
          ${assets.map((l) => lineOption(l, p.lisaLine)).join('')}
        </select>
        <p class="field-hint">All of it goes toward the price.</p>
      </div>
      <fieldset class="field">
        <legend class="field-label">Deposit pots</legend>
        ${checkList('depositLines', assets.map((l) => ({ value: l.id, label: l.name })), p.depositLines)}
        <p class="field-hint">They top the deposit up to the smallest allowed, pay the buying costs, and close.</p>
      </fieldset>
      <div class="field">
        <label for="buy-leftover">Whatever the pots have left goes to, and any shortfall comes from</label>
        <select class="select" id="buy-leftover" name="leftoverTo">
          <option value="">Nowhere</option>
          ${assets.map((l) => lineOption(l, p.leftoverTo)).join('')}
        </select>
      </div>
      <fieldset class="field">
        <legend class="field-label">Linked to the house</legend>
        ${checkList('houseAccountIds', accountOptions(), p.houseAccountIds)}
      </fieldset>
      <fieldset class="field">
        <legend class="field-label">Linked to the mortgage</legend>
        ${checkList('mortgageAccountIds', accountOptions(), p.mortgageAccountIds)}
      </fieldset>
      <div class="form-actions">
        <button type="button" class="button" data-action="close-sheet">Cancel</button>
        <button type="submit" class="button is-primary">Save</button>
      </div>
      ${plan.purchase ? `<button type="button" class="button is-block is-quiet-danger" style="margin-top:10px" data-action="plan-purchase-delete">${icon.trash}Remove the purchase</button>` : ''}
    </form>`);
}

/* Reading the plan forms. Each reader sets the field's error and returns null on a bad value. */

function readMoney(form, data, name, { optional = false, allowNegative = false } = {}) {
  const raw = String(data.get(name) || '').trim();
  if (optional && raw === '') return { pence: null };
  const parsed = parseMoneyToPence(raw, { allowZero: true, allowNegative });
  if (!parsed.ok) { setFieldError(form, name, parsed.error); return null; }
  return { pence: parsed.pence };
}

function readNumber(form, data, name, { min = -100, max = 100, whole = false } = {}) {
  const raw = decimalComma(String(data.get(name) || '').trim().replace(/%$/, ''));
  const pattern = whole ? /^\d{1,3}$/ : /^-?\d{1,3}(\.\d{1,2})?$/;
  if (!pattern.test(raw)) { setFieldError(form, name, whole ? 'Enter a whole number.' : 'Enter a number like 5 or 4.5.'); return null; }
  const value = Number(raw);
  if (value < min || value > max) { setFieldError(form, name, `Enter a number from ${min} to ${max}.`); return null; }
  return { value };
}

/** A rate typed as 4,5 on a European keypad means 4.5. */
function decimalComma(raw) {
  return /^-?\d*,\d+$/.test(raw) ? raw.replace(',', '.') : raw;
}

function readMonth(form, data, name) {
  const raw = String(data.get(name) || '').trim();
  if (!isValidMonth(raw)) { setFieldError(form, name, 'Choose a month.'); return null; }
  return { month: raw };
}

function savePlan(mutator) {
  return commit((draft) => {
    mutator(draft.plan);
    draft.plan = normalisePlan(draft.plan, new Set(draft.accounts.map((a) => a.id)));
  }, { silent: true });
}

function handlePlanSettingsSubmit(form) {
  clearErrors(form);
  const data = new FormData(form);
  const name = String(data.get('name') || '').trim();
  if (!name) { setFieldError(form, 'name', 'Give the plan a name.'); return; }
  const start = readMonth(form, data, 'startMonth');
  const years = readNumber(form, data, 'years', { min: 1, max: 40, whole: true });
  if (!start || !years) return;
  savePlan((plan) => {
    plan.name = name;
    plan.startMonth = start.month;
    plan.years = years.value;
    plan.notes = String(data.get('notes') || '').trim();
  });
  closeSheet();
  render();
}

function handlePlanLineSubmit(form) {
  clearErrors(form);
  const data = new FormData(form);
  const id = form.dataset.arg || null;
  const plan = app.state.plan;
  const existing = id ? plan.lines.find((l) => l.id === id) : null;
  const kind = existing ? existing.kind : (data.get('kind') === 'debt' ? 'debt' : 'asset');
  const name = String(data.get('name') || '').trim();
  if (!name) { setFieldError(form, 'name', 'Give the line a name.'); return; }
  if (plan.lines.some((l) => l.id !== id && l.name.toLowerCase() === name.toLowerCase())) {
    setFieldError(form, 'name', 'Another line already has that name.');
    return;
  }
  const start = readMoney(form, data, 'start');
  if (!start) return;
  const line = {
    ...(existing || { phases: [] }),
    id: id || nextId('line'),
    name,
    kind,
    startPence: start.pence,
    accountIds: data.getAll('accounts').map(String),
    redirectTo: String(data.get('redirectTo') || '') || null
  };
  if (kind === 'asset') {
    const growth = readNumber(form, data, 'growth', { min: -50, max: 50 });
    if (!growth) return;
    line.growthPct = growth.value;
    line.lisa = data.get('lisa') === '1';
  } else {
    const apr = readNumber(form, data, 'apr', { min: 0, max: 100 });
    const payment = readMoney(form, data, 'payment');
    if (!apr || !payment) return;
    line.aprPct = apr.value;
    line.paymentPence = payment.pence;
  }
  savePlan((draft) => {
    const index = draft.lines.findIndex((l) => l.id === line.id);
    if (index >= 0) draft.lines[index] = line; else draft.lines.push(line);
  });
  // A new pot opens again straight away, ready for its monthly amounts.
  if (!existing && kind === 'asset') lineForm(line.id);
  else closeSheet();
  render();
}

function readCondition(form, data, name) {
  const value = String(data.get(name) || '');
  if (!value) return { cond: null };
  if (value === 'purchase') return { cond: { type: 'purchase' } };
  if (value.startsWith('cleared:')) return { cond: { type: 'cleared', line: value.slice(8) } };
  const month = readMonth(form, data, `${name}Month`);
  return month ? { cond: { type: 'month', month: month.month } } : null;
}

function handlePlanPhaseSubmit(form) {
  clearErrors(form);
  const data = new FormData(form);
  const lineId = form.dataset.arg;
  const phaseId = form.dataset.phase || null;
  const amount = readMoney(form, data, 'amount');
  const cap = readMoney(form, data, 'cap', { optional: true });
  const start = readCondition(form, data, 'start');
  const end = readCondition(form, data, 'end');
  if (!amount || !cap || !start || !end) return;
  if (start.cond && end.cond && start.cond.type === 'month' && end.cond.type === 'month' && end.cond.month < start.cond.month) {
    setFieldError(form, 'endMonth', 'The last month comes before the first.');
    return;
  }
  const phase = { id: phaseId || nextId('phase'), amountPence: amount.pence, capPence: cap.pence, start: start.cond, end: end.cond };
  savePlan((plan) => {
    const line = plan.lines.find((l) => l.id === lineId);
    if (!line) return;
    const index = line.phases.findIndex((p) => p.id === phase.id);
    if (index >= 0) line.phases[index] = phase; else line.phases.push(phase);
  });
  lineForm(lineId);
  render();
}

function handlePlanPurchaseSubmit(form) {
  clearErrors(form);
  const data = new FormData(form);
  const month = readMonth(form, data, 'month');
  const minDeposit = readNumber(form, data, 'minDeposit', { min: 0, max: 100 });
  const price = readMoney(form, data, 'price');
  const costs = readMoney(form, data, 'costs');
  const rate = readNumber(form, data, 'rate', { min: 0, max: 30 });
  const term = readNumber(form, data, 'term', { min: 1, max: 40, whole: true });
  const overpay = readMoney(form, data, 'overpay');
  const growth = readNumber(form, data, 'growth', { min: -50, max: 50 });
  if (!month || !minDeposit || !price || !costs || !rate || !term || !overpay || !growth) return;
  if (price.pence <= 0) { setFieldError(form, 'price', 'Enter the price you expect to pay.'); return; }
  savePlan((plan) => {
    plan.purchase = {
      month: month.month,
      pricePence: price.pence,
      minDepositPct: minDeposit.value,
      costsPence: costs.pence,
      mortgageRatePct: rate.value,
      mortgageYears: term.value,
      overpaymentPence: overpay.pence,
      houseGrowthPct: growth.value,
      lisaLine: String(data.get('lisaLine') || '') || null,
      depositLines: data.getAll('depositLines').map(String),
      leftoverTo: String(data.get('leftoverTo') || '') || null,
      houseAccountIds: data.getAll('houseAccountIds').map(String),
      mortgageAccountIds: data.getAll('mortgageAccountIds').map(String)
    };
  });
  closeSheet();
  render();
}

/* ------------------------------------------------------------------ */
/* Export and import                                                   */
/* ------------------------------------------------------------------ */

function exportJson() {
  const today = todayISO();
  const result = store.downloadText(store.exportFilename(today, 'json'), store.toExportJson(app.state), 'application/json');
  if (!result.ok) {
    addBanner({ kind: 'error', title: 'The export did not start', body: result.message });
    return;
  }
  dropBanners('backup-reminder');
  commit((draft) => { draft.lastExportAt = today; });
  addBanner({
    kind: 'success', key: 'exported', title: 'Backup downloaded',
    body: 'Keep that file somewhere safe. Importing it later restores everything exactly.'
  });
}

function exportCsv() {
  const result = store.downloadText(store.exportFilename(todayISO(), 'csv'), transactionsToCsv(app.state), 'text/csv');
  if (!result.ok) addBanner({ kind: 'error', title: 'The export did not start', body: result.message });
}

function exportDamaged() {
  const snapshot = store.rawSnapshot();
  const text = JSON.stringify({
    note: 'Damaged Phthalo Finance data, saved so nothing is lost.',
    savedAt: new Date().toISOString(),
    primary: snapshot.primary,
    backup: snapshot.backup
  }, null, 2);
  store.downloadText(`phthalo-finance-damaged-${todayISO()}.json`, text, 'application/json');
}

function importJson() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => addBanner({ kind: 'error', title: 'That file could not be read', body: 'Try exporting it again.' });
    reader.onload = () => {
      const parsed = store.parseImport(String(reader.result || ''), todayISO());
      if (!parsed.ok) {
        addBanner({ kind: 'error', title: 'That file was not imported', body: `Nothing has changed. ${parsed.errors.join(' ')}` });
        return;
      }
      confirmSheet({
        title: 'Import this backup?',
        body: `The file holds ${parsed.state.accounts.length} accounts and ${parsed.state.transactions.length} entries. `
          + 'Importing replaces everything currently in the app. Export what you have first if you are not sure.',
        confirmLabel: 'Replace my data',
        extraAction: { label: 'Export what I have first', action: 'export-json' },
        onConfirm: () => {
          app.state = parsed.state;
          const saved = store.save(app.state);
          closeSheet();
          app.view = 'home';
          render();
          addBanner({
            kind: saved.ok ? 'success' : 'error',
            title: saved.ok ? 'Backup imported' : 'Imported, but not saved',
            body: saved.ok
              ? `${parsed.state.accounts.length} accounts and ${parsed.state.transactions.length} entries are back.`
              : saved.message
          });
        }
      });
    };
    reader.readAsText(file);
  });
  input.click();
}

/* ------------------------------------------------------------------ */
/* Prices                                                              */
/* ------------------------------------------------------------------ */

let refreshing = false;

async function refreshPrices() {
  if (refreshing) return;
  refreshing = true;
  addBanner({ kind: 'info', key: 'price-refresh', title: 'Checking prices', body: 'This takes a few seconds at most.', dismissible: false });
  try {
    const result = await fetchPrices(app.state.accounts);
    dropBanners('price-refresh');
    if (result.prices.size) {
      commit((draft) => {
        const today = todayISO();
        for (const account of draft.accounts) {
          if (result.prices.has(account.id)) {
            account.unitPricePence = result.prices.get(account.id);
            account.priceUpdatedAt = today;
            account.priceSource = 'live';
          }
        }
      });
    } else {
      renderBanners();
    }
    addBanner({
      kind: result.failures.length && !result.prices.size ? 'info' : 'success',
      title: result.prices.size ? 'Prices updated' : 'Prices left as they were',
      body: describeResult(result)
    });
  } catch (error) {
    dropBanners('price-refresh');
    addBanner({ kind: 'info', title: 'Prices left as they were', body: `The price refresh could not run (${error.message}). Your typed prices are untouched.` });
  } finally {
    refreshing = false;
  }
}

/* ------------------------------------------------------------------ */
/* Theme                                                               */
/* ------------------------------------------------------------------ */

function resolveTheme(setting) {
  if (setting === 'light' || setting === 'dark') return setting;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function applyTheme(setting) {
  const resolved = resolveTheme(setting);
  document.documentElement.setAttribute('data-theme', resolved);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'light' ? '#F3F2F8' : '#100F17');
}

function watchSystemTheme() {
  if (!window.matchMedia) return;
  const query = window.matchMedia('(prefers-color-scheme: light)');
  const handler = () => {
    if ((app.state.settings.theme || 'system') === 'system') applyTheme('system');
  };
  if (query.addEventListener) query.addEventListener('change', handler);
  else if (query.addListener) query.addListener(handler);
}

/* ------------------------------------------------------------------ */
/* Tooltips                                                            */
/* ------------------------------------------------------------------ */

function showTooltip(target) {
  const value = target.getAttribute('data-tip-value');
  if (!value) return;
  const tooltip = byId('tooltip');
  tooltip.textContent = '';
  const strong = document.createElement('strong');
  strong.textContent = value;
  tooltip.append(strong, document.createTextNode(target.getAttribute('data-tip-label') || ''));
  tooltip.hidden = false;
  const box = target.getBoundingClientRect();
  const size = tooltip.getBoundingClientRect();
  let left = box.left + (box.width / 2) - (size.width / 2);
  left = Math.max(8, Math.min(left, window.innerWidth - size.width - 8));
  let top = box.top - size.height - 10;
  if (top < 8) top = box.bottom + 10;
  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
}

function hideTooltip() {
  const tooltip = byId('tooltip');
  if (tooltip) tooltip.hidden = true;
}

/* ------------------------------------------------------------------ */
/* Service worker                                                      */
/* ------------------------------------------------------------------ */

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || window.location.protocol === 'file:') return;
  // A page that opened under a worker is being updated when the worker
  // changes. A page that opened without one is a first install, where the
  // worker taking charge must not reload anything.
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.register('./sw.js').then((registration) => {
    // Releases before this one left a new worker waiting for a tap. Wake it.
    if (registration.waiting) registration.waiting.postMessage({ type: 'SKIP_WAITING' });
  }).catch(() => {
    // Offline support is a bonus, never a reason to break the app.
  });

  // An app left open on a phone may not navigate for days, so check for a
  // new release whenever it comes back into view.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    navigator.serviceWorker.getRegistration().then((r) => r && r.update()).catch(() => {});
  });

  // A new release has taken over, so move onto it. Every entry is saved the
  // moment it is made, so a reload loses nothing, unless a sheet is open
  // with something half typed; then ask instead.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || (!hadController && !updateRequested)) return;
    if (app.sheetOpen && !updateRequested) {
      addBanner({
        kind: 'info',
        key: 'sw-update',
        title: 'A new version is ready',
        body: 'Reload to pick it up. Your data is not affected.',
        actions: [{ label: 'Reload now', action: 'apply-update', primary: true }]
      });
      return;
    }
    reloading = true;
    window.location.reload();
  });
}

let updateRequested = false;
let reloading = false;

function applyUpdate() {
  updateRequested = true;
  if (!('serviceWorker' in navigator)) { window.location.reload(); return; }
  navigator.serviceWorker.getRegistration().then((registration) => {
    if (registration && registration.waiting) registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    else window.location.reload();
  }).catch(() => window.location.reload());
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

const ACTIONS = {
  go(el) { goTo(el.dataset.view); },
  back() {
    if (history.state && history.state.phthalo === 'account') history.back();
    else leaveAccount();
  },
  'account-tab'(el) { app.accountTab = el.dataset.tab; render(); },
  'close-sheet': closeSheet,
  'dismiss-banner'(el) { removeBanner(el.dataset.arg); },

  'dismiss-ios-notice'() {
    dropBanners('ios-storage');
    commit((draft) => { draft.settings.notices.iosStorage = true; });
  },

  'toggle-theme'() {
    const next = resolveTheme(app.state.settings.theme || 'system') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    commit((draft) => { draft.settings.theme = next; });
  },

  'set-theme'(el) {
    const value = el.dataset.value;
    applyTheme(value);
    commit((draft) => { draft.settings.theme = value; });
  },

  'set-range'(el) { commit((draft) => { draft.settings.netWorthRange = el.dataset.range; }); },

  fab() {
    if (app.view === 'spending') spendForm({ kind: app.spend.kind });
    else if (app.view === 'account' && app.accountId) transactionForm({ accountId: app.accountId, direction: 'in' });
    else accountPicker();
  },

  'open-gallery': galleryForm,

  'toggle-visual'(el) {
    commit((draft) => {
      const visual = draft.visuals.find((v) => v.id === el.dataset.arg);
      if (visual) visual.enabled = !visual.enabled;
    });
    galleryForm();
  },

  'hide-visual'(el) {
    commit((draft) => {
      const visual = draft.visuals.find((v) => v.id === el.dataset.arg);
      if (visual) visual.enabled = false;
    });
  },

  'move-visual'(el) {
    const dir = el.dataset.dir === 'up' ? -1 : 1;
    const inSheet = Boolean(el.closest('#sheet'));
    commit((draft) => {
      const source = draft.visuals;
      const index = source.findIndex((v) => v.id === el.dataset.arg);
      if (index < 0) return;
      let swapWith = index + dir;
      // On the Insights tab, step past charts that are switched off.
      if (!inSheet) {
        while (swapWith >= 0 && swapWith < source.length && !source[swapWith].enabled) swapWith += dir;
      }
      if (swapWith < 0 || swapWith >= source.length) return;
      const [moved] = source.splice(index, 1);
      source.splice(swapWith, 0, moved);
      source.forEach((v, i) => { v.order = i; });
    });
    if (inSheet) galleryForm();
  },

  'add-account'() { accountForm(null); },
  'edit-account'(el) { accountForm(el.dataset.arg); },
  'open-account'(el) { openAccount(el.dataset.arg); },
  'arrange-insights'() { app.arrangeInsights = !app.arrangeInsights; render(); },
  'edit-goal'(el) { goalForm(el.dataset.arg); },
  'toggle-archived-list'() { app.showArchived = !app.showArchived; render(); },

  'clear-goal'(el) {
    const id = el.dataset.arg;
    commit((draft) => {
      const account = draft.accounts.find((a) => a.id === id);
      if (account) account.goal = null;
    });
  },

  'move-account'(el) {
    const dir = el.dataset.dir === 'up' ? -1 : 1;
    commit((draft) => {
      const list = draft.accounts.filter((a) => !a.archived).sort((a, b) => a.order - b.order);
      const index = list.findIndex((a) => a.id === el.dataset.arg);
      if (index < 0 || index + dir < 0 || index + dir >= list.length) return;
      const swap = list[index + dir];
      const current = list[index];
      [current.order, swap.order] = [swap.order, current.order];
    });
  },

  'toggle-archive'(el) {
    const id = el.dataset.arg;
    const account = accountById(id);
    const archiving = account && !account.archived;
    commit((draft) => {
      const target = draft.accounts.find((a) => a.id === id);
      if (target) target.archived = !target.archived;
    }, { silent: true });
    if (archiving) {
      leaveAccount();
      addBanner({ kind: 'info', title: `${account.name} archived`, body: 'It keeps its history. Find it again under Settings.' });
    } else {
      render();
    }
  },

  'delete-account'(el) {
    const account = accountById(el.dataset.arg);
    if (!account) return;
    const count = app.state.transactions.filter((t) => t.accountId === account.id).length;
    confirmSheet({
      title: `Delete ${account.name}?`,
      body: `This removes the account and all ${count} of its entries. That history is gone from every chart `
        + 'and cannot be undone. Export a backup first if there is any doubt.',
      confirmLabel: 'Delete it',
      danger: true,
      extraAction: { label: 'Export a backup first', action: 'export-json' },
      onConfirm: () => {
        commit((draft) => {
          draft.accounts = draft.accounts.filter((a) => a.id !== account.id);
          draft.transactions = draft.transactions.filter((t) => t.accountId !== account.id);
          draft.accounts.forEach((a, i) => { a.order = i; });
        }, { silent: true });
        closeSheet();
        if (app.view === 'account') leaveAccount(); else render();
        addBanner({ kind: 'info', title: 'Account deleted', body: `${account.name} and its ${count} entries have been removed.` });
      }
    });
  },

  'new-tx'(el) { transactionForm({ accountId: el.dataset.arg, direction: el.dataset.dir || 'in' }); },
  'edit-tx'(el) {
    const tx = app.state.transactions.find((t) => t.id === el.dataset.arg);
    if (tx && tx.spendCategoryId) spendForm({ txId: tx.id });
    else transactionForm({ txId: el.dataset.arg });
  },

  'activity-more'() {
    app.activityLimit = (app.activityLimit || ACTIVITY_PAGE) + ACTIVITY_PAGE * 2;
    const y = window.scrollY;
    renderActivityList();
    window.scrollTo(0, y);
  },

  'spend-kind'(el) { app.spend.kind = el.dataset.arg === 'income' ? 'income' : 'expense'; app.spend.filter = ''; render(); },
  'spend-period'(el) { app.spend.period = S.PERIODS.includes(el.dataset.arg) ? el.dataset.arg : 'month'; render(); },
  'spend-shift'(el) {
    const today = todayISO();
    const next = S.shiftPeriod(app.spend.period, app.spend.anchor || today, Number(el.dataset.arg) || 0);
    app.spend.anchor = next > today ? today : next;
    render();
  },
  'spend-today'() { app.spend.anchor = todayISO(); render(); },
  'spend-filter'(el) {
    app.spend.filter = el.dataset.arg || '';
    render();
    const target = byId('view-spending').querySelector(app.spend.filter ? '.spend-side .section-head' : '.spend-hero');
    if (app.spend.filter && target && target.getBoundingClientRect().top > window.innerHeight - 80) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  },
  'new-spend'() { spendForm({ kind: app.view === 'spending' ? app.spend.kind : 'expense' }); },
  'manage-categories': categoriesSheet,
  'new-category'() { categoryForm({ kind: app.view === 'spending' ? app.spend.kind : 'expense' }); },
  'edit-category'(el) { categoryForm({ id: el.dataset.arg }); },
  'spend-new-category'() {
    const form = byId('sheet').querySelector('form[data-form="spend"]');
    if (!form) return;
    const draft = spendDraft(form);
    categoryForm({ kind: draft.kind, returnTo: draft });
  },
  'category-back'() {
    const back = app.categoryReturn;
    app.categoryReturn = null;
    if (back) spendForm({ txId: back.txId, draft: back });
    else closeSheet();
  },
  'delete-category'(el) {
    const category = spendCategoryById(el.dataset.arg);
    if (!category || S.isFixedCategory(category.id)) return;
    const other = category.kind === 'income' ? S.OTHER_INCOME_ID : S.OTHER_EXPENSE_ID;
    const count = app.state.transactions.filter((t) => t.spendCategoryId === category.id).length;
    const otherName = (spendCategoryById(other) || { name: 'Other' }).name;
    confirmSheet({
      title: `Delete ${category.name}?`,
      body: count
        ? `Its ${count} ${count === 1 ? 'entry moves' : 'entries move'} to ${otherName}. The money itself is not touched.`
        : 'Nothing is filed under it yet, so nothing else changes.',
      confirmLabel: 'Delete it',
      danger: true,
      onConfirm: () => {
        commit((draft) => {
          for (const t of draft.transactions) if (t.spendCategoryId === category.id) t.spendCategoryId = other;
          draft.spendCategories = draft.spendCategories.filter((c) => c.id !== category.id);
        }, { silent: true });
        if (app.spend.filter === category.id) app.spend.filter = '';
        render();
        categoriesSheet();
      }
    });
  },

  'delete-tx'(el) {
    const tx = app.state.transactions.find((t) => t.id === el.dataset.arg);
    if (!tx) return;
    const account = accountById(tx.accountId);
    confirmSheet({
      title: 'Delete this entry?',
      body: `${formatMoney(tx.amountPence)} ${tx.direction === 'out' ? 'out of' : 'into'} `
        + `${account ? account.name : 'a deleted account'} on ${longDate(tx.date)}. Every chart will be redrawn without it.`,
      confirmLabel: 'Delete it',
      danger: true,
      onConfirm: () => {
        commit((draft) => { draft.transactions = draft.transactions.filter((t) => t.id !== tx.id); }, { silent: true });
        closeSheet();
        render();
      }
    });
  },

  'save-price'(el) {
    const account = accountById(el.dataset.arg);
    const input = byId('unit-price');
    if (!account || !input) return;
    const parsed = parseMoneyToPence(input.value, { allowZero: true });
    if (!parsed.ok) {
      const hint = byId('price-hint');
      if (hint) { hint.textContent = parsed.error; hint.className = 'field-error'; }
      input.classList.add('has-error');
      return;
    }
    commit((draft) => {
      const target = draft.accounts.find((a) => a.id === account.id);
      target.unitPricePence = parsed.pence;
      target.priceUpdatedAt = todayISO();
      target.priceSource = 'manual';
    });
  },

  'export-json': exportJson,
  'export-csv': exportCsv,
  'export-damaged': exportDamaged,
  'import-json': importJson,

  'load-demo'() {
    confirmSheet({
      title: 'Load the demo data?',
      body: 'This replaces everything currently in the app with twelve months of made up activity, so you can see every chart working.',
      confirmLabel: 'Load it',
      extraAction: app.state.transactions.length ? { label: 'Export what I have first', action: 'export-json' } : null,
      onConfirm: () => {
        const next = demoState(todayISO());
        app.state = next;
        store.save(app.state);
        closeSheet();
        dropBanners('welcome');
        app.view = 'home';
        render();
        window.scrollTo(0, 0);
        addBanner({
          kind: 'success', title: 'Demo data loaded',
          body: `${next.transactions.length} entries across ${next.accounts.length} accounts. Clear it in Settings when you have finished looking.`
        });
      }
    });
  },

  'clear-all'() {
    confirmSheet({
      title: 'Clear everything?',
      body: 'Every account, entry and goal is removed from this browser and cannot be recovered without a backup file. The ten starting accounts come back empty.',
      confirmLabel: 'Clear it all',
      danger: true,
      extraAction: app.state.transactions.length ? { label: 'Export a backup first', action: 'export-json' } : null,
      onConfirm: () => {
        store.clearAll();
        app.state = emptyStateWithDefaults(todayISO());
        store.save(app.state);
        app.banners = [];
        closeSheet();
        app.view = 'home';
        render();
        addBanner({ kind: 'info', title: 'All data cleared', body: 'You are back to an empty start.' });
      }
    });
  },

  'plan-create'(el) {
    const plan = el.dataset.arg === 'house'
      ? P.housePlan(app.state.accounts)
      : normalisePlan({ name: 'My plan', startMonth: todayISO().slice(0, 7), years: 10, lines: [], purchase: null, notes: '' });
    commit((draft) => { draft.plan = plan; });
    window.scrollTo(0, 0);
  },
  'plan-settings': planSettingsForm,
  'plan-line'(el) { lineForm(el.dataset.arg || null); },
  'plan-phase'(el) { phaseForm(el.dataset.arg, el.dataset.phase || null); },
  'plan-purchase': purchaseForm,

  'plan-line-delete'(el) {
    const line = app.state.plan.lines.find((l) => l.id === el.dataset.arg);
    if (!line) return;
    confirmSheet({
      title: `Delete ${line.name}?`,
      body: 'Its monthly amounts go with it, and any line that sent money to it will count that money as unplanned instead. Your accounts are not touched.',
      confirmLabel: 'Delete it',
      danger: true,
      onConfirm: () => {
        savePlan((plan) => { plan.lines = plan.lines.filter((l) => l.id !== line.id); });
        closeSheet();
        render();
      }
    });
  },

  'plan-phase-delete'(el) {
    const lineId = el.dataset.arg;
    savePlan((plan) => {
      const line = plan.lines.find((l) => l.id === lineId);
      if (line) line.phases = line.phases.filter((p) => p.id !== el.dataset.phase);
    });
    lineForm(lineId);
    render();
  },

  'plan-purchase-delete'() {
    savePlan((plan) => { plan.purchase = null; });
    closeSheet();
    render();
  },

  'plan-delete'() {
    confirmSheet({
      title: 'Delete the plan?',
      body: 'This removes the plan and every figure in it. Your accounts and entries are not touched. Export a backup first if you might want it back.',
      confirmLabel: 'Delete the plan',
      danger: true,
      extraAction: { label: 'Export a backup first', action: 'export-json' },
      onConfirm: () => {
        commit((draft) => { draft.plan = null; }, { silent: true });
        closeSheet();
        render();
      }
    });
  },

  'refresh-prices': refreshPrices,
  'apply-update': applyUpdate,

  'recovery-export'() {
    try {
      const snapshot = store.rawSnapshot();
      store.downloadText(`phthalo-finance-recovery-${todayISO()}.json`,
        snapshot.primary || store.toExportJson(app.state || {}), 'application/json');
    } catch {
      window.alert('The export could not run. Copy the technical detail below and reload.');
    }
  },

  'recovery-reload'() { window.location.reload(); },

  'run-confirm'() {
    const handler = app.pendingConfirm;
    app.pendingConfirm = null;
    if (typeof handler === 'function') handler();
  }
};

/* ------------------------------------------------------------------ */
/* Event wiring                                                        */
/* ------------------------------------------------------------------ */

document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) {
    if (event.target.id === 'sheet-backdrop') closeSheet();
    return;
  }
  if (target.disabled) return;
  const handler = ACTIONS[target.dataset.action];
  if (typeof handler !== 'function') return;
  event.preventDefault();
  hideTooltip();
  try {
    handler(target);
  } catch (error) {
    addBanner({ kind: 'error', title: 'That did not work', body: `${error.message}. Nothing has been changed.` });
  }
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  try {
    const kind = form.dataset.form;
    if (kind === 'account') handleAccountSubmit(form);
    else if (kind === 'transaction') {
      const force = form.dataset.forceNext === '1';
      form.dataset.forceNext = '';
      handleTransactionSubmit(form, { force });
    } else if (kind === 'spend') {
      const force = form.dataset.forceNext === '1';
      form.dataset.forceNext = '';
      handleSpendSubmit(form, { force });
    } else if (kind === 'spend-category') handleCategorySubmit(form);
    else if (kind === 'goal') handleGoalSubmit(form);
    else if (kind === 'plan-settings') handlePlanSettingsSubmit(form);
    else if (kind === 'plan-line') handlePlanLineSubmit(form);
    else if (kind === 'plan-phase') handlePlanPhaseSubmit(form);
    else if (kind === 'plan-purchase') handlePlanPurchaseSubmit(form);
  } catch (error) {
    addBanner({ kind: 'error', title: 'That could not be saved', body: `${error.message}. Nothing has been changed.` });
  }
});

// Selects that change what is shown without saving anything.
document.addEventListener('change', (event) => {
  const el = event.target.closest && event.target.closest('[data-change]');
  if (!el) return;
  if (el.dataset.change === 'home-filter') {
    app.homeCategory = el.value;
    applyHomeFilter();
  } else if (el.dataset.change === 'activity-account' || el.dataset.change === 'activity-dir') {
    app[el.dataset.change === 'activity-account' ? 'activityAccount' : 'activityDir'] = el.value;
    app.activityLimit = ACTIVITY_PAGE;
    renderActivityList();
  } else if (el.dataset.change === 'plan-year') {
    app.planYear = Number(el.value);
    render();
  } else if (el.dataset.change === 'line-kind') {
    const form = el.closest('form');
    form.querySelectorAll('[data-kind-field]').forEach((field) => { field.hidden = field.dataset.kindField !== el.value; });
    form.querySelectorAll('[data-kind-label]').forEach((label) => { label.textContent = label.dataset[el.value]; });
  } else if (el.dataset.change === 'phase-when') {
    const field = el.closest('form').querySelector(`[data-month-for="${el.dataset.target}"]`);
    if (field) field.hidden = el.value !== 'month';
  }
});

// Search boxes filter in place as you type.
document.addEventListener('input', (event) => {
  const el = event.target.closest && event.target.closest('[data-input]');
  if (!el) return;
  if (el.dataset.input === 'home-search') { app.homeQuery = el.value; applyHomeFilter(); }
  else if (el.dataset.input === 'activity-search') {
    app.activityQuery = el.value;
    // Older entries are drawn the first time a search needs them.
    const holder = byId('activity-list');
    if (holder && holder.dataset.all !== 'true' && el.value.trim()) renderActivityList();
    else applyActivityFilter();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  hideTooltip();
  if (app.sheetOpen) closeSheet();
});

// Tooltips on hover, on focus and on tap.
document.addEventListener('pointerover', (event) => {
  const target = event.target.closest && event.target.closest('[data-tip-value]');
  if (target) showTooltip(target);
});
document.addEventListener('pointerout', (event) => {
  if (event.target.closest && event.target.closest('[data-tip-value]')) hideTooltip();
});
document.addEventListener('focusin', (event) => {
  const target = event.target.closest && event.target.closest('[data-tip-value]');
  if (target) showTooltip(target);
});
document.addEventListener('focusout', hideTooltip);
document.addEventListener('scroll', hideTooltip, { passive: true });

let resizeTimer = null;
window.addEventListener('resize', () => {
  if (resizeTimer) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (Math.abs(window.innerWidth - app.lastWidth) > 8) render();
  }, 160);
});

/* ------------------------------------------------------------------ */

try {
  boot();
} catch (error) {
  showRecovery('The app could not start.', error && error.stack ? error.stack : String(error));
}

// Handy for the browser test page and for poking about in the console.
window.phthalo = { app, store, todayISO };
