/**
 * cases.js
 *
 * The assertions themselves, kept separate from the runner so that the
 * Node test runner and the in browser test page run exactly the same
 * checks rather than two copies that can drift apart.
 *
 *   node --test          runs them through tests/logic.test.js
 *   tests.html           runs them in the browser, on the phone
 *
 * Every case uses a fixed "today" so results never change with the clock.
 */

import * as L from '../src/logic.js';
import * as P from '../src/plan.js';
import * as S from '../src/spending.js';

/** Set by whichever runner is in charge before the cases run. */
let assert;
export function useAssert(implementation) { assert = implementation; }

export const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

const TODAY = '2026-08-26';

/* ------------------------------------------------------------------ */
/* Builders                                                            */
/* ------------------------------------------------------------------ */

let sequence = 0;
function tx(accountId, date, direction, pounds, extra = {}) {
  sequence += 1;
  return {
    id: `tx_${sequence}`,
    accountId,
    date,
    direction,
    amountPence: Math.round(pounds * 100),
    unitsE8: 0,
    unitPricePence: null,
    note: '',
    createdAt: `${date}T00:00:0${sequence % 10}.000Z`,
    ...extra
  };
}

function account(id, name, type, category, extra = {}) {
  return {
    id,
    name,
    type,
    category,
    order: 0,
    colourIndex: 5,
    archived: false,
    goal: null,
    note: '',
    ...extra
  };
}

function makeState(accounts, transactions) {
  return L.normaliseState(
    { accounts, transactions, schemaVersion: L.SCHEMA_VERSION },
    TODAY
  );
}

/* ------------------------------------------------------------------ */
/* Net worth                                                           */
/* ------------------------------------------------------------------ */

test('net worth mixes assets and debt', () => {
  const state = makeState(
    [
      account('savings', 'Savings account', 'balance', 'Cash', { order: 0 }),
      account('isa', 'Stocks and Shares ISA', 'balance', 'Investments', { order: 1 }),
      account('debt', 'Debt', 'liability', 'Debt', { order: 2 })
    ],
    [
      tx('savings', '2026-01-10', 'in', 5000),
      tx('isa', '2026-01-10', 'in', 3000),
      tx('debt', '2026-01-10', 'in', 2000)
    ]
  );
  const nw = L.netWorthAt(state, TODAY);
  assert.equal(nw.assetsPence, 800000);
  assert.equal(nw.liabilitiesPence, 200000);
  assert.equal(nw.netWorthPence, 600000);
});

test('net worth can be negative when debt outweighs assets', () => {
  const state = makeState(
    [
      account('current', 'Current account', 'balance', 'Cash', { order: 0 }),
      account('debt', 'Debt', 'liability', 'Debt', { order: 1 })
    ],
    [
      tx('current', '2026-02-01', 'in', 250.5),
      tx('debt', '2026-02-01', 'in', 4000)
    ]
  );
  const nw = L.netWorthAt(state, TODAY);
  assert.equal(nw.netWorthPence, 25050 - 400000);
  assert.equal(nw.netWorthPence, -374950);
  assert.equal(L.formatMoney(nw.netWorthPence), '-£3,749.50');
});

test('adding then withdrawing returns to exactly the starting balance', () => {
  // 0.1 + 0.2 is the classic floating point trap. In pence it is exact.
  const state = makeState(
    [account('savings', 'Savings account', 'balance', 'Cash')],
    [
      tx('savings', '2026-01-01', 'in', 1000),
      tx('savings', '2026-01-02', 'in', 0.1),
      tx('savings', '2026-01-03', 'in', 0.2),
      tx('savings', '2026-01-04', 'out', 0.3),
      tx('savings', '2026-01-05', 'in', 19.99),
      tx('savings', '2026-01-06', 'out', 19.99)
    ]
  );
  const balances = L.balancesAt(state, TODAY);
  assert.equal(balances.get('savings').valuePence, 100000);
  assert.equal(L.formatMoney(balances.get('savings').valuePence), '£1,000.00');
});

test('a thousand small round trips leave no drift at all', () => {
  const entries = [];
  for (let i = 0; i < 1000; i += 1) {
    entries.push(tx('savings', '2026-03-01', 'in', 0.01));
    entries.push(tx('savings', '2026-03-02', 'out', 0.01));
  }
  const state = makeState([account('savings', 'Savings', 'balance', 'Cash')], entries);
  assert.equal(L.balancesAt(state, TODAY).get('savings').valuePence, 0);
});

/* ------------------------------------------------------------------ */
/* Daily series and backdating                                         */
/* ------------------------------------------------------------------ */

test('a backdated transaction slots into the right place in the daily series', () => {
  const accounts = [account('savings', 'Savings account', 'balance', 'Cash')];
  const before = makeState(accounts, [
    tx('savings', '2026-01-01', 'in', 100),
    tx('savings', '2026-01-05', 'in', 100)
  ]);
  const seriesBefore = L.buildDailySeries(before, { today: '2026-01-05' });
  assert.equal(seriesBefore.length, 5);
  assert.deepEqual(
    seriesBefore.map((p) => p.netWorthPence),
    [10000, 10000, 10000, 10000, 20000]
  );

  // Insert an entry dated between the two existing ones.
  const after = makeState(accounts, [
    ...before.transactions,
    tx('savings', '2026-01-03', 'in', 50)
  ]);
  const seriesAfter = L.buildDailySeries(after, { today: '2026-01-05' });
  assert.deepEqual(
    seriesAfter.map((p) => p.netWorthPence),
    [10000, 10000, 15000, 15000, 25000],
    'the backdated entry must lift the line from the 3rd onwards, not from today'
  );
  assert.deepEqual(seriesAfter.map((p) => p.date), [
    '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'
  ]);
});

test('a backdated transaction is still correct when entered out of order', () => {
  // Same three entries, supplied to the state in a scrambled order.
  const accounts = [account('savings', 'Savings account', 'balance', 'Cash')];
  const scrambled = makeState(accounts, [
    tx('savings', '2026-01-05', 'in', 100),
    tx('savings', '2026-01-01', 'in', 100),
    tx('savings', '2026-01-03', 'in', 50)
  ]);
  const series = L.buildDailySeries(scrambled, { today: '2026-01-05' });
  assert.deepEqual(series.map((p) => p.netWorthPence), [10000, 10000, 15000, 15000, 25000]);
});

test('editing an old transaction rewrites the whole history after it', () => {
  const accounts = [account('savings', 'Savings account', 'balance', 'Cash')];
  const original = makeState(accounts, [
    tx('savings', '2026-01-01', 'in', 100),
    tx('savings', '2026-01-03', 'in', 50),
    tx('savings', '2026-01-05', 'in', 100)
  ]);
  const firstId = L.sortedTransactions(original)[0].id;

  // Change the very first entry from 100 to 400.
  const edited = makeState(
    accounts,
    original.transactions.map((t) => (t.id === firstId ? { ...t, amountPence: 40000 } : t))
  );
  const series = L.buildDailySeries(edited, { today: '2026-01-05' });
  assert.deepEqual(
    series.map((p) => p.netWorthPence),
    [40000, 40000, 45000, 45000, 55000],
    'every day from the edited entry onwards must move, not just today'
  );

  // Moving that same entry to a later date must also rewrite the line.
  const moved = makeState(
    accounts,
    original.transactions.map((t) => (t.id === firstId ? { ...t, date: '2026-01-04' } : t))
  );
  assert.deepEqual(
    L.buildDailySeries(moved, { today: '2026-01-05' }).map((p) => p.netWorthPence),
    [5000, 15000, 25000],
    'moving the first entry later also moves the start of the series'
  );
});

test('deleting a transaction removes its effect from every earlier day too', () => {
  const accounts = [account('savings', 'Savings account', 'balance', 'Cash')];
  const state = makeState(accounts, [
    tx('savings', '2026-01-01', 'in', 100),
    tx('savings', '2026-01-03', 'in', 50)
  ]);
  const middle = L.sortedTransactions(state)[1].id;
  const pruned = makeState(accounts, state.transactions.filter((t) => t.id !== middle));
  assert.deepEqual(
    L.buildDailySeries(pruned, { today: '2026-01-04' }).map((p) => p.netWorthPence),
    [10000, 10000, 10000, 10000]
  );
});

test('one account history is built the same way as net worth', () => {
  const state = makeState(
    [
      account('savings', 'Savings', 'balance', 'Cash', { order: 0 }),
      account('other', 'Other', 'balance', 'Cash', { order: 1 }),
      account('debt', 'Debt', 'liability', 'Debt', { order: 2 })
    ],
    [
      tx('savings', '2026-08-20', 'in', 100),
      tx('other', '2026-08-21', 'in', 999),
      tx('savings', '2026-08-24', 'in', 50),
      tx('debt', '2026-08-22', 'in', 300),
      tx('debt', '2026-08-25', 'out', 100)
    ]
  );
  const savings = L.accountSeries(state, 'savings', { today: TODAY });
  assert.equal(savings[0].date, '2026-08-20', 'starts at the account first entry');
  assert.equal(savings[savings.length - 1].date, TODAY);
  assert.deepEqual(savings.map((p) => p.valuePence),
    [10000, 10000, 10000, 10000, 15000, 15000, 15000], 'other accounts are left out');

  const debt = L.accountSeries(state, 'debt', { today: TODAY });
  assert.deepEqual(debt.map((p) => p.valuePence), [30000, 30000, 30000, 20000, 20000],
    'a debt is reported as the positive amount owed');

  assert.deepEqual(L.accountSeries(state, 'missing', { today: TODAY }), []);
});

test('one account history starts no more than a year back', () => {
  const state = makeState(
    [account('savings', 'Savings', 'balance', 'Cash')],
    [tx('savings', '2023-01-01', 'in', 100), tx('savings', '2026-08-01', 'in', 50)]
  );
  const series = L.accountSeries(state, 'savings', { today: TODAY });
  assert.equal(series[0].date, '2025-08-26');
  assert.equal(series[0].valuePence, 10000, 'the older entry still counts toward the starting value');
  assert.equal(series[series.length - 1].valuePence, 15000);
});

test('an archived account or one with no entries has no history to draw', () => {
  const state = makeState(
    [account('a', 'A', 'balance', 'Cash', { archived: true }), account('b', 'B', 'balance', 'Cash')],
    [tx('a', '2026-01-01', 'in', 100)]
  );
  assert.deepEqual(L.accountSeries(state, 'a', { today: TODAY }), []);
  assert.deepEqual(L.accountSeries(state, 'b', { today: TODAY }), []);
});

test('the daily series covers a requested window even with no transactions in it', () => {
  const state = makeState([account('savings', 'Savings', 'balance', 'Cash')], []);
  const series = L.buildDailySeries(state, { today: '2026-01-03', fromDate: '2026-01-01' });
  assert.equal(series.length, 3);
  assert.ok(series.every((p) => p.netWorthPence === 0));
});

/* ------------------------------------------------------------------ */
/* Quantity holdings                                                   */
/* ------------------------------------------------------------------ */

test('quantity value is exact and handles a zero or missing price', () => {
  assert.equal(L.quantityValuePence(L.UNIT_SCALE, 5000000), 5000000); // 1 unit at 50,000
  assert.equal(L.quantityValuePence(L.UNIT_SCALE / 2, 5000000), 2500000); // half a unit
  assert.equal(L.quantityValuePence(L.UNIT_SCALE, 0), 0, 'a zero price is worth nothing');
  assert.equal(L.quantityValuePence(L.UNIT_SCALE, undefined), 0, 'a missing price is worth nothing');
  assert.equal(L.quantityValuePence(0, 5000000), 0, 'holding nothing is worth nothing');
  assert.equal(L.quantityValuePence(NaN, 5000000), 0);
});

test('a large holding does not drift by a penny', () => {
  // 15 BTC at 60,000 pounds. The naive multiplication loses precision here.
  const units = 15 * L.UNIT_SCALE;
  const price = 6000000; // 60,000 pounds in pence
  assert.equal(L.quantityValuePence(units, price), 90000000); // 900,000 pounds
  assert.equal(L.formatMoney(L.quantityValuePence(units, price)), '£900,000.00');
});

test('a quantity account with no price set still reports a zero value, not a crash', () => {
  const state = makeState(
    [account('btc', 'Bitcoin', 'quantity', 'Crypto', { unit: 'BTC', unitPricePence: 0 })],
    [tx('btc', '2026-01-01', 'in', 1000, { unitsE8: L.UNIT_SCALE / 10, unitPricePence: null })]
  );
  const balance = L.balancesAt(state, TODAY).get('btc');
  assert.equal(balance.unitsE8, L.UNIT_SCALE / 10);
  assert.equal(balance.valuePence, 0);
});

test('historic value uses the price recorded at the time, not today price', () => {
  const state = makeState(
    [account('btc', 'Bitcoin', 'quantity', 'Crypto', {
      unit: 'BTC', unitPricePence: 8000000, priceUpdatedAt: '2026-01-10'
    })],
    [tx('btc', '2026-01-01', 'in', 4000, { unitsE8: L.UNIT_SCALE, unitPricePence: 400000 })]
  );
  // On the 1st the recorded price was 4,000 pounds a unit.
  assert.equal(L.netWorthAt(state, '2026-01-01').netWorthPence, 400000);
  // By the 10th the stored price of 80,000 pounds applies.
  assert.equal(L.netWorthAt(state, '2026-01-10').netWorthPence, 8000000);
});

test('units for pence converts back and forth without drift', () => {
  const price = 5000000;
  const units = L.unitsForPence(1000000, price); // 10,000 pounds worth
  assert.equal(units, L.UNIT_SCALE / 5);
  assert.equal(L.quantityValuePence(units, price), 1000000);
  assert.equal(L.unitsForPence(1000, 0), 0, 'a zero price cannot buy units');
});

/* ------------------------------------------------------------------ */
/* Dates                                                               */
/* ------------------------------------------------------------------ */

test('impossible dates are rejected', () => {
  assert.equal(L.isValidISODate('2026-02-29'), false, '2026 is not a leap year');
  assert.equal(L.isValidISODate('2024-02-29'), true, '2024 is a leap year');
  assert.equal(L.isValidISODate('2026-13-01'), false);
  assert.equal(L.isValidISODate('2026-00-10'), false);
  assert.equal(L.isValidISODate('2026-04-31'), false);
  assert.equal(L.isValidISODate('26-04-01'), false);
  assert.equal(L.isValidISODate('2026-4-1'), false);
  assert.equal(L.isValidISODate(''), false);
  assert.equal(L.isValidISODate(null), false);
  assert.equal(L.isValidISODate(20260401), false);
});

test('days between is exact and never off by one across a daylight saving change', () => {
  // The UK clocks go forward on 2026-03-29 and back on 2026-10-25.
  assert.equal(L.daysBetween('2026-03-28', '2026-03-30'), 2);
  assert.equal(L.daysBetween('2026-10-24', '2026-10-26'), 2);
  assert.equal(L.daysBetween('2026-01-01', '2026-01-01'), 0);
  assert.equal(L.daysBetween('2026-01-02', '2026-01-01'), -1);
  assert.equal(L.addDays('2026-03-28', 2), '2026-03-30');
  assert.equal(L.addDays('2026-12-31', 1), '2027-01-01');
});

test('time remaining across a month boundary', () => {
  const tr = L.timeRemaining('2026-01-28', '2026-02-03');
  assert.deepEqual(
    { years: tr.years, months: tr.months, days: tr.days },
    { years: 0, months: 0, days: 6 }
  );
  assert.equal(tr.totalDays, 6);

  const tr2 = L.timeRemaining('2026-01-31', '2026-03-01');
  assert.equal(tr2.years, 0);
  assert.equal(tr2.months, 1);
  assert.equal(tr2.days, 1, '31 Jan to 1 Mar is one month and one day');
});

test('time remaining across a leap day', () => {
  const leap = L.timeRemaining('2024-02-28', '2024-03-01');
  assert.equal(leap.days, 2, '2024 has a 29th of February');
  assert.equal(leap.totalDays, 2);

  const common = L.timeRemaining('2023-02-28', '2023-03-01');
  assert.equal(common.days, 1, '2023 has no 29th of February');
  assert.equal(common.totalDays, 1);

  // 29 February plus one year clamps to 28 February, which is the end date.
  const year = L.timeRemaining('2024-02-29', '2025-02-28');
  assert.equal(year.years, 1);
  assert.equal(year.months, 0);
  assert.equal(year.days, 0);
  assert.equal(year.totalDays, 365);
});

test('time remaining reports the past correctly', () => {
  const past = L.timeRemaining('2026-08-26', '2026-08-01');
  assert.equal(past.past, true);
  assert.equal(past.totalDays, 25);
  assert.equal(L.describeTimeRemaining(past), '25 days ago');
});

test('time remaining reads as plain English', () => {
  assert.equal(
    L.describeTimeRemaining(L.timeRemaining('2026-08-26', '2028-10-29')),
    '2 years, 2 months and 3 days'
  );
  assert.equal(L.describeTimeRemaining(L.timeRemaining('2026-08-26', '2026-08-27')), '1 day');
  assert.equal(L.describeTimeRemaining(L.timeRemaining('2026-08-26', '2026-08-26')), '0 days');
});

test('adding months clamps to the end of a short month', () => {
  assert.equal(L.addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(L.addMonths('2024-01-31', 1), '2024-02-29');
  assert.equal(L.addMonths('2026-08-26', -12), '2025-08-26');
  assert.equal(L.addMonths('2026-12-15', 1), '2027-01-15');
});

/* ------------------------------------------------------------------ */
/* Goals                                                               */
/* ------------------------------------------------------------------ */

function goalAccount(goal, type = 'balance') {
  return account('lisa', 'Lifetime ISA', type, 'Property savings', { goal });
}

test('goal with a target date in the future', () => {
  const acc = goalAccount({
    targetPence: 2000000, // 20,000 pounds
    targetDate: '2027-08-26',
    startDate: '2026-08-26',
    startPence: 0
  });
  const p = L.goalProgress(acc, 500000, TODAY); // 5,000 pounds saved
  assert.equal(p.percent, 25);
  assert.equal(p.remainingPence, 1500000);
  assert.equal(p.daysRemaining, 365);
  assert.equal(p.reached, false);
  assert.equal(p.overdue, false);
  assert.equal(p.rates.perDayPence, Math.ceil(1500000 / 365));
  assert.equal(p.rates.perWeekPence, Math.ceil((1500000 * 7) / 365));
  assert.equal(p.rates.perMonthPence, Math.ceil((1500000 * L.DAYS_PER_MONTH) / 365));
  // Checked by hand: 15,000 pounds over 365 days is 41.10 a day.
  assert.equal(L.formatMoney(p.rates.perDayPence), '£41.10');
  assert.equal(L.formatMoney(p.rates.perWeekPence), '£287.68');
  assert.equal(p.timeRemaining.years, 1);
});

test('a goal percentage is what is saved over the target, whatever the starting point', () => {
  // The reported bug: £1,500 in a Lifetime ISA with a £20,000 goal read 0%,
  // because the form fills in the starting point with today's balance and
  // the percentage was measured from there.
  const acc = goalAccount({
    targetPence: 2000000, targetDate: '2028-04-01', startDate: TODAY, startPence: 150000
  });
  const p = L.goalProgress(acc, 150000, TODAY);
  assert.equal(p.percent, 7.5, '£1,500 of £20,000 is 7.5 percent');
  assert.equal(Math.round(p.percent), 8);
  assert.equal(p.remainingPence, 1850000);
  // The starting point still drives the pace line: on day one you are level with it.
  assert.equal(p.pace.status, 'on track');
  assert.equal(p.pace.expectedPence, 150000);
});

test('a debt starts its payoff goal from its highest balance', () => {
  const state = makeState(
    [account('debt', 'Debt', 'liability', 'Debt')],
    [tx('debt', '2026-04-01', 'in', 9031), tx('debt', '2026-05-01', 'out', 188), tx('debt', '2026-06-01', 'out', 188)]
  );
  assert.equal(L.highestBalance(state, 'debt'), 903100);
  assert.equal(L.highestBalance(state, 'nothing'), 0);
  const debt = account('debt', 'Debt', 'liability', 'Debt', {
    goal: { targetPence: 0, targetDate: '2032-03-01', startDate: '2026-04-01', startPence: L.highestBalance(state, 'debt') }
  });
  const p = L.goalProgress(debt, 903100 - 37600, TODAY);
  assert.equal(Math.round(p.percent * 10) / 10, 4.2, '£376 of £9,031 repaid is about 4.2 percent');
});

test('goal pace marker says ahead or behind correctly', () => {
  const acc = goalAccount({
    targetPence: 1200000, targetDate: '2027-08-26', startDate: '2026-08-26', startPence: 0
  });
  // Half way through the year you should be half way to the target.
  // 182 of the 365 days have passed, so a straight line wants 5,983.56.
  const halfway = L.goalProgress(acc, 600000, '2027-02-24');
  assert.equal(halfway.pace.expectedPence, 598356);
  assert.equal(halfway.pace.status, 'on track', 'being 16 pounds ahead on 12,000 is not news');
  assert.equal(halfway.pace.tolerancePence, 6000, 'half a percent of the goal');

  const behind = L.goalProgress(acc, 100000, '2027-02-24');
  assert.equal(behind.pace.status, 'behind');
  assert.ok(behind.pace.differencePence < 0);

  const ahead = L.goalProgress(acc, 1000000, '2027-02-24');
  assert.equal(ahead.pace.status, 'ahead');
  assert.ok(ahead.pace.differencePence > 0);
});

test('goal with a target date already in the past', () => {
  const acc = goalAccount({
    targetPence: 2000000, targetDate: '2026-01-01', startDate: '2025-01-01', startPence: 0
  });
  const p = L.goalProgress(acc, 500000, TODAY);
  assert.equal(p.overdue, true);
  assert.equal(p.status, 'overdue');
  assert.ok(p.daysRemaining < 0);
  assert.equal(p.rates.perDayPence, null, 'there is no rate that reaches a date already gone');
  assert.equal(p.rates.achievable, false);
  assert.equal(p.timeRemaining.past, true);
  assert.equal(p.remainingPence, 1500000);
});

test('goal already exceeded is capped at 100 percent but flagged', () => {
  const acc = goalAccount({
    targetPence: 1000000, targetDate: '2027-01-01', startDate: '2026-01-01', startPence: 0
  });
  const p = L.goalProgress(acc, 1500000, TODAY);
  assert.equal(p.percent, 100, 'the bar is capped');
  assert.equal(Math.round(p.rawPercent), 150, 'the real figure is still available');
  assert.equal(p.exceeded, true);
  assert.equal(p.reached, true);
  assert.equal(p.status, 'exceeded');
  assert.equal(p.remainingPence, 0);
  assert.equal(p.rates.perDayPence, 0);
});

test('a goal of zero is treated as already complete rather than dividing by zero', () => {
  const acc = goalAccount({
    targetPence: 0, targetDate: '2027-01-01', startDate: '2026-01-01', startPence: 0
  });
  const p = L.goalProgress(acc, 0, TODAY);
  assert.equal(Number.isFinite(p.percent), true);
  assert.equal(p.percent, 100);
  assert.equal(p.zeroTarget, true);
  assert.equal(p.remainingPence, 0);
  assert.equal(p.reached, true);
});

test('a goal on an account with a zero balance does not break', () => {
  const acc = goalAccount({
    targetPence: 500000, targetDate: '2027-01-01', startDate: '2026-01-01', startPence: 0
  });
  const p = L.goalProgress(acc, 0, TODAY);
  assert.equal(p.percent, 0);
  assert.equal(p.remainingPence, 500000);
  assert.equal(Number.isFinite(p.rates.perDayPence), true);
});

test('required rate with one day left, and with none', () => {
  const oneDay = L.requiredRates(123456, 1);
  assert.equal(oneDay.perDayPence, 123456, 'one day left means the whole amount today');
  assert.equal(oneDay.perWeekPence, 123456 * 7);
  assert.equal(oneDay.achievable, true);

  const noDays = L.requiredRates(123456, 0);
  assert.equal(noDays.perDayPence, null);
  assert.equal(noDays.perWeekPence, null);
  assert.equal(noDays.perMonthPence, null);
  assert.equal(noDays.achievable, false);

  const negative = L.requiredRates(123456, -10);
  assert.equal(negative.achievable, false);

  const done = L.requiredRates(0, 0);
  assert.equal(done.perDayPence, 0, 'nothing left to save means a rate of zero, not an error');
  assert.equal(done.achievable, true);
});

test('an account with no goal returns nothing rather than throwing', () => {
  assert.equal(L.goalProgress(account('x', 'X', 'balance', 'Cash'), 1000, TODAY), null);
  assert.equal(L.goalProgress(null, 1000, TODAY), null);
});

test('a debt goal counts down to zero rather than up to a target', () => {
  const debt = account('debt', 'Debt', 'liability', 'Debt', {
    interestRatePct: 0,
    goal: { targetPence: 0, targetDate: '2027-08-26', startDate: '2026-08-26', startPence: 500000 }
  });
  const p = L.goalProgress(debt, 250000, TODAY);
  assert.equal(p.isDebt, true);
  assert.equal(p.percent, 50, 'half the debt is paid off');
  assert.equal(p.remainingPence, 250000);
  assert.equal(p.reached, false);

  const cleared = L.goalProgress(debt, 0, TODAY);
  assert.equal(cleared.percent, 100);
  assert.equal(cleared.reached, true);
  assert.equal(cleared.remainingPence, 0);
});

/* ------------------------------------------------------------------ */
/* Debt payoff                                                         */
/* ------------------------------------------------------------------ */

test('debt payoff with no interest is simple division', () => {
  const p = L.projectPayoff(120000, 10000, 0, TODAY);
  assert.equal(p.months, 12);
  assert.equal(p.payoffDate, '2027-08-26');
  assert.equal(p.totalInterestPence, 0);
});

test('debt payoff with interest takes longer than without', () => {
  const withInterest = L.projectPayoff(500000, 25000, 18.9, TODAY);
  const without = L.projectPayoff(500000, 25000, 0, TODAY);
  assert.ok(withInterest.months > without.months);
  assert.equal(without.months, 20, '5,000 pounds at 250 a month is 20 months');
  assert.equal(withInterest.months, 25, 'checked against a month by month simulation');
  assert.ok(withInterest.totalInterestPence > 0);
  assert.equal(withInterest.reason, 'projected');
});

test('debt payoff reports honestly when the payment never clears the debt', () => {
  // 100 pounds a month against 5,000 pounds at 30 percent is interest only.
  const stuck = L.projectPayoff(500000, 10000, 30, TODAY);
  assert.equal(stuck.months, null);
  assert.equal(stuck.reason, 'payments do not cover the interest');

  const none = L.projectPayoff(500000, 0, 5, TODAY);
  assert.equal(none.months, null);
  assert.equal(none.reason, 'no payments recorded');

  const clear = L.projectPayoff(0, 10000, 5, TODAY);
  assert.equal(clear.months, 0);
  assert.equal(clear.reason, 'cleared');
});

test('average monthly repayment only counts payments, not new borrowing', () => {
  const state = makeState(
    [account('debt', 'Debt', 'liability', 'Debt')],
    [
      tx('debt', '2026-08-01', 'out', 300),
      tx('debt', '2026-07-01', 'out', 300),
      tx('debt', '2026-06-01', 'in', 1000),
      tx('debt', '2026-06-15', 'out', 300)
    ]
  );
  const average = L.averageMonthlyRepayment(state, 'debt', { today: TODAY, windowMonths: 6 });
  assert.equal(average, Math.round(90000 / 6));
});

/* ------------------------------------------------------------------ */
/* Withdrawal guard                                                    */
/* ------------------------------------------------------------------ */

test('a withdrawal larger than the balance is flagged rather than silently allowed', () => {
  const acc = account('savings', 'Savings account', 'balance', 'Cash');
  assert.equal(L.checkWithdrawal(acc, 10000, 5000).ok, true);
  assert.equal(L.checkWithdrawal(acc, 10000, 10000).ok, true, 'emptying an account is fine');
  const over = L.checkWithdrawal(acc, 10000, 15000);
  assert.equal(over.ok, false);
  assert.match(over.warning, /below zero/);
  assert.match(over.warning, /-£50\.00/);
  // A debt can always be increased, so it is never flagged.
  assert.equal(L.checkWithdrawal(account('d', 'Debt', 'liability', 'Debt'), 0, 100).ok, true);
});

test('selling units is checked against units held, not against pounds', () => {
  const btc = account('btc', 'Bitcoin', 'quantity', 'Crypto', { unit: 'BTC', unitPricePence: 6000000 });
  const half = L.UNIT_SCALE / 2;
  assert.equal(L.checkWithdrawal(btc, 0, 0, { heldUnitsE8: L.UNIT_SCALE, unitsE8: half }).ok, true);
  assert.equal(L.checkWithdrawal(btc, 0, 0, { heldUnitsE8: L.UNIT_SCALE, unitsE8: L.UNIT_SCALE }).ok, true,
    'selling everything is fine');
  // A backdated sale of 0.8 BTC at an old, lower price is worth less in pounds than
  // the 0.5 BTC held today, yet it still sells more than is held.
  const over = L.checkWithdrawal(btc, 3000000, 2000000, { heldUnitsE8: half, unitsE8: 80000000 });
  assert.equal(over.ok, false);
  assert.match(over.warning, /sells 0\.8 BTC/);
  assert.match(over.warning, /holds 0\.5 BTC today/);
});

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

test('currency formatting for zero, a large value and a negative value', () => {
  assert.equal(L.formatMoney(0), '£0.00');
  assert.equal(L.formatMoney(1), '£0.01');
  assert.equal(L.formatMoney(100), '£1.00');
  assert.equal(L.formatMoney(123456789), '£1,234,567.89');
  assert.equal(L.formatMoney(-123456), '-£1,234.56');
  assert.equal(L.formatMoney(-1), '-£0.01');
  assert.equal(L.formatMoney(NaN), '£0.00');
  assert.equal(L.formatMoney(undefined), '£0.00');
  assert.equal(L.formatMoney(50000, { showSign: true }), '+£500.00');
});

test('compact formatting only abbreviates above ten thousand pounds', () => {
  assert.equal(L.formatMoneyCompact(0), '£0.00');
  assert.equal(L.formatMoneyCompact(999999), '£9,999.99', 'just under ten thousand stays exact');
  assert.equal(L.formatMoneyCompact(1000000), '£10k');
  assert.equal(L.formatMoneyCompact(1234567), '£12.3k');
  assert.equal(L.formatMoneyCompact(123456789), '£1.23m');
  assert.equal(L.formatMoneyCompact(-1234567), '-£12.3k');
  assert.equal(L.formatMoneyCompact(100000000), '£1m');
});

test('units format without trailing zeros', () => {
  assert.equal(L.formatUnits(L.UNIT_SCALE), '1');
  assert.equal(L.formatUnits(L.UNIT_SCALE / 2), '0.5');
  assert.equal(L.formatUnits(12345678), '0.12345678');
  assert.equal(L.formatUnits(0), '0');
  assert.equal(L.formatUnits(1234 * L.UNIT_SCALE), '1,234');
});

test('money input rejects text and impossible amounts', () => {
  assert.equal(L.parseMoneyToPence('12.34').pence, 1234);
  assert.equal(L.parseMoneyToPence('£1,234.50').pence, 123450);
  assert.equal(L.parseMoneyToPence('  99 ').pence, 9900);
  assert.equal(L.parseMoneyToPence('abc').ok, false);
  assert.equal(L.parseMoneyToPence('12abc').ok, false);
  assert.equal(L.parseMoneyToPence('').ok, false);
  assert.equal(L.parseMoneyToPence('   ').ok, false);
  assert.equal(L.parseMoneyToPence('1.234').ok, false, 'more than two decimal places');
  assert.equal(L.parseMoneyToPence('-5').ok, false, 'negative rejected by default');
  assert.equal(L.parseMoneyToPence('-5', { allowNegative: true }).pence, -500);
  assert.equal(L.parseMoneyToPence('0').ok, false, 'zero rejected by default');
  assert.equal(L.parseMoneyToPence('0', { allowZero: true }).pence, 0);
  assert.equal(L.parseMoneyToPence('1e5').ok, false);
  assert.equal(L.parseMoneyToPence('NaN').ok, false);
  assert.equal(L.parseMoneyToPence(null).ok, false);
});

test('a decimal comma from a European keypad is read as a decimal', () => {
  // These used to lose the comma: 0,5 became 5 and 12,50 became 1,250.
  assert.equal(L.parseMoneyToPence('12,50').pence, 1250);
  assert.equal(L.parseMoneyToPence('0,5').pence, 50);
  assert.equal(L.parseMoneyToPence(',75').pence, 75);
  assert.equal(L.parseMoneyToPence('1234,56').pence, 123456);
  assert.equal(L.parseMoneyToPence('1.234,56').pence, 123456, 'point groups, comma decimal');
  assert.equal(L.parseMoneyToPence('1,234.56').pence, 123456, 'comma groups, point decimal');
  assert.equal(L.parseMoneyToPence('12 345,67').pence, 1234567);
  assert.equal(L.parseMoneyToPence('1.234.567').pence, 123456700);
  assert.equal(L.parseMoneyToPence('-5,25', { allowNegative: true }).pence, -525);
  assert.equal(L.parseUnitsToE8('0,5').unitsE8, L.UNIT_SCALE / 2);
  assert.equal(L.parseUnitsToE8('0,05').unitsE8, L.UNIT_SCALE / 20);
  assert.equal(L.parseUnitsToE8('0,500').unitsE8, L.UNIT_SCALE / 2, 'a zero whole part means a decimal');
  assert.equal(L.parseUnitsToE8('2,25').unitsE8, 225000000);
});

test('thousands commas still work, and muddled separators are refused', () => {
  assert.equal(L.parseMoneyToPence('1,500').pence, 150000, 'three digits after a comma in money are thousands');
  assert.equal(L.parseMoneyToPence('£1,234,567').pence, 123456700);
  assert.equal(L.parseUnitsToE8('1,234,567').unitsE8, 1234567 * L.UNIT_SCALE);
  for (const bad of ['1,2,3', '1,23,456', '1.2.3', '1,234.5.6', '12,3456,7']) {
    assert.equal(L.parseMoneyToPence(bad).ok, false, bad);
    assert.match(L.parseMoneyToPence(bad).error, /commas and points/, bad);
    assert.equal(L.parseUnitsToE8(bad).ok, false, bad);
  }
  // For a quantity, 1,500 could be fifteen hundred or one and a half, so ask.
  const unclear = L.parseUnitsToE8('1,500');
  assert.equal(unclear.ok, false);
  assert.match(unclear.error, /1500 or 1\.5/);
  assert.equal(L.parseUnitsToE8('1500').unitsE8, 1500 * L.UNIT_SCALE);
});

test('quantity input rejects text and takes eight decimal places', () => {
  assert.equal(L.parseUnitsToE8('1').unitsE8, L.UNIT_SCALE);
  assert.equal(L.parseUnitsToE8('0.12345678').unitsE8, 12345678);
  assert.equal(L.parseUnitsToE8('0.123456789').ok, false);
  assert.equal(L.parseUnitsToE8('abc').ok, false);
  assert.equal(L.parseUnitsToE8('-1').ok, false);
  assert.equal(L.parseUnitsToE8('0').ok, false);
});

/* ------------------------------------------------------------------ */
/* Category totals, allocation and contributions                       */
/* ------------------------------------------------------------------ */

test('category totals group accounts correctly', () => {
  const state = makeState(
    [
      account('sav', 'Savings', 'balance', 'Cash', { order: 0 }),
      account('cur', 'Current', 'balance', 'Cash', { order: 1 }),
      account('isa', 'ISA', 'balance', 'Investments', { order: 2 }),
      account('debt', 'Debt', 'liability', 'Debt', { order: 3 })
    ],
    [
      tx('sav', '2026-01-01', 'in', 1000),
      tx('cur', '2026-01-01', 'in', 500),
      tx('isa', '2026-01-01', 'in', 2000),
      tx('debt', '2026-01-01', 'in', 750)
    ]
  );
  const totals = L.categoryTotals(state, TODAY);
  assert.equal(totals.Cash, 150000);
  assert.equal(totals.Investments, 200000);
  assert.equal(totals.Debt, 75000);
  assert.equal(totals.Crypto, 0);

  const allocation = L.allocationByCategory(state, TODAY);
  const cash = allocation.find((r) => r.name === 'Cash');
  const investments = allocation.find((r) => r.name === 'Investments');
  assert.equal(Math.round(cash.fraction * 100), 43);
  assert.equal(Math.round(investments.fraction * 100), 57);
  assert.equal(allocation.some((r) => r.name === 'Debt'), false, 'debt is not an allocation');
  const sum = allocation.reduce((s, r) => s + r.fraction, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
});

test('allocation with no data returns zero fractions rather than NaN', () => {
  const state = makeState([account('sav', 'Savings', 'balance', 'Cash')], []);
  const allocation = L.allocationByCategory(state, TODAY);
  assert.ok(allocation.every((r) => r.fraction === 0));
  assert.ok(allocation.every((r) => Number.isFinite(r.fraction)));
});

test('position series sorts by value with debt last', () => {
  const state = makeState(
    [
      account('small', 'Small', 'balance', 'Cash', { order: 0 }),
      account('big', 'Big', 'balance', 'Investments', { order: 1 }),
      account('debt', 'Debt', 'liability', 'Debt', { order: 2 })
    ],
    [
      tx('small', '2026-01-01', 'in', 100),
      tx('big', '2026-01-01', 'in', 9000),
      tx('debt', '2026-01-01', 'in', 3000)
    ]
  );
  const rows = L.positionSeries(state, TODAY);
  assert.deepEqual(rows.map((r) => r.name), ['Big', 'Small', 'Debt']);
  assert.equal(rows[0].valuePence, 900000);
  assert.equal(rows[2].valuePence, -300000, 'debt sits below the axis');
  assert.equal(rows[2].categoryKey, 'debt', 'debt wears the debt colour');
  assert.equal(rows[0].categoryKey, 'investments');
});

test('contributions bucket into the right months', () => {
  const state = makeState(
    [account('sav', 'Savings', 'balance', 'Cash')],
    [
      tx('sav', '2026-08-01', 'in', 500),
      tx('sav', '2026-08-20', 'in', 250),
      tx('sav', '2026-08-25', 'out', 100),
      tx('sav', '2026-07-15', 'in', 400),
      tx('sav', '2024-01-01', 'in', 9999) // outside the 12 month window
    ]
  );
  const rows = L.contributionsByMonth(state, { today: TODAY, months: 12 });
  assert.equal(rows.length, 12);
  assert.equal(rows[rows.length - 1].month, '2026-08');
  assert.equal(rows[rows.length - 1].inPence, 75000);
  assert.equal(rows[rows.length - 1].outPence, 10000);
  assert.equal(rows[rows.length - 1].netPence, 65000);
  assert.equal(rows[rows.length - 2].month, '2026-07');
  assert.equal(rows[rows.length - 2].inPence, 40000);
  assert.equal(rows.reduce((s, r) => s + r.inPence, 0), 115000, 'the old entry is excluded');
});

/* ------------------------------------------------------------------ */
/* CSV                                                                 */
/* ------------------------------------------------------------------ */

test('CSV export escapes commas and quotes in notes', () => {
  const state = makeState(
    [account('sav', 'Savings, main', 'balance', 'Cash')],
    [tx('sav', '2026-01-01', 'in', 12.5, { note: 'Said "hello", then left' })]
  );
  const csv = L.transactionsToCsv(state);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'Date,Account,Category,Type,Direction,Amount (GBP),Units,Unit price (GBP),Note,Spending category');
  assert.equal(lines[1], '2026-01-01,"Savings, main",Cash,balance,In,12.50,,,"Said ""hello"", then left",');
});

test('CSV marks withdrawals with a minus sign', () => {
  const state = makeState(
    [account('sav', 'Savings', 'balance', 'Cash')],
    [tx('sav', '2026-01-02', 'out', 40)]
  );
  assert.match(L.transactionsToCsv(state), /2026-01-02,Savings,Cash,balance,Out,-40\.00/);
});

test('CSV keeps typed text from running as a spreadsheet formula', () => {
  const state = makeState(
    [account('sav', '=HYPERLINK("x")', 'balance', 'Cash')],
    [
      tx('sav', '2026-01-03', 'out', 40, { note: '-refund' }),
      tx('sav', '2026-01-04', 'in', 5, { note: '@home' }),
      tx('sav', '2026-01-05', 'in', 6, { note: 'plain note' })
    ]
  );
  const lines = L.transactionsToCsv(state).trim().split('\r\n');
  assert.equal(lines[1], `2026-01-03,"'=HYPERLINK(""x"")",Cash,balance,Out,-40.00,,,'-refund,`,
    'text cells gain an apostrophe while the signed amount stays a number');
  assert.match(lines[2], /,'@home,$/);
  assert.match(lines[3], /,plain note,$/);
});

test('CSV of an empty ledger is still a valid file with headers', () => {
  const csv = L.transactionsToCsv(makeState([], []));
  assert.equal(csv, `${L.CSV_HEADERS.join(',')}\r\n`);
});

/* ------------------------------------------------------------------ */
/* Import validation                                                   */
/* ------------------------------------------------------------------ */

test('import rejects an empty file', () => {
  assert.equal(L.validateImport(null).ok, false);
  assert.equal(L.validateImport(undefined).ok, false);
  assert.match(L.validateImport(null).errors[0], /empty/i);
});

test('import rejects something that is not a backup', () => {
  assert.equal(L.validateImport('a string').ok, false);
  assert.equal(L.validateImport([1, 2, 3]).ok, false);
  assert.equal(L.validateImport(42).ok, false);
  assert.equal(L.validateImport({}).ok, false);
  assert.match(L.validateImport({}).errors[0], /no accounts or transactions/i);
});

test('import rejects the right shape with the wrong types', () => {
  const wrong = L.validateImport({
    schemaVersion: 1,
    accounts: [{ id: 'a', name: 'A', type: 'balance' }],
    transactions: [
      { id: 't', accountId: 'a', date: '2026-01-01', direction: 'in', amountPence: 'lots' }
    ]
  });
  assert.equal(wrong.ok, false);
  assert.match(wrong.errors.join(' '), /amount that is not a number/);

  const badDate = L.validateImport({
    accounts: [{ id: 'a', name: 'A', type: 'balance' }],
    transactions: [{ accountId: 'a', date: '2026-02-30', direction: 'in', amountPence: 1 }]
  });
  assert.equal(badDate.ok, false);
  assert.match(badDate.errors.join(' '), /impossible date/);

  const badType = L.validateImport({
    accounts: [{ id: 'a', name: 'A', type: 'wormhole' }],
    transactions: []
  });
  assert.equal(badType.ok, false);
  assert.match(badType.errors.join(' '), /unknown type/);

  const orphan = L.validateImport({
    accounts: [{ id: 'a', name: 'A', type: 'balance' }],
    transactions: [{ accountId: 'ghost', date: '2026-01-01', direction: 'in', amountPence: 1 }]
  });
  assert.equal(orphan.ok, false);
  assert.match(orphan.errors.join(' '), /not in the file/);

  const listsNotLists = L.validateImport({ accounts: 'nope', transactions: 'nope' });
  assert.equal(listsNotLists.ok, false);

  const fromTheFuture = L.validateImport({
    schemaVersion: 999, accounts: [], transactions: []
  });
  assert.equal(fromTheFuture.ok, false);
  assert.match(fromTheFuture.errors.join(' '), /newer version/);
});

test('import accepts a real export', () => {
  const state = makeState(
    [account('sav', 'Savings', 'balance', 'Cash')],
    [tx('sav', '2026-01-01', 'in', 100)]
  );
  const roundTripped = JSON.parse(JSON.stringify(state));
  const result = L.validateImport(roundTripped);
  assert.equal(result.ok, true, result.errors.join(' '));
  assert.deepEqual(result.errors, []);
});

test('export then import reproduces exactly the same state', () => {
  const state = makeState(
    [
      account('btc', 'Bitcoin', 'quantity', 'Crypto', { unit: 'BTC', unitPricePence: 5000000 }),
      account('debt', 'Debt', 'liability', 'Debt', {
        interestRatePct: 6.5,
        goal: { targetPence: 0, targetDate: '2028-01-01', startDate: '2026-01-01', startPence: 300000 }
      })
    ],
    [
      tx('btc', '2026-01-01', 'in', 1000, { unitsE8: L.UNIT_SCALE / 50, unitPricePence: 5000000 }),
      tx('debt', '2026-02-01', 'out', 250)
    ]
  );
  const json = JSON.stringify(state);
  const back = L.normaliseState(JSON.parse(json), TODAY);
  assert.deepEqual(back, state);
  assert.equal(L.netWorthAt(back, TODAY).netWorthPence, L.netWorthAt(state, TODAY).netWorthPence);
});

/* ------------------------------------------------------------------ */
/* Migration                                                           */
/* ------------------------------------------------------------------ */

test('a version 0 saved object migrates to the current schema without losing data', () => {
  const old = {
    // No schemaVersion at all, money as floating point pounds.
    accounts: [
      { id: 'sav', name: 'Savings', type: 'balance', category: 'Cash', goalTarget: 10000, goalDate: '2027-01-01' },
      { id: 'btc', name: 'Bitcoin', units: 0.5, unit: 'BTC', unitPrice: 42000.5, category: 'Crypto' },
      { id: 'debt', name: 'Debt', isDebt: true, interestRate: 7.5 }
    ],
    transactions: [
      { id: 't1', accountId: 'sav', date: '2026-01-01', amount: 1234.56 },
      { id: 't2', accountId: 'sav', date: '2026-02-01', amount: -34.56 },
      { id: 't3', accountId: 'btc', date: '2026-01-15', amount: 21000.25, units: 0.5, unitPrice: 42000.5 }
    ]
  };
  const { state, migratedFrom } = L.migrate(old, TODAY);

  assert.equal(migratedFrom, 0);
  assert.equal(state.schemaVersion, L.SCHEMA_VERSION);
  assert.equal(state.accounts.length, 3);
  assert.equal(state.transactions.length, 3);

  // Money is now integer pence.
  const sav = state.transactions.find((t) => t.id === 't1');
  assert.equal(sav.amountPence, 123456);
  assert.equal(sav.direction, 'in');
  const out = state.transactions.find((t) => t.id === 't2');
  assert.equal(out.amountPence, 3456);
  assert.equal(out.direction, 'out', 'a negative amount becomes a withdrawal');

  // Types were inferred.
  assert.equal(state.accounts.find((a) => a.id === 'btc').type, 'quantity');
  assert.equal(state.accounts.find((a) => a.id === 'btc').unitPricePence, 4200050);
  assert.equal(state.accounts.find((a) => a.id === 'debt').type, 'liability');
  assert.equal(state.accounts.find((a) => a.id === 'debt').interestRatePct, 7.5);

  // The goal came across as pence.
  assert.equal(state.accounts.find((a) => a.id === 'sav').goal.targetPence, 1000000);
  assert.equal(state.accounts.find((a) => a.id === 'sav').goal.targetDate, '2027-01-01');

  // And the numbers still add up.
  assert.equal(L.balancesAt(state, TODAY).get('sav').valuePence, 120000);
  assert.equal(state.visuals.length, L.DEFAULT_VISUALS.length);
});

test('migration is not applied twice to an already current object', () => {
  const state = makeState([account('sav', 'Savings', 'balance', 'Cash')], [tx('sav', '2026-01-01', 'in', 100)]);
  const { state: again, migratedFrom } = L.migrate(JSON.parse(JSON.stringify(state)), TODAY);
  assert.equal(migratedFrom, null);
  assert.equal(again.transactions[0].amountPence, 10000);
});

test('migration copes with rubbish input rather than wiping data', () => {
  assert.deepEqual(L.migrate(null, TODAY).state.accounts, []);
  assert.deepEqual(L.migrate('nonsense', TODAY).state.accounts, []);
  const partial = L.migrate({ accounts: [{ name: 'No id' }] }, TODAY).state;
  assert.equal(partial.accounts.length, 1);
  assert.ok(partial.accounts[0].id, 'a missing id is filled in rather than dropped');
});

test('normalising keeps saved visual order and adds anything new', () => {
  const state = L.normaliseState({
    accounts: [], transactions: [],
    visuals: [{ id: 'goals', enabled: true, order: 0 }, { id: 'allocation', enabled: false, order: 1 }]
  }, TODAY);
  assert.equal(state.visuals[0].id, 'goals');
  assert.equal(state.visuals[1].id, 'allocation');
  assert.equal(state.visuals[1].enabled, false);
  assert.equal(state.visuals.length, L.DEFAULT_VISUALS.length, 'new visuals are appended');
  assert.ok(state.visuals.every((v, i) => v.order === i));
});

test('a saved layout from before the redesign loses its net worth entry cleanly', () => {
  // Net worth moved out of the gallery to the top of Home, where it always shows.
  const state = L.normaliseState({
    accounts: [], transactions: [],
    visuals: [{ id: 'netWorth', enabled: true, order: 0 }, { id: 'goals', enabled: true, order: 1 }]
  }, TODAY);
  assert.equal(state.visuals.some((v) => v.id === 'netWorth'), false);
  assert.equal(state.visuals[0].id, 'goals', 'the rest keep their order');
  assert.ok(state.visuals.every((v, i) => v.order === i));
});

/* ------------------------------------------------------------------ */
/* Ranges and chart helpers                                            */
/* ------------------------------------------------------------------ */

test('range presets clamp to the first transaction', () => {
  const state = makeState(
    [account('sav', 'Savings', 'balance', 'Cash')],
    [tx('sav', '2026-06-01', 'in', 100)]
  );
  assert.equal(L.rangeStartDate('1m', state, TODAY), '2026-07-26');
  assert.equal(L.rangeStartDate('1y', state, TODAY), '2026-06-01', 'clamped to the first entry');
  assert.equal(L.rangeStartDate('all', state, TODAY), '2026-06-01');
  const empty = makeState([], []);
  assert.equal(L.rangeStartDate('all', empty, TODAY), TODAY);
});

test('nice scale produces round numbers that contain the data', () => {
  const scale = L.niceScale(0, 9700, 4);
  assert.ok(scale.max >= 9700);
  assert.ok(scale.min <= 0);
  assert.ok(scale.ticks.length >= 2);
  const flat = L.niceScale(500, 500);
  assert.ok(flat.max > flat.min, 'a flat series still gets a usable axis');
  const nonsense = L.niceScale(NaN, NaN);
  assert.ok(Number.isFinite(nonsense.min) && Number.isFinite(nonsense.max));
});

test('series sampling keeps the first and last point', () => {
  const series = Array.from({ length: 400 }, (_, i) => ({ date: `d${i}`, netWorthPence: i }));
  const sampled = L.sampleSeries(series, 60);
  assert.equal(sampled.length, 60);
  assert.equal(sampled[0].netWorthPence, 0);
  assert.equal(sampled[sampled.length - 1].netWorthPence, 399);
  assert.equal(L.sampleSeries(series.slice(0, 10), 60).length, 10);
});

test('series change reports the move over the window', () => {
  const change = L.seriesChange([{ netWorthPence: 10000 }, { netWorthPence: 12000 }]);
  assert.equal(change.absolutePence, 2000);
  assert.equal(Math.round(change.fraction * 100), 20);
  const fromZero = L.seriesChange([{ netWorthPence: 0 }, { netWorthPence: 5000 }]);
  assert.equal(fromZero.hasBase, false, 'no percentage is possible from a zero base');
  const fromDebt = L.seriesChange([{ netWorthPence: -465100 }, { netWorthPence: 103200 }]);
  assert.equal(fromDebt.hasBase, false, 'nor from a negative one');
  assert.equal(fromDebt.absolutePence, 568300);
  assert.equal(L.netWorthTitle([{ netWorthPence: -465100 }, { netWorthPence: 103200 }], '1y'),
    'Net worth up £5,683.00 over the last year', 'from a negative start the title gives the amount');
  assert.equal(L.seriesChange([]).absolutePence, 0);
});

/* ------------------------------------------------------------------ */
/* Chart titles state the finding                                      */
/* ------------------------------------------------------------------ */

test('chart titles say what happened rather than naming the chart', () => {
  const rising = [{ netWorthPence: 100000 }, { netWorthPence: 112000 }];
  assert.equal(L.netWorthTitle(rising, '1y'), 'Net worth up 12.0 percent over the last year');
  assert.equal(L.netWorthTitle(rising, '1m'), 'Net worth up 12.0 percent over the last month');
  assert.equal(L.netWorthTitle(rising, 'all'), 'Net worth up 12.0 percent since you started');
  const falling = [{ netWorthPence: 100000 }, { netWorthPence: 90000 }];
  assert.match(L.netWorthTitle(falling, '6m'), /^Net worth down 10\.0 percent/);
  assert.match(L.netWorthTitle([], 'all'), /needs a few entries/);
  assert.match(L.netWorthTitle([{ netWorthPence: 5 }, { netWorthPence: 5 }], '1m'), /unchanged/);
});

test('empty visuals still get a sensible title rather than a blank one', () => {
  assert.equal(L.positionTitle([]), 'No account holds a balance yet');
  assert.equal(L.allocationTitle([]), 'Nothing to allocate yet');
  assert.equal(L.goalsTitle([]), 'No goals set yet');
  assert.match(L.contributionsTitle([]), /No money in or out/);
  assert.match(L.holdingsTitle([]), /No quantity based holdings/);
  assert.equal(L.categoryTotalsTitle([]), 'No category holds a balance yet');
});

/* ------------------------------------------------------------------ */
/* Palette. These prove the accessibility claims rather than assuming. */
/* ------------------------------------------------------------------ */

test('every text colour reaches WCAG AA on every background in both themes', () => {
  for (const theme of ['light', 'dark']) {
    const t = L.THEME_COLOURS[theme];
    for (const textKey of ['ink', 'muted', 'accentText', 'positiveText', 'negativeText', 'warningText']) {
      for (const bgKey of ['surface', 'canvas', 'raised', 'field']) {
        const ratio = L.contrastRatio(t[textKey], t[bgKey]);
        assert.ok(
          ratio >= 4.5,
          `${theme}: ${textKey} on ${bgKey} is ${ratio.toFixed(2)} to 1, below the 4.5 minimum`
        );
      }
    }
  }
});

test('the outline of a text box stands out from its inside and from the card', () => {
  // WCAG asks 3 to 1 for the edge that shows where a control is.
  for (const theme of ['light', 'dark']) {
    const t = L.THEME_COLOURS[theme];
    for (const bg of ['field', 'surface']) {
      const ratio = L.contrastRatio(t.fieldBorder, t[bg]);
      assert.ok(ratio >= 3, `${theme}: text box outline on ${bg} is ${ratio.toFixed(2)} to 1`);
    }
  }
});

test('a button label on the accent fill is readable in both themes', () => {
  for (const theme of ['light', 'dark']) {
    const t = L.THEME_COLOURS[theme];
    const ratio = L.contrastRatio(t.accentInk, t.accent);
    assert.ok(ratio >= 4.5, `${theme}: button label is ${ratio.toFixed(2)} to 1`);
  }
});

test('chart marks clear 3 to 1 against the surface they are drawn on', () => {
  for (const theme of ['light', 'dark']) {
    const t = L.THEME_COLOURS[theme];
    for (const mark of ['accent', 'positive', 'negative']) {
      for (const bg of ['surface', 'canvas']) {
        const ratio = L.contrastRatio(t[mark], t[bg]);
        assert.ok(ratio >= 3, `${theme}: ${mark} on ${bg} is ${ratio.toFixed(2)} to 1`);
      }
    }
    // The goal ring's progress must stand out from its own track.
    assert.ok(L.contrastRatio(t.accent, t.raised) >= 3, `${theme}: ring progress against its track`);
  }
});

test('the glyph inside every category badge is readable', () => {
  for (const theme of ['light', 'dark']) {
    for (const [category, fill] of Object.entries(L.CATEGORY_COLOURS[theme])) {
      const ink = L.readableTextOn(fill);
      const ratio = L.contrastRatio(ink, fill);
      assert.ok(ratio >= 3, `${theme}: glyph on ${category} is ${ratio.toFixed(2)} to 1`);
    }
  }
});

test('in dark mode every category colour clears 3 to 1 on the surface', () => {
  // In light mode three of them do not, which the validator reports as
  // needing relief. The allocation chart provides it with a legend that
  // carries every value and a table view, so that is checked in the browser.
  const t = L.THEME_COLOURS.dark;
  for (const [category, fill] of Object.entries(L.CATEGORY_COLOURS.dark)) {
    const ratio = L.contrastRatio(fill, t.surface);
    assert.ok(ratio >= 3, `dark: ${category} is ${ratio.toFixed(2)} to 1 on the surface`);
  }
});

test('every category has a colour, debt is the negative colour, and none is the accent', () => {
  for (const theme of ['light', 'dark']) {
    const colours = L.CATEGORY_COLOURS[theme];
    for (const category of L.CATEGORIES) {
      assert.ok(colours[category], `${theme}: ${category} has no colour`);
    }
    assert.equal(colours.Debt, L.THEME_COLOURS[theme].negative, 'debt wears the negative colour');
    const assets = L.CATEGORIES.filter((c) => c !== 'Debt').map((c) => colours[c].toUpperCase());
    assert.equal(new Set(assets).size, assets.length, `${theme}: two categories share a colour`);
    const reserved = ['accent', 'positive', 'negative'].map((k) => L.THEME_COLOURS[theme][k].toUpperCase());
    for (const hex of assets) {
      assert.ok(!reserved.includes(hex), `${theme}: a category reuses a reserved colour ${hex}`);
    }
  }
});

test('the allocation bar keeps the colour checked order', () => {
  // These five, in this order, were run through a colour vision validator
  // in both themes. Changing either the order or a value means running it
  // again, so the test pins both.
  assert.deepEqual(L.ALLOCATION_ORDER,
    ['Crypto', 'Property savings', 'Investments', 'Precious metals', 'Cash']);
  assert.deepEqual(L.ALLOCATION_ORDER.map((c) => L.CATEGORY_COLOURS.dark[c]),
    ['#D95926', '#199E70', '#3987E5', '#C98500', '#D55181']);
  assert.deepEqual(L.ALLOCATION_ORDER.map((c) => L.CATEGORY_COLOURS.light[c]),
    ['#EB6834', '#1BAF7A', '#2A78D6', '#EDA100', '#E87BA4']);
  assert.equal(new Set(L.ALLOCATION_ORDER).size, L.CATEGORIES.length - 1, 'every asset category, once');
});

test('every category has a key for its CSS colour', () => {
  for (const category of L.CATEGORIES) {
    assert.match(L.categoryKey(category), /^[a-z]+$/);
  }
  assert.equal(L.categoryKey('Debt'), 'debt');
  assert.equal(L.categoryKey('Something unknown'), 'cash', 'an unknown category falls back safely');
});

/* ------------------------------------------------------------------ */
/* Demo data                                                           */
/* ------------------------------------------------------------------ */

test('the demo data is internally consistent', async () => {
  const seed = await import('../src/seed.js');
  const state = seed.demoState(TODAY);

  assert.equal(state.accounts.length, 10);
  assert.ok(state.transactions.length > 100, 'twelve months of activity');
  assert.equal(L.validateImport(JSON.parse(JSON.stringify(state))).ok, true);

  // No account may end up holding a negative amount of anything. This is
  // the bug the generator originally had, where it sold Solana it had
  // never bought.
  for (const row of L.positionSeries(state, TODAY)) {
    if (row.type === 'liability') {
      assert.ok(row.valuePence <= 0, `${row.name} debt should sit below the axis`);
    } else {
      assert.ok(row.valuePence >= 0, `${row.name} should not be worth less than nothing`);
      assert.ok(row.unitsE8 >= 0, `${row.name} should not hold negative units`);
    }
  }

  // Every transaction falls inside the last thirteen months.
  const earliest = L.earliestTransactionDate(state);
  assert.ok(earliest >= L.addMonths(TODAY, -13));
  assert.ok(state.transactions.every((t) => t.date <= TODAY), 'nothing is dated in the future');

  // The series runs continuously to today with no gaps.
  const series = L.buildDailySeries(state, { today: TODAY });
  assert.equal(series[series.length - 1].date, TODAY);
  for (let i = 1; i < series.length; i += 1) {
    assert.equal(L.daysBetween(series[i - 1].date, series[i].date), 1, 'no gaps in the daily series');
  }
  assert.equal(series[series.length - 1].netWorthPence, L.netWorthAt(state, TODAY).netWorthPence);
});

test('the demo data is the same every time it is generated', async () => {
  const seed = await import('../src/seed.js');
  assert.deepEqual(seed.demoState(TODAY), seed.demoState(TODAY));
});

test('a brand new install has the ten default accounts and no transactions', async () => {
  const seed = await import('../src/seed.js');
  const state = seed.emptyStateWithDefaults(TODAY);
  assert.equal(state.accounts.length, 10);
  assert.equal(state.transactions.length, 0);
  assert.equal(L.netWorthAt(state, TODAY).netWorthPence, 0);

  // Every default account sits in a category that has a colour.
  for (const account of state.accounts) {
    assert.ok(L.CATEGORIES.includes(account.category), `${account.name} has no known category`);
  }
  assert.equal(state.accounts.find((a) => a.type === 'liability').category, 'Debt');

  // Charts must have something sensible to draw with no data at all.
  assert.equal(L.buildDailySeries(state, { today: TODAY }).length, 1);
  assert.ok(L.allocationByCategory(state, TODAY).every((r) => r.fraction === 0));
  assert.equal(L.contributionsByMonth(state, { today: TODAY }).length, 12);
});

/* ------------------------------------------------------------------ */
/* Price refresh                                                       */
/*                                                                     */
/* fetch is stubbed here. The live endpoints are deliberately not       */
/* called by the test suite, so the tests stay offline and repeatable.  */
/* ------------------------------------------------------------------ */

const quantityAccounts = [
  { id: 'acc_bitcoin', name: 'Bitcoin', type: 'quantity', unitPricePence: 100, archived: false },
  { id: 'acc_gold', name: 'Gold', type: 'quantity', unitPricePence: 200, archived: false },
  { id: 'acc_savings', name: 'Savings', type: 'balance', archived: false },
  { id: 'acc_mystery', name: 'Palladium', type: 'quantity', unitPricePence: 300, archived: false }
];

async function withStubbedFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    if (original === undefined) delete globalThis.fetch;
    else globalThis.fetch = original;
  }
}

function jsonResponse(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body))
  });
}

test('a good price response is parsed into pence', async () => {
  const prices = await import('../src/prices.js');
  const result = await withStubbedFetch((url) => {
    if (String(url).includes('coingecko')) return jsonResponse({ bitcoin: { gbp: 68000.55 } });
    if (String(url).includes('frankfurter')) return jsonResponse({ rates: { GBP: 0.8 } });
    if (String(url).includes('XAU')) return jsonResponse({ price: 2500 });
    return jsonResponse({}, 404);
  }, () => prices.fetchPrices(quantityAccounts));

  assert.equal(result.prices.get('acc_bitcoin'), 6800055, 'pounds converted to whole pence');
  assert.equal(result.prices.get('acc_gold'), 200000, '2500 dollars at 0.8 is 2000 pounds');
  assert.equal(result.prices.has('acc_savings'), false, 'balance accounts have no unit price');
  assert.equal(result.skipped.length, 1, 'an unknown symbol is skipped, not failed');
  assert.equal(result.skipped[0].name, 'Palladium');
  assert.equal(result.failures.length, 0);
});

test('a malformed price response is treated as a failure, not as a price', async () => {
  const prices = await import('../src/prices.js');
  const result = await withStubbedFetch(() => jsonResponse('<html>not json</html>'),
    () => prices.fetchPrices(quantityAccounts));
  assert.equal(result.prices.size, 0, 'no price is taken from rubbish');
  assert.ok(result.failures.length >= 1);
  assert.match(result.failures[0].reason, /not JSON/i);
});

test('a rate limited or dead endpoint fails safely', async () => {
  const prices = await import('../src/prices.js');
  const result = await withStubbedFetch(() => jsonResponse({ error: 'slow down' }, 429),
    () => prices.fetchPrices(quantityAccounts));
  assert.equal(result.prices.size, 0);
  assert.match(result.failures[0].reason, /429/);
  assert.match(prices.describeResult(result), /kept the last manual price/);
});

test('a thrown fetch, which is what offline looks like, fails safely', async () => {
  const prices = await import('../src/prices.js');
  const result = await withStubbedFetch(() => Promise.reject(new TypeError('Failed to fetch')),
    () => prices.fetchPrices(quantityAccounts));
  assert.equal(result.prices.size, 0);
  assert.match(result.failures[0].reason, /Could not reach/);
});

test('a price of zero or a negative price is refused', async () => {
  const prices = await import('../src/prices.js');
  const result = await withStubbedFetch((url) => {
    if (String(url).includes('coingecko')) return jsonResponse({ bitcoin: { gbp: 0 } });
    if (String(url).includes('frankfurter')) return jsonResponse({ rates: { GBP: 0.8 } });
    return jsonResponse({ price: -5 });
  }, () => prices.fetchPrices(quantityAccounts));
  assert.equal(result.prices.size, 0, 'a nonsense price never replaces a manual one');
  assert.equal(result.failures.length, 2);
});

test('the refresh gives up after five seconds rather than hanging', async () => {
  const prices = await import('../src/prices.js');
  assert.equal(prices.REQUEST_TIMEOUT_MS, 5000);

  // A fetch that never settles unless it is aborted.
  const result = await withStubbedFetch((url, options) => new Promise((resolve, reject) => {
    const signal = options && options.signal;
    if (!signal) return;
    if (signal.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    });
  }), () => prices.fetchPrices([quantityAccounts[0]]));

  assert.equal(result.prices.size, 0);
  assert.match(result.failures[0].reason, /No reply within 5 seconds/);
});

test('which symbol to look up is worked out from the account', async () => {
  const prices = await import('../src/prices.js');
  assert.deepEqual(prices.symbolFor({ id: 'acc_gold', type: 'quantity' }), { kind: 'metal', id: 'XAU' });
  assert.deepEqual(prices.symbolFor({ id: 'custom', name: 'Bitcoin', type: 'quantity' }),
    { kind: 'crypto', id: 'bitcoin' });
  assert.deepEqual(prices.symbolFor({ id: 'x', type: 'quantity', priceKind: 'crypto', priceSymbol: 'cardano' }),
    { kind: 'crypto', id: 'cardano' });
  assert.equal(prices.symbolFor({ id: 'x', name: 'Premium Bonds', type: 'balance' }), null);
  assert.equal(prices.symbolFor(null), null);
});

/* ------------------------------------------------------------------ */
/* The long term plan                                                  */
/* ------------------------------------------------------------------ */

/** A plan from April 2026, one year long unless told otherwise. */
function plan(lines, extra = {}) {
  return L.normalisePlan({ name: 'Test', startMonth: '2026-04', years: 1, lines, ...extra });
}

const at = (run, month, key) => P.pointAt(run, month).values[key];

test('months and tax years count the way the plan needs', () => {
  assert.equal(P.monthFromIndex(P.monthIndex('2026-04')), '2026-04');
  assert.equal(P.monthIndex('2027-01') - P.monthIndex('2026-12'), 1);
  assert.equal(P.monthFromIndex(P.monthIndex('2031-10') + 3), '2032-01');
  assert.equal(P.taxYearOf(P.monthIndex('2027-03')), 2026);
  assert.equal(P.taxYearOf(P.monthIndex('2027-04')), 2027);
  assert.equal(L.isValidMonth('2026-13'), false);
  assert.equal(L.isValidMonth('2026-1'), false);
  assert.equal(L.isValidMonth('2026-12'), true);
});

test('a mortgage payment matches the standard repayment formula', () => {
  // £153,000 at 5% over 30 years is £821.34 a month.
  assert.equal(P.mortgagePayment(15300000, 5, 30), 82134);
  assert.equal(P.mortgagePayment(1200000, 0, 1), 100000);
  assert.equal(P.mortgagePayment(0, 5, 30), 0);
});

test('a loan in the plan clears on the same payment count as the payoff projection', () => {
  for (const payment of [18800, 24700]) {
    const p = plan([{ id: 'loan', name: 'Loan', kind: 'debt', startPence: 903100, aprPct: 14, paymentPence: payment }], { years: 10 });
    const run = P.simulatePlan(p);
    const payments = run.clearedAt.loan - P.monthIndex('2026-04') + 1;
    assert.equal(payments, L.projectPayoff(903100, payment, 14, '2026-04-01').months);
  }
  // At the real £188 the last payment falls in February 2032, not March 2030.
  const real = P.simulatePlan(plan([{ id: 'loan', name: 'Loan', kind: 'debt', startPence: 903100, aprPct: 14, paymentPence: 18800 }], { years: 10 }));
  assert.equal(P.monthFromIndex(real.clearedAt.loan), '2032-02');
});

test('a Lifetime ISA adds the 25 percent bonus on what goes in', () => {
  const run = P.simulatePlan(plan([
    { id: 'lisa', name: 'LISA', kind: 'asset', lisa: true, growthPct: 5, phases: [{ id: 'a', amountPence: 20000 }] }
  ]));
  assert.equal(run.lisaBonusPence, 60000);
  const end = at(run, '2027-04', 'lisa');
  // £2,400 in, £600 bonus, and a little growth on a balance that builds over the year.
  assert.ok(end > 300000 && end < 310000, `got ${end}`);
});

test('a Lifetime ISA takes £4,000 a tax year, sends the rest on, and opens again in April', () => {
  const p = plan([
    { id: 'lisa', name: 'LISA', kind: 'asset', lisa: true, redirectTo: 'cash', phases: [{ id: 'a', amountPence: 50000 }] },
    { id: 'cash', name: 'Cash', kind: 'asset', phases: [] }
  ], { years: 2 });
  const run = P.simulatePlan(p);
  assert.equal(run.lisaUsed['lisa:2026'], 400000);
  assert.equal(at(run, '2027-04', 'lisa'), 500000);
  assert.equal(at(run, '2027-04', 'cash'), 200000);
  // April 2027 is a new tax year, so the first £500 goes back into the ISA.
  assert.equal(at(run, '2027-05', 'lisa'), 562500);
  assert.equal(at(run, '2027-05', 'cash'), 200000);
});

test('a full pot sends the overflow on and notes the month it filled', () => {
  const run = P.simulatePlan(plan([
    { id: 'savings', name: 'Savings', kind: 'asset', startPence: 30000, redirectTo: 'pot', phases: [{ id: 'a', amountPence: 10000, capPence: 45000 }] },
    { id: 'pot', name: 'Pot', kind: 'asset', phases: [] }
  ]));
  assert.equal(at(run, '2026-07', 'savings'), 45000);
  assert.equal(at(run, '2026-07', 'pot'), 15000);
  assert.deepEqual(run.capHits, [{ lineId: 'savings', capPence: 45000, index: P.monthIndex('2026-05') }]);
});

test('a cleared debt passes its payment on, and phases can start when it clears', () => {
  const run = P.simulatePlan(plan([
    { id: 'loan', name: 'Loan', kind: 'debt', startPence: 25000, paymentPence: 10000, redirectTo: 'pot' },
    { id: 'pot', name: 'Pot', kind: 'asset', phases: [] },
    { id: 'isa', name: 'ISA', kind: 'asset', phases: [{ id: 'a', amountPence: 1000, start: { type: 'cleared', line: 'loan' } }] }
  ]));
  assert.equal(P.monthFromIndex(run.clearedAt.loan), '2026-06');
  // June pays the last £50 and passes the other £50 on, then £100 a month after.
  assert.equal(at(run, '2026-07', 'pot'), 5000);
  assert.equal(at(run, '2026-08', 'pot'), 15000);
  assert.equal(at(run, '2026-07', 'isa'), 0);
  assert.equal(at(run, '2026-08', 'isa'), 1000);
});

function purchasePlan(lisa, pot, savings) {
  return plan([
    { id: 'lisa', name: 'LISA', kind: 'asset', lisa: true, startPence: lisa, phases: [{ id: 'a', amountPence: 10000, end: { type: 'purchase' } }] },
    { id: 'pot', name: 'Pot', kind: 'asset', startPence: pot, phases: [] },
    { id: 'savings', name: 'Savings', kind: 'asset', startPence: savings, phases: [] }
  ], {
    years: 2,
    purchase: {
      month: '2026-04', pricePence: 15000000, minDepositPct: 10, costsPence: 500000,
      mortgageRatePct: 5, mortgageYears: 25, overpaymentPence: 0, houseGrowthPct: 0,
      lisaLine: 'lisa', depositLines: ['pot'], leftoverTo: 'savings'
    }
  });
}

test('at purchase the Lifetime ISA goes to the price and the pot pays the costs', () => {
  const run = P.simulatePlan(purchasePlan(1990000, 1000000, 300000));
  const bought = run.purchase;
  // £19,900 plus this month's £100 and its £25 bonus: £20,025, all toward the price.
  assert.equal(bought.lisaPence, 2002500);
  assert.equal(bought.topUpPence, 0);
  assert.equal(bought.mortgagePence, 15000000 - 2002500);
  assert.equal(bought.monthlyPaymentPence, P.mortgagePayment(15000000 - 2002500, 5, 25));
  assert.equal(bought.costsShortPence, 0);
  assert.equal(bought.leftoverPence, 500000);
  assert.equal(at(run, '2026-05', 'savings'), 800000);
  assert.equal(at(run, '2026-05', 'pot'), 0);
  // The ISA closes, so its phase stops and nothing more goes in.
  assert.equal(at(run, '2027-04', 'lisa'), 0);
});

test('buying costs the pot cannot cover come out of savings, and net worth falls by exactly the costs', () => {
  const run = P.simulatePlan(purchasePlan(1990000, 100000, 300000));
  const bought = run.purchase;
  assert.equal(bought.fromSavingsPence, 300000);
  assert.equal(bought.costsShortPence, 100000);
  assert.equal(at(run, '2026-05', 'savings'), -100000);
  const before = run.points[0].netWorthPence + 10000 + 2500;   // plus the month's ISA payment and bonus
  assert.equal(run.points[1].netWorthPence, before - 500000);
});

test('a small Lifetime ISA is topped up to the minimum deposit from the pot first', () => {
  const run = P.simulatePlan(purchasePlan(487500, 1200000, 300000));
  const bought = run.purchase;
  assert.equal(bought.lisaPence, 500000);
  assert.equal(bought.topUpPence, 1000000);
  assert.equal(bought.depositPence, 1500000);
  assert.equal(bought.depositShortPence, 0);
  assert.equal(bought.fromSavingsPence, 300000);
  assert.equal(bought.costsShortPence, 0);
});

test('the house plan reproduces the agreed figures, with the loan on its real schedule', async () => {
  const seed = await import('../src/seed.js');
  const p = P.housePlan(seed.defaultAccounts());
  const run = P.simulatePlan(p);
  assert.equal(run.points[0].netWorthPence, -465100);
  const year1 = P.yearlyCheckpoints(p, run)[0];
  assert.equal(year1.month, '2027-04');
  assert.equal(year1.values.savings, 240000);
  // £2,100 at 5% a year, compounded monthly and rounded to the penny each month.
  assert.ok(Math.abs(year1.values.ssisa - 220500) <= 1, `got ${year1.values.ssisa}`);
  const when = Object.fromEntries(P.planMilestones(p, run).map((m) => [m.key, m.index === null ? null : P.monthFromIndex(m.index)]));
  assert.equal(when['cleared:loan'], '2032-02');
  assert.equal(when.purchase, '2031-10');
  assert.equal(when['full:savings:450000'], '2030-02');
  assert.equal(when.deposit, null);
  // The Lifetime ISA can only go toward the price, so the cash pots fall short of the costs.
  assert.ok(run.purchase.costsShortPence > 0);
  assert.equal(run.purchase.lisaPence + run.purchase.mortgagePence, 17000000);
  assert.equal(run.unallocatedPence, 0);
  // It links to the default accounts.
  assert.deepEqual(p.lines.find((l) => l.id === 'lisa').accountIds, ['acc_lisa']);
  assert.deepEqual(p.lines.find((l) => l.id === 'crypto').accountIds, ['acc_bitcoin', 'acc_ethereum', 'acc_solana']);
});

function crypto680(date = '2026-03-01') {
  return makeState([account('acc_btc', 'Bitcoin', 'balance', 'Crypto')], [tx('acc_btc', date, 'in', 680)]);
}

test('a forecast from balances exactly on plan reproduces the plan, before and after each event', () => {
  const state = crypto680();
  const p = P.housePlan(state.accounts);
  for (const today of ['2026-04-10', '2026-10-24', '2029-06-10', '2031-10-15', '2031-12-05', '2032-05-01', '2036-02-20']) {
    const status = P.planStatus(p, state, today);
    assert.equal(status.today.status, 'on plan', today);
    assert.ok(status.forecast, today);
    for (const point of status.forecast.points) {
      const planned = P.pointAt(status.baseline, point.month);
      assert.deepEqual(point.values, planned.values, `${today}, ${point.month}`);
    }
    const marks = Object.fromEntries(status.milestones.map((m) => [m.key, m]));
    assert.equal(marks.purchase.forecastIndex, marks.purchase.planIndex, today);
    assert.equal(marks['cleared:loan'].forecastIndex, marks['cleared:loan'].planIndex, today);
  }
});

function cashPlan() {
  return plan([{ id: 'cash', name: 'Cash', kind: 'asset', accountIds: ['acc_cash'], startPence: 100000, phases: [{ id: 'a', amountPence: 10000 }] }], { years: 10 });
}

test('ahead, behind or on plan compares linked accounts with the plan on the day', () => {
  const p = cashPlan();
  const make = (pounds) => makeState([account('acc_cash', 'Cash', 'balance', 'Cash')], [tx('acc_cash', '2026-04-01', 'in', pounds)]);
  // On 15 October the plan has £1,600 plus 14 days of the month's £100: £1,647.
  const ahead = P.planStatus(p, make(2000), '2026-10-15');
  assert.equal(ahead.today.planPence, 164667);
  assert.equal(ahead.today.status, 'ahead');
  assert.equal(ahead.today.differencePence, 200000 - 164667);
  assert.equal(P.planStatus(p, make(1500), '2026-10-15').today.status, 'behind');
  assert.equal(P.planStatus(p, make(1640), '2026-10-15').today.status, 'on plan');
  assert.equal(P.planStatus(p, make(2000), '2026-03-15').today.status, 'not started');
  // The forecast starts next month from the real £2,000 and keeps the same rules.
  const end = (run) => run.points[run.points.length - 1].values.cash;
  assert.equal(end(ahead.forecast) - end(ahead.baseline), 200000 - 170000);
});

test('a linked account with nothing recorded is not read as a loan paid off', () => {
  const p = plan([{ id: 'loan', name: 'Loan', kind: 'debt', accountIds: ['acc_debt'], startPence: 500000, paymentPence: 10000 }], { years: 5 });
  const state = makeState([account('acc_debt', 'Debt', 'liability', 'Debt'), account('acc_cur', 'Current account', 'balance', 'Cash')],
    [tx('acc_cur', '2026-05-01', 'in', 250)]);
  const status = P.planStatus(p, state, '2026-10-15');
  assert.equal(status.today.status, 'not linked');
  assert.deepEqual(status.unrecorded, ['loan']);
  assert.deepEqual(status.unlinked, []);
  // The forecast runs the loan on its schedule instead of calling it paid.
  assert.equal(status.forecast.clearedAt.loan, status.baseline.clearedAt.loan);
  assert.ok(status.forecast.points[0].values.loan > 0);
  // Money the plan does not follow is listed rather than ignored.
  assert.deepEqual(status.outside.map((a) => a.id), ['acc_cur']);
});

test('a linked pot with nothing recorded counts as the £0 it holds, not the plan figure', () => {
  const p = plan([
    { id: 'crypto', name: 'Crypto', kind: 'asset', accountIds: ['acc_btc'], startPence: 68000, phases: [] },
    { id: 'cash', name: 'Cash', kind: 'asset', accountIds: ['acc_cash'], startPence: 100000, phases: [] }
  ], { years: 5 });
  const state = makeState([account('acc_btc', 'Bitcoin', 'balance', 'Crypto'), account('acc_cash', 'Cash', 'balance', 'Cash')],
    [tx('acc_cash', '2026-05-01', 'in', 1000)]);
  const status = P.planStatus(p, state, '2026-10-15');
  assert.deepEqual(status.unrecorded, []);
  assert.equal(status.perLine.find((r) => r.key === 'crypto').actualPence, 0);
  assert.equal(status.today.actualPence, 100000);
  assert.equal(status.today.status, 'behind');
  assert.equal(status.forecast.points[0].values.crypto, 0);
  // Before anything was recorded at all, the plan's own figures stand in.
  assert.equal(P.linkedActuals(p, state, '2026-04-15').crypto, null);
  assert.equal(P.linkedActuals(p, state, '2026-06-01').crypto, 0);
});

test('a debt recorded at zero is cleared in the forecast, and its payment moves on next month', () => {
  const p = plan([
    { id: 'loan', name: 'Loan', kind: 'debt', accountIds: ['acc_debt'], startPence: 500000, paymentPence: 10000, redirectTo: 'pot' },
    { id: 'pot', name: 'Pot', kind: 'asset', phases: [] }
  ], { years: 5 });
  const state = makeState([account('acc_debt', 'Debt', 'liability', 'Debt')],
    [tx('acc_debt', '2026-04-01', 'in', 5000), tx('acc_debt', '2026-09-01', 'out', 5000)]);
  const status = P.planStatus(p, state, '2026-10-15');
  assert.equal(status.forecast.clearedAt.loan, P.monthIndex('2026-10'));
  assert.equal(at(status.forecast, '2026-12', 'pot'), 10000);
  const loan = status.milestones.find((m) => m.key === 'cleared:loan');
  assert.equal(loan.done, true);
  assert.ok(loan.forecastIndex < loan.planIndex);
});

test('the forecast knows how much Lifetime ISA allowance the plan has already used this tax year', () => {
  const p = plan([
    { id: 'lisa', name: 'LISA', kind: 'asset', lisa: true, accountIds: ['acc_lisa'], redirectTo: 'cash', phases: [{ id: 'a', amountPence: 50000 }] },
    { id: 'cash', name: 'Cash', kind: 'asset', phases: [] }
  ], { years: 2 });
  const state = makeState([account('acc_lisa', 'Lifetime ISA', 'balance', 'Property savings')], [tx('acc_lisa', '2026-04-01', 'in', 5000)]);
  const status = P.planStatus(p, state, '2027-01-10');
  // April to January is ten months of £500, so the £4,000 is used up.
  assert.equal(status.forecast.lisaUsed['lisa:2026'], 400000);
  assert.equal(at(status.forecast, '2027-04', 'lisa'), 500000);
  assert.equal(at(status.forecast, '2027-05', 'lisa'), 562500);
});

test('the chart lines join up: your line ends where the forecast begins', () => {
  const p = cashPlan();
  const state = makeState([account('acc_cash', 'Cash', 'balance', 'Cash')], [tx('acc_cash', '2026-04-01', 'in', 1000), tx('acc_cash', '2026-08-03', 'in', 400)]);
  const series = P.planSeries(p, state, '2026-10-15');
  assert.equal(series.planned[0].date, '2026-04-01');
  assert.equal(series.planned.length, 121);
  assert.equal(series.you[0].date, '2026-04-01');
  assert.equal(series.you[0].valuePence, 100000);
  assert.equal(series.you[series.you.length - 1].date, '2026-10-15');
  assert.equal(series.you[series.you.length - 1].valuePence, 140000);
  assert.deepEqual(series.forecast[0], series.you[series.you.length - 1]);
  assert.equal(series.forecast[1].date, '2026-11-01');
  // Dates only ever go forwards.
  for (const line of [series.planned, series.you, series.forecast]) {
    for (let i = 1; i < line.length; i += 1) assert.ok(line[i].date > line[i - 1].date);
  }
});

test('cleaning a plan is idempotent and leaves nothing pointing at nothing', async () => {
  const seed = await import('../src/seed.js');
  const p = P.housePlan(seed.defaultAccounts());
  assert.deepEqual(L.normalisePlan(JSON.parse(JSON.stringify(p))), p);
  const messy = L.normalisePlan({
    startMonth: 'soon',
    years: '3',
    lines: [
      { id: 'a', name: '  ', kind: 'asset', startPence: '1500', redirectTo: 'gone', accountIds: ['acc_1', 'acc_gone', 7],
        phases: [{ amountPence: -5, capPence: '', start: { type: 'cleared', line: 'gone' }, end: { type: 'month', month: '2027-02' } }] },
      { id: 'a', name: 'Duplicate' },
      { id: 'house', name: 'Reserved' },
      null
    ],
    purchase: { month: '2030-01', lisaLine: 'gone', depositLines: ['a', 'gone'], leftoverTo: 'a' }
  }, new Set(['acc_1']));
  assert.equal(messy.startMonth, '2026-04');
  assert.equal(messy.years, 3);
  assert.equal(messy.lines.length, 1);
  const line = messy.lines[0];
  assert.equal(line.name, 'Untitled');
  assert.equal(line.startPence, 1500);
  assert.equal(line.redirectTo, null);
  assert.deepEqual(line.accountIds, ['acc_1']);
  assert.deepEqual(line.phases[0], { id: 'phase_1', amountPence: 0, capPence: null, start: null, end: { type: 'month', month: '2027-02' } });
  assert.equal(messy.purchase.lisaLine, null);
  assert.deepEqual(messy.purchase.depositLines, ['a']);
  assert.equal(messy.purchase.leftoverTo, null);
  assert.equal(L.normalisePlan('nonsense'), null);
  assert.equal(L.normalisePlan({ lines: 'no' }), null);
});

test('a version 1 save gains an empty plan, and keeps one a newer tab already wrote', () => {
  const v1 = { schemaVersion: 1, accounts: [account('acc_x', 'X', 'balance', 'Cash')], transactions: [], settings: {} };
  const { state, migratedFrom } = L.migrate(JSON.parse(JSON.stringify(v1)), TODAY);
  assert.equal(migratedFrom, 1);
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.plan, null);
  assert.equal(state.accounts[0].name, 'X');
  const carried = L.migrate({ ...v1, plan: cashPlan() }, TODAY).state;
  assert.deepEqual(carried.plan, L.normalisePlan(cashPlan(), new Set(['acc_x'])));
});

test('a plan survives export and import byte for byte, and a broken one is refused', () => {
  const state = makeState([account('acc_cash', 'Cash', 'balance', 'Cash')], [tx('acc_cash', '2026-04-01', 'in', 1000)]);
  state.plan = cashPlan();
  const json = JSON.stringify(state);
  assert.equal(L.validateImport(JSON.parse(json)).ok, true);
  assert.equal(JSON.stringify(L.normaliseState(JSON.parse(json), TODAY)), json);
  const broken = L.validateImport({ ...JSON.parse(json), plan: { lines: [{ name: 'No id' }], startMonth: 'May' } });
  assert.equal(broken.ok, false);
  assert.ok(broken.errors.some((e) => /not a month/.test(e)));
  assert.ok(broken.errors.some((e) => /has no id/.test(e)));
});

test('deleting an account drops it from the plan rather than leaving a dangling link', () => {
  const state = makeState([account('acc_cash', 'Cash', 'balance', 'Cash')], []);
  state.plan = cashPlan();
  state.accounts = [];
  assert.deepEqual(L.normaliseState(state, TODAY).plan.lines[0].accountIds, []);
});

/* ------------------------------------------------------------------ */
/* Spending                                                            */
/* ------------------------------------------------------------------ */

function spendState(entries) {
  return makeState([account('acc_cur', 'Current account', 'balance', 'Cash'), account('acc_sav', 'Savings', 'balance', 'Cash')], entries);
}

test('a new state comes with the default categories, cash withdrawals and both Others included', () => {
  const state = makeState([], []);
  const ids = state.spendCategories.map((c) => c.id);
  assert.ok(ids.includes(S.OTHER_EXPENSE_ID) && ids.includes(S.OTHER_INCOME_ID) && ids.includes(S.CASH_ID));
  // The expense colours run in the palette's checked order, so ring neighbours stay distinct;
  // cash withdrawals shares blue but sits after Bills, away from Groceries even where the ring wraps.
  const expense = state.spendCategories.filter((c) => c.kind === 'expense');
  assert.deepEqual(expense.map((c) => c.slot), [0, 1, 2, 3, 0, 4, 5, 6, 7, -1]);
  assert.deepEqual(expense.slice(3, 5).map((c) => c.id), ['sc_bills', S.CASH_ID]);
  assert.equal(expense.at(-1).id, S.OTHER_EXPENSE_ID);
  assert.ok(S.isFixedCategory(S.CASH_ID));
});

test('saved categories are cleaned, and a missing Other is put back', () => {
  const cleaned = L.normaliseSpendCategories([
    { id: 'a', name: '  Coffee  ', kind: 'expense', icon: 'coffee', slot: 3 },
    { id: 'a', name: 'Duplicate', kind: 'expense' },
    { id: 'b', name: '', kind: 'expense' },
    { id: 'c', name: 'Odd', kind: 'something', icon: 'nope', slot: 42 },
    null
  ]);
  assert.deepEqual(cleaned.map((c) => c.id), ['a', 'c', S.CASH_ID, S.OTHER_EXPENSE_ID, S.OTHER_INCOME_ID]);
  assert.equal(cleaned[0].name, 'Coffee');
  assert.deepEqual([cleaned[1].kind, cleaned[1].icon, cleaned[1].slot], ['expense', 'dots', -1]);
});

test('an older backup without categories loads with the defaults', () => {
  const state = L.normaliseState({ accounts: [], transactions: [], schemaVersion: 2 }, TODAY);
  assert.equal(state.spendCategories.length, S.DEFAULT_SPEND_CATEGORIES.length);
});

test('a plain entry exports exactly as before, and a categorised one keeps its category', () => {
  const plain = L.canonicalTransaction(tx('acc_cur', '2026-08-01', 'out', 5));
  assert.ok(!('spendCategoryId' in plain));
  const filed = L.canonicalTransaction(tx('acc_cur', '2026-08-01', 'out', 5, { spendCategoryId: 'sc_groceries' }));
  assert.deepEqual(Object.keys(filed).slice(-2), ['spendCategoryId', 'createdAt']);
});

test('the import check rejects broken categories', () => {
  const ok = L.validateImport({ accounts: [], transactions: [], spendCategories: [{ id: 'x', name: 'X' }] });
  assert.equal(ok.ok, true);
  const bad = L.validateImport({ accounts: [], transactions: [], spendCategories: 'nope' });
  assert.equal(bad.ok, false);
  const nameless = L.validateImport({ accounts: [], transactions: [], spendCategories: [{ id: 'x' }] });
  assert.equal(nameless.ok, false);
});

test('spending totals count money out, take refunds off, and ignore uncategorised entries', () => {
  const state = spendState([
    tx('acc_cur', '2026-08-03', 'out', 40, { spendCategoryId: 'sc_groceries' }),
    tx('acc_cur', '2026-08-10', 'out', 60, { spendCategoryId: 'sc_groceries' }),
    tx('acc_cur', '2026-08-12', 'in', 10, { spendCategoryId: 'sc_groceries' }),
    tx('acc_cur', '2026-08-15', 'out', 30, { spendCategoryId: 'sc_fun' }),
    tx('acc_cur', '2026-08-16', 'out', 500),
    tx('acc_cur', '2026-07-31', 'out', 99, { spendCategoryId: 'sc_fun' }),
    tx('acc_cur', '2026-08-25', 'in', 2000, { spendCategoryId: 'sc_salary' })
  ]);
  const r = S.periodRange('month', '2026-08-20');
  const sum = S.spendingSummary(state, { kind: 'expense', start: r.start, end: r.end });
  assert.equal(sum.totalPence, 12000);
  assert.deepEqual(sum.rows.map((x) => [x.category.id, x.pence, x.count]), [['sc_groceries', 9000, 3], ['sc_fun', 3000, 1]]);
  assert.equal(sum.rows[0].share, 0.75);
  const income = S.spendingSummary(state, { kind: 'income', start: r.start, end: r.end });
  assert.equal(income.totalPence, 200000);
});

test('a category whose refunds outweigh its spending shows as zero, not negative', () => {
  const state = spendState([
    tx('acc_cur', '2026-08-03', 'out', 20, { spendCategoryId: 'sc_shopping' }),
    tx('acc_cur', '2026-08-04', 'in', 50, { spendCategoryId: 'sc_shopping' })
  ]);
  const sum = S.spendingSummary(state, { kind: 'expense', start: '2026-08-01', end: '2026-08-31' });
  assert.equal(sum.totalPence, 0);
  assert.equal(sum.rows[0].pence, 0);
});

test('an entry whose category was deleted counts under Other', () => {
  const state = spendState([tx('acc_cur', '2026-08-03', 'out', 20, { spendCategoryId: 'sc_gone' })]);
  const sum = S.spendingSummary(state, { kind: 'expense', start: '2026-08-01', end: '2026-08-31' });
  assert.equal(sum.rows[0].category.id, S.OTHER_EXPENSE_ID);
});

test('periods: weeks start on Monday, and moving a month keeps a real date', () => {
  assert.deepEqual(S.periodRange('week', '2026-08-26'), { start: '2026-08-24', end: '2026-08-30', label: '24 to 30 August 2026' });
  assert.deepEqual(S.periodRange('week', '2026-08-30'), S.periodRange('week', '2026-08-24'));
  assert.equal(S.periodRange('week', '2026-12-30').label, '28 December 2026 to 3 January 2027');
  assert.equal(S.periodRange('day', '2026-08-26').label, 'Wednesday 26 August 2026');
  assert.deepEqual(S.periodRange('month', '2028-02-10'), { start: '2028-02-01', end: '2028-02-29', label: 'February 2028' });
  assert.equal(S.shiftPeriod('month', '2026-03-31', -1), '2026-02-28');
  assert.equal(S.shiftPeriod('month', '2026-12-15', 1), '2027-01-15');
  assert.equal(S.shiftPeriod('year', '2028-02-29', 1), '2029-02-28');
  assert.equal(S.shiftPeriod('week', '2026-08-26', -1), '2026-08-19');
});

test('month by month totals run oldest first and end on the chosen month', () => {
  const state = spendState([
    tx('acc_cur', '2026-06-03', 'out', 10, { spendCategoryId: 'sc_fun' }),
    tx('acc_cur', '2026-08-03', 'out', 30, { spendCategoryId: 'sc_fun' })
  ]);
  const months = S.monthlySpending(state, { kind: 'expense', anchor: '2026-08-26', months: 3 });
  assert.deepEqual(months, [{ month: '2026-06', pence: 1000 }, { month: '2026-07', pence: 0 }, { month: '2026-08', pence: 3000 }]);
});

test('spending comes from balance accounts, the current account first', () => {
  const list = S.spendAccounts([
    account('acc_sav', 'Savings', 'balance', 'Cash', { order: 0 }),
    account('acc_btc', 'Bitcoin', 'quantity', 'Crypto'),
    account('acc_debt', 'Loan', 'liability', 'Debt'),
    account('acc_cur', 'Current account', 'balance', 'Cash', { order: 5 }),
    account('acc_old', 'Old', 'balance', 'Cash', { archived: true })
  ]);
  assert.deepEqual(list.map((a) => a.id), ['acc_cur', 'acc_sav']);
});

test('the CSV names each entry\'s spending category', () => {
  const state = spendState([tx('acc_cur', '2026-08-03', 'out', 12.5, { spendCategoryId: 'sc_groceries' })]);
  assert.match(L.transactionsToCsv(state), /,-12\.50,,,,Groceries\r\n$/);
});

test('the demo data includes categorised spending and income', async () => {
  const seed = await import('../src/seed.js');
  const state = seed.demoState(TODAY);
  const r = S.periodRange('month', '2026-07-15');
  const sum = S.spendingSummary(state, { kind: 'expense', start: r.start, end: r.end });
  assert.ok(sum.rows.length >= 6, `only ${sum.rows.length} categories`);
  assert.ok(S.spendingSummary(state, { kind: 'income', start: r.start, end: r.end }).totalPence > 0);
});

test('a saved list from the first release gains cash withdrawals after Bills, and its colours move once', () => {
  const first = [
    { id: 'sc_groceries', name: 'Groceries', kind: 'expense', icon: 'basket', slot: 3 },
    { id: 'sc_bills', name: 'Bills', kind: 'expense', icon: 'bolt', slot: 0 },
    { id: 'mine', name: 'Coffee', kind: 'expense', icon: 'coffee', slot: 5 },
    { id: S.OTHER_EXPENSE_ID, name: 'Other', kind: 'expense', icon: 'dots', slot: -1 },
    { id: S.OTHER_INCOME_ID, name: 'Other income', kind: 'income', icon: 'dots', slot: -1 }
  ];
  const once = L.normaliseSpendCategories(first);
  assert.deepEqual(once.map((c) => c.id), ['sc_groceries', 'sc_bills', S.CASH_ID, 'mine', S.OTHER_EXPENSE_ID, S.OTHER_INCOME_ID]);
  assert.deepEqual(once.slice(0, 4).map((c) => c.slot), [0, 3, 0, 5]);
  // Running it again changes nothing.
  assert.deepEqual(L.normaliseSpendCategories(once), once);
  // A colour the owner picked is left alone.
  const chosen = L.normaliseSpendCategories([{ ...first[0], slot: 3 }, { ...first[1], slot: 6 }]);
  assert.deepEqual(chosen.slice(0, 2).map((c) => c.slot), [3, 6]);
});

test('cash taken out counts as spending under Cash withdrawals', () => {
  const state = spendState([
    tx('acc_cur', '2026-08-05', 'out', 40, { spendCategoryId: S.CASH_ID }),
    tx('acc_cur', '2026-08-09', 'out', 12.5, { spendCategoryId: 'sc_groceries' })
  ]);
  const sum = S.spendingSummary(state, { kind: 'expense', start: '2026-08-01', end: '2026-08-31' });
  assert.equal(sum.totalPence, 5250);
  assert.deepEqual(sum.rows.map((r) => [r.category.id, r.pence]), [[S.CASH_ID, 4000], ['sc_groceries', 1250]]);
});

test('money out of an everyday account with no category is listed but not counted', () => {
  const state = spendState([
    tx('acc_cur', '2026-08-02', 'out', 10, { spendCategoryId: 'sc_fun' }),
    tx('acc_cur', '2026-08-06', 'out', 200, { note: 'To savings' }),
    tx('acc_cur', '2026-08-07', 'out', 30, { note: 'Cash machine' }),
    tx('acc_cur', '2026-08-08', 'in', 50),
    tx('acc_cur', '2026-07-20', 'out', 70),
    tx('acc_sav', '2026-08-06', 'out', 15)
  ]);
  const loose = S.uncategorisedOut(state, { start: '2026-08-01', end: '2026-08-31' });
  assert.deepEqual(loose.map((t) => t.note), ['Cash machine', 'To savings']);
  assert.ok(!S.everydayAccountIds(state).has('acc_sav'));
  const sum = S.spendingSummary(state, { kind: 'expense', start: '2026-08-01', end: '2026-08-31' });
  assert.equal(sum.totalPence, 1000);
  // An account becomes an everyday one once it has a categorised entry.
  const later = spendState([tx('acc_sav', '2026-08-01', 'out', 5, { spendCategoryId: 'sc_fun' }), tx('acc_sav', '2026-08-06', 'out', 15)]);
  assert.equal(S.uncategorisedOut(later, { start: '2026-08-01', end: '2026-08-31' }).length, 1);
});

test('a month in progress is compared like for like with the same days of earlier months', () => {
  const entries = [];
  // June and July: £100 of groceries on the 5th and £300 on the 25th; nothing earlier.
  for (const m of ['06', '07']) {
    entries.push(tx('acc_cur', `2026-${m}-05`, 'out', 100, { spendCategoryId: 'sc_groceries' }));
    entries.push(tx('acc_cur', `2026-${m}-25`, 'out', 300, { spendCategoryId: 'sc_groceries' }));
  }
  entries.push(tx('acc_cur', '2026-07-10', 'out', 60, { spendCategoryId: 'sc_fun' }));
  // August so far: £130 of groceries by the 20th.
  entries.push(tx('acc_cur', '2026-08-04', 'out', 130, { spendCategoryId: 'sc_groceries' }));
  const state = spendState(entries);
  const t = S.categoryTrends(state, { kind: 'expense', anchor: '2026-08-20', today: '2026-08-20' });
  assert.equal(t.partial, true);
  assert.equal(t.throughDay, 20);
  // Only June and July count: the months before the first entry do not drag the average down.
  assert.equal(t.compared, 2);
  assert.deepEqual(t.months, ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08']);
  const groceries = t.rows.find((r) => r.category.id === 'sc_groceries');
  // By the 20th, June and July each had £100, so the usual is £100, not the £400 of a whole month.
  assert.deepEqual([groceries.pence, groceries.usual, groceries.change], [13000, 10000, 3000]);
  assert.deepEqual(groceries.series, [0, 0, 0, 40000, 40000, 13000]);
  assert.equal(S.changeVerdict(groceries.change, groceries.usual), 'more');
  const fun = t.rows.find((r) => r.category.id === 'sc_fun');
  assert.deepEqual([fun.pence, fun.usual], [0, 3000]);
  assert.equal(S.changeVerdict(fun.change, fun.usual), 'less');
  assert.deepEqual([t.total.pence, t.total.usual], [13000, 13000]);

  // A finished month is compared with whole months.
  const july = S.categoryTrends(state, { kind: 'expense', anchor: '2026-07-31', today: '2026-08-20' });
  assert.equal(july.partial, false);
  assert.equal(july.compared, 1);
  assert.deepEqual([july.total.pence, july.total.usual], [46000, 40000]);
  // The first month tracked has nothing to compare with.
  const june = S.categoryTrends(state, { kind: 'expense', anchor: '2026-06-15', today: '2026-08-20' });
  assert.equal(june.compared, 0);
  assert.equal(june.rows[0].usual, null);
  assert.equal(S.changeVerdict(june.rows[0].change, june.rows[0].usual), 'none');
});

test('a small change from the usual reads as about the same', () => {
  assert.equal(S.changeVerdict(400, 2000), 'same');
  assert.equal(S.changeVerdict(-900, 10000), 'same');
  assert.equal(S.changeVerdict(1100, 10000), 'more');
  assert.equal(S.changeVerdict(-600, 2000), 'less');
  assert.equal(S.changeVerdict(null, null), 'none');
});

test('one category month by month, refunds netted', () => {
  const state = spendState([
    tx('acc_cur', '2026-07-03', 'out', 50, { spendCategoryId: 'sc_eating' }),
    tx('acc_cur', '2026-08-03', 'out', 20, { spendCategoryId: 'sc_eating' }),
    tx('acc_cur', '2026-08-04', 'in', 5, { spendCategoryId: 'sc_eating' }),
    tx('acc_cur', '2026-08-04', 'out', 99, { spendCategoryId: 'sc_fun' })
  ]);
  assert.deepEqual(S.categoryMonthly(state, { categoryId: 'sc_eating', anchor: '2026-08-26', months: 3 }),
    [{ month: '2026-06', pence: 0 }, { month: '2026-07', pence: 5000 }, { month: '2026-08', pence: 1500 }]);
  assert.equal(S.firstSpendMonth(state, 'expense'), '2026-07');
  assert.equal(S.firstSpendMonth(state, 'income'), null);
});

test('the Insights layout leads with the category ring, and an untouched first release layout moves to it once', () => {
  assert.equal(L.DEFAULT_VISUALS[0].id, 'allocation');
  const first = ['position', 'allocation', 'goals', 'contributions', 'monthlyNet', 'holdings', 'categoryTotals']
    .map((id, order) => ({ id, enabled: order < 4, order }));
  const moved = makeStateWith({ visuals: first });
  assert.deepEqual(moved.visuals.slice(0, 3).map((v) => v.id), ['allocation', 'position', 'goals']);
  assert.ok(moved.visuals.every((v, i) => v.order === i));
  assert.equal(moved.visuals.find((v) => v.id === 'holdings').enabled, false);
  // Loading again changes nothing, and an order the owner chose is kept.
  assert.deepEqual(L.normaliseState(moved, TODAY).visuals, moved.visuals);
  const chosen = makeStateWith({ visuals: [{ id: 'goals', enabled: true, order: 0 }, { id: 'position', enabled: true, order: 1 }] });
  assert.deepEqual(chosen.visuals.slice(0, 2).map((v) => v.id), ['goals', 'position']);
  // Once moved, putting the bars back first by hand sticks through a reload.
  const backAgain = { ...moved, visuals: first };
  assert.deepEqual(L.normaliseState(backAgain, TODAY).visuals.slice(0, 2).map((v) => v.id), ['position', 'allocation']);
});

function makeStateWith(extra) {
  return L.normaliseState({ accounts: [], transactions: [], schemaVersion: L.SCHEMA_VERSION, ...extra }, TODAY);
}
