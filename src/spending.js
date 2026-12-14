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
  DEFAULT_SPEND_CATEGORIES, NEUTRAL_SLOT, OTHER_EXPENSE_ID, OTHER_INCOME_ID, SLOT_NAMES, SPEND_ICONS,
  SPEND_KINDS, SPEND_SLOTS, addDays, daysInMonth, defaultSpendCategories, isFixedCategory, isValidISODate,
  normaliseSpendCategories, parseISODate, toISODate
} from './logic.js';

export {
  DEFAULT_SPEND_CATEGORIES, NEUTRAL_SLOT, OTHER_EXPENSE_ID, OTHER_INCOME_ID, SLOT_NAMES, SPEND_ICONS,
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
