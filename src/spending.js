/**
 * spending.js
 *
 * Day to day spending and income, recorded against an everyday account
 * such as the current account. Pure: no DOM, no storage, no clock.
 *
 * An expense is an ordinary entry, money out of a balance account, that
 * also carries a spending category. That keeps one source of truth: the
 * account's balance, net worth and every chart already see the money
 * leave, and the Spending screen only adds the question of what it went
 * on. Money in with an expense category is a refund and reduces that
 * category; money in with an income category is income.
 *
 * Categories are kept in state.spendCategories, whose shape lives in
 * logic.js with the rest of the saved state. Each has a colour slot,
 * 0 to 7, from one fixed palette that was checked for colour blindness in
 * the order it is listed, or -1 for the neutral grey that "Other" wears.
 * A colour belongs to its category, never to its rank, so filtering or a
 * change of period never repaints anything.
 */

import {
  CASH_ID, DEFAULT_SPEND_CATEGORIES, NEUTRAL_SLOT, OTHER_EXPENSE_ID, OTHER_INCOME_ID, SLOT_NAMES, SPEND_ICONS,
  SPEND_KINDS, SPEND_SLOTS, addDays, daysInMonth, defaultSpendCategories, isFixedCategory, isValidISODate,
  normaliseSpendCategories, parseISODate, toISODate
} from './logic.js';

export {
  CASH_ID, DEFAULT_SPEND_CATEGORIES, NEUTRAL_SLOT, OTHER_EXPENSE_ID, OTHER_INCOME_ID, SLOT_NAMES, SPEND_ICONS,
  SPEND_KINDS, SPEND_SLOTS, defaultSpendCategories, isFixedCategory, normaliseSpendCategories
};


export function categoryMap(state) {
  return new Map((state.spendCategories || []).map((c) => [c.id, c]));
}

/** The category an entry counts under, falling back to Other when its category was deleted. */
export function categoryOf(tx, cats) {
  if (!tx.spendCategoryId) return null;
  const found = cats.get(tx.spendCategoryId);
  if (found) return found;
  return cats.get(OTHER_EXPENSE_ID) || null;
}

/* ------------------------------------------------------------------ */
/* Periods                                                             */
/* ------------------------------------------------------------------ */

export const PERIODS = ['day', 'week', 'month', 'year'];

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Monday is 0, as weeks start on a Monday in the UK. */
function weekday(iso) {
  const { year, month, day } = parseISODate(iso);
  return (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
}

/**
 * The period of a given kind that contains a date: { start, end, label },
 * both ends inclusive.
 */
export function periodRange(kind, anchorISO) {
  const [y, m, d] = anchorISO.split('-').map(Number);
  if (kind === 'day') {
    return { start: anchorISO, end: anchorISO, label: `${DAYS[weekday(anchorISO)]} ${d} ${MONTHS[m - 1]} ${y}` };
  }
  if (kind === 'week') {
    const start = addDays(anchorISO, -weekday(anchorISO));
    const end = addDays(start, 6);
    const [sy, sm, sd] = start.split('-').map(Number);
    const [ey, em, ed] = end.split('-').map(Number);
    let label;
    if (sy !== ey) label = `${sd} ${MONTHS[sm - 1]} ${sy} to ${ed} ${MONTHS[em - 1]} ${ey}`;
    else if (sm !== em) label = `${sd} ${MONTHS[sm - 1]} to ${ed} ${MONTHS[em - 1]} ${ey}`;
    else label = `${sd} to ${ed} ${MONTHS[em - 1]} ${ey}`;
    return { start, end, label };
  }
  if (kind === 'year') {
    return { start: toISODate(y, 1, 1), end: toISODate(y, 12, 31), label: String(y) };
  }
  return { start: toISODate(y, m, 1), end: toISODate(y, m, daysInMonth(y, m)), label: `${MONTHS[m - 1]} ${y}` };
}

/** The anchor date one period earlier (step -1) or later (step 1). */
export function shiftPeriod(kind, anchorISO, step) {
  const [y, m, d] = anchorISO.split('-').map(Number);
  if (kind === 'day') return addDays(anchorISO, step);
  if (kind === 'week') return addDays(anchorISO, 7 * step);
  if (kind === 'year') {
    const ny = y + step;
    return toISODate(ny, m, Math.min(d, daysInMonth(ny, m)));
  }
  const index = (y * 12) + (m - 1) + step;
  const ny = Math.floor(index / 12);
  const nm = index - (ny * 12) + 1;
  return toISODate(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

/* ------------------------------------------------------------------ */
/* Totals                                                              */
/* ------------------------------------------------------------------ */

/**
 * How much an entry adds to its category's total: spending counts money
 * out and takes refunds off, income counts money in and takes money out
 * off. Zero for an entry with no category or of the other kind.
 */
export function spendSigned(tx, category, kind) {
  if (!category || category.kind !== kind) return 0;
  const amount = Math.abs(Math.round(tx.amountPence || 0));
  const out = tx.direction === 'out';
  if (kind === 'expense') return out ? amount : -amount;
  return out ? -amount : amount;
}

/** Entries with a category of this kind, between two dates inclusive, newest first. */
export function spendEntries(state, kind, start, end) {
  const cats = categoryMap(state);
  return (state.transactions || [])
    .filter((tx) => tx.spendCategoryId && tx.date >= start && tx.date <= end)
    .map((tx) => ({ tx, category: categoryOf(tx, cats) }))
    .filter((row) => row.category && row.category.kind === kind)
    .sort((a, b) => (a.tx.date < b.tx.date ? 1 : a.tx.date > b.tx.date ? -1
      : String(b.tx.createdAt || '').localeCompare(String(a.tx.createdAt || ''))));
}

/**
 * Totals for one kind over a period.
 * Returns { totalPence, rows: [{ category, pence, count, share }] }, the
 * rows largest first, with shares that add up to one. A category whose
 * refunds outweigh its spending in the period shows as zero rather than
 * as negative spending.
 */
export function spendingSummary(state, { kind = 'expense', start, end }) {
  const byId = new Map();
  for (const { tx, category } of spendEntries(state, kind, start, end)) {
    const row = byId.get(category.id) || { category, pence: 0, count: 0 };
    row.pence += spendSigned(tx, category, kind);
    row.count += 1;
    byId.set(category.id, row);
  }
  const rows = Array.from(byId.values()).map((r) => ({ ...r, pence: Math.max(0, r.pence) }));
  const totalPence = rows.reduce((n, r) => n + r.pence, 0);
  rows.sort((a, b) => b.pence - a.pence || a.category.name.localeCompare(b.category.name));
  for (const r of rows) r.share = totalPence ? r.pence / totalPence : 0;
  return { totalPence, rows };
}

/** The total for each of the last few months up to and including the anchor's month. */
export function monthlySpending(state, { kind = 'expense', anchor, months = 6 }) {
  const out = [];
  let cursor = anchor;
  for (let i = 0; i < months; i += 1) {
    const range = periodRange('month', cursor);
    out.unshift({ month: range.start.slice(0, 7), pence: spendingSummary(state, { kind, start: range.start, end: range.end }).totalPence });
    cursor = shiftPeriod('month', cursor, -1);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Month by month, category by category                                */
/* ------------------------------------------------------------------ */

function monthKey(iso) { return iso.slice(0, 7); }

/** The first month with any entry of this kind, as YYYY-MM, or null. */
export function firstSpendMonth(state, kind) {
  const cats = categoryMap(state);
  let first = null;
  for (const tx of state.transactions || []) {
    if (!tx.spendCategoryId) continue;
    const c = categoryOf(tx, cats);
    if (!c || c.kind !== kind) continue;
    if (!first || tx.date < first) first = tx.date;
  }
  return first ? monthKey(first) : null;
}

/** Totals by category id over two dates inclusive, refunds netted, never below zero. */
function totalsById(state, kind, start, end) {
  const map = new Map();
  for (const row of spendingSummary(state, { kind, start, end }).rows) map.set(row.category.id, row.pence);
  return map;
}

/**
 * How each category's month compares with the owner's usual.
 *
 * The month is the one holding `anchor`. "Usual" is the average of up to
 * `lookback` earlier months, counting only months since the first entry of
 * this kind was recorded, so the months before the app was in use do not
 * drag the average down. When the month is still running, the comparison
 * is like for like: this month so far against the earlier months up to the
 * same day, so the 14th is never judged against a whole month.
 *
 * Returns {
 *   month, partial, throughDay, compared (how many earlier months),
 *   months: [YYYY-MM, oldest first, ending with this month],
 *   total: { pence, usual, change },
 *   rows: [{ category, pence, usual, change, series: [pence per month] }]
 * } with `usual` and `change` null when there is nothing to compare with.
 */
export function categoryTrends(state, { kind = 'expense', anchor, today, lookback = 6, months = 6 }) {
  const range = periodRange('month', anchor);
  const month = monthKey(range.start);
  const partial = today >= range.start && today < range.end;
  const throughDay = partial ? Number(today.slice(8, 10)) : null;
  const end = partial ? today : range.end;
  const now = totalsById(state, kind, range.start, end);

  const first = firstSpendMonth(state, kind);
  const earlier = [];
  let cursor = anchor;
  for (let i = 0; i < lookback; i += 1) {
    cursor = shiftPeriod('month', cursor, -1);
    const r = periodRange('month', cursor);
    if (!first || monthKey(r.start) < first) break;
    const [y, m] = r.start.split('-').map(Number);
    const stop = partial ? toISODate(y, m, Math.min(throughDay, daysInMonth(y, m))) : r.end;
    earlier.push(totalsById(state, kind, r.start, stop));
  }

  const series = [];
  const labels = [];
  cursor = anchor;
  for (let i = 0; i < months; i += 1) {
    const r = periodRange('month', cursor);
    labels.unshift(monthKey(r.start));
    series.unshift(totalsById(state, kind, r.start, i === 0 ? end : r.end));
    cursor = shiftPeriod('month', cursor, -1);
  }

  const average = (id) => (earlier.length
    ? Math.round(earlier.reduce((n, m) => n + (m.get(id) || 0), 0) / earlier.length)
    : null);
  const cats = (state.spendCategories || []).filter((c) => c.kind === kind);
  // A deleted category's entries already count under Other in every total.
  const rows = [];
  for (const category of cats) {
    const pence = now.get(category.id) || 0;
    const usual = average(category.id);
    const line = series.map((m) => m.get(category.id) || 0);
    if (!pence && !usual && !line.some(Boolean)) continue;
    rows.push({ category, pence, usual, change: usual === null ? null : pence - usual, series: line });
  }
  rows.sort((a, b) => b.pence - a.pence || (b.usual || 0) - (a.usual || 0) || a.category.name.localeCompare(b.category.name));

  const sum = (m) => Array.from(m.values()).reduce((n, v) => n + v, 0);
  const totalNow = sum(now);
  const totalUsual = earlier.length ? Math.round(earlier.reduce((n, m) => n + sum(m), 0) / earlier.length) : null;
  return {
    month, partial, throughDay, compared: earlier.length, months: labels,
    total: { pence: totalNow, usual: totalUsual, change: totalUsual === null ? null : totalNow - totalUsual },
    rows
  };
}

/**
 * Whether a change from the usual is worth remarking on: within a tenth of
 * the usual, or under £5, it reads as about the same.
 */
export function changeVerdict(change, usual) {
  if (change === null || usual === null) return 'none';
  if (Math.abs(change) < Math.max(500, Math.round(Math.abs(usual) * 0.1))) return 'same';
  return change > 0 ? 'more' : 'less';
}

/** One category's total for each of the last few months up to the anchor's month. */
export function categoryMonthly(state, { categoryId, anchor, months = 6 }) {
  const cats = categoryMap(state);
  const category = cats.get(categoryId);
  if (!category) return [];
  const out = [];
  let cursor = anchor;
  for (let i = 0; i < months; i += 1) {
    const r = periodRange('month', cursor);
    out.unshift({ month: monthKey(r.start), pence: totalsById(state, category.kind, r.start, r.end).get(categoryId) || 0 });
    cursor = shiftPeriod('month', cursor, -1);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Money out with no category                                          */
/* ------------------------------------------------------------------ */

/**
 * The accounts day to day spending comes out of: any balance account that
 * already has a categorised entry, the one remembered in the expense form,
 * and anything named like a current account.
 */
export function everydayAccountIds(state) {
  const ids = new Set();
  const accounts = (state.accounts || []).filter((a) => a.type === 'balance');
  const balanceIds = new Set(accounts.map((a) => a.id));
  for (const tx of state.transactions || []) {
    if (tx.spendCategoryId && balanceIds.has(tx.accountId)) ids.add(tx.accountId);
  }
  const remembered = state.settings && state.settings.spendAccountId;
  if (remembered && balanceIds.has(remembered)) ids.add(remembered);
  for (const a of accounts) {
    if (!a.archived && /current|everyday|checking/i.test(a.name)) ids.add(a.id);
  }
  return ids;
}

/**
 * Money that left an everyday account between two dates without a
 * spending category: a cash machine visit recorded as a plain withdrawal,
 * a transfer to savings, a bill not yet filed. Newest first. These are
 * not added to spending, because a transfer to your own savings is not
 * money spent, but they are shown so nothing leaves unseen.
 */
export function uncategorisedOut(state, { start, end }) {
  const ids = everydayAccountIds(state);
  return (state.transactions || [])
    .filter((tx) => tx.direction === 'out' && !tx.spendCategoryId && ids.has(tx.accountId)
      && tx.date >= start && tx.date <= end)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1
      : String(b.createdAt || '').localeCompare(String(a.createdAt || ''))));
}

/**
 * Accounts that day to day money can come from or go to: balance
 * accounts, the everyday ones first.
 */
export function spendAccounts(accounts) {
  const usable = accounts.filter((a) => !a.archived && a.type === 'balance');
  const rank = (a) => (/current|everyday|spending|checking/i.test(a.name) ? 0 : a.category === 'Cash' ? 1 : 2);
  return usable.slice().sort((a, b) => rank(a) - rank(b) || (a.order || 0) - (b.order || 0));
}

export function isValidPeriodAnchor(iso) {
  return isValidISODate(iso);
}
