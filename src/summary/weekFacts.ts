import { measureExpressionOf } from '../agent/meaning.js';
import type { QueryDb } from '../agent/queryDb.js';
import {
  addDays,
  allRowsOf,
  dateLiteral,
  DAYS_PER_WEEK,
  inWeekSql,
  numberOf,
  rowOf,
  textOf,
  wholeOf,
} from './read.js';

// The week's own numbers and what they are held against (sections 1 and 2
// of the weekly summary).
//
// Vocabulary
// - the week: one pay week, named by the Monday it starts on. Its money
//   and minutes are its week row: the reconcile gate already held that row
//   to Uber's statement, so the summary reads it and adds nothing up again.
// - worked week: a week the store holds. His record has gaps (no rows for
//   the week of Aug 31), so "the weeks before" are the worked weeks before,
//   in order, and a missing Monday between them is named, never filled.
// - trend: the week against the worked weeks before it, at most
//   TREND_WEEKS of them and never fewer than MIN_TREND_WEEKS (his D2 of
//   2026-11-19). Pay and minutes with no trip are the average for a week;
//   the hourly rate is pooled, their pay over their time online, the way
//   per_hr_online is pooled over days.
// - the rates are the meaning layer's measures (agent/meaning.ts), read by
//   name: a week row carries the columns they read, so the word means the
//   same formula here as in the chat.

/** How many worked weeks the week is held against. */
export const TREND_WEEKS = 4;
/** With fewer worked weeks before it than this, there is no trend. */
export const MIN_TREND_WEEKS = 3;

/** A week row in the words of day_rates, so the per-hour-online measures
 * read it as written. */
const WEEK_ROWS = `(SELECT week_start, week_end, online_min, online_min - active_min AS dead_min, net_fare_cents, tip_cents, other_earnings_cents AS promotions_cents, total_cents FROM weeks)`;

export interface WeekNumbers {
  readonly weekStart: string;
  readonly weekEnd: string;
  /** Days with online time in the week. */
  readonly daysWorked: number;
  readonly totalCents: number;
  readonly fareCents: number;
  readonly promotionsCents: number;
  readonly tipCents: number;
  readonly onlineMin: number;
  /** Minutes online with no trip. */
  readonly deadMin: number;
  /** Cents for each hour online, unrounded; null with no online time. */
  readonly perHrOnlineCents: number | null;
  readonly perHrOnlineNoPromoCents: number | null;
  /** Completed trips that drove. */
  readonly trips: number;
  /** Cents for each hour on a trip, unrounded; null with no trip. */
  readonly perHrOnTripCents: number | null;
}

export type Trend =
  | { readonly kind: 'first-week' }
  | { readonly kind: 'too-few'; readonly weeksBefore: readonly string[] }
  | {
      readonly kind: 'trend';
      /** The worked weeks the week is held against, oldest first. */
      readonly weeksBefore: readonly string[];
      /** Mondays between the first of them and the week with no week row. */
      readonly missingWeeks: readonly string[];
      /** Days with online time over those weeks. */
      readonly daysBefore: number;
      /** Their pay, the average for a week, unrounded cents. */
      readonly payCents: number;
      /** Their pay for each hour online, pooled. */
      readonly perHrOnlineCents: number | null;
      /** Their minutes online with no trip, the average for a week. */
      readonly deadMin: number;
    };

/** The weeks of the store by the Monday they start on, oldest first. */
export function weekStartsOf(db: QueryDb): readonly string[] {
  return allRowsOf(db, 'SELECT week_start FROM weeks ORDER BY week_start').flatMap((row) => {
    const start = textOf(row, 'week_start');
    return start === null ? [] : [start];
  });
}

function weeksInSql(weekStarts: readonly string[]): string {
  return `week_start IN (${weekStarts.map(dateLiteral).join(', ')})`;
}

interface WeekPool {
  readonly payCents: number;
  readonly deadMin: number;
  readonly perHrOnlineCents: number | null;
  readonly perHrOnlineNoPromoCents: number | null;
}

/** Some weeks as one: pay and dead minutes averaged for a week, the two
 * hourly rates pooled. */
function poolOf(db: QueryDb, weekStarts: readonly string[]): WeekPool {
  const row = rowOf(
    db,
    `SELECT AVG(total_cents) AS pay_cents, AVG(dead_min) AS dead_min, ${measureExpressionOf('per_hr_online')} AS per_hr_online, ${measureExpressionOf('per_hr_online_no_promo')} AS per_hr_online_no_promo FROM ${WEEK_ROWS} WHERE ${weeksInSql(weekStarts)}`,
  );
  return {
    payCents: wholeOf(row, 'pay_cents'),
    deadMin: wholeOf(row, 'dead_min'),
    perHrOnlineCents: numberOf(row, 'per_hr_online'),
    perHrOnlineNoPromoCents: numberOf(row, 'per_hr_online_no_promo'),
  };
}

/** Days with online time over the given weeks. */
function daysWorkedOf(db: QueryDb, weekStarts: readonly string[]): number {
  const inAnyWeek = weekStarts.map((start) => `(${inWeekSql('date', start)})`).join(' OR ');
  return wholeOf(
    rowOf(db, `SELECT COUNT(*) AS n_days FROM day_rates WHERE ${inAnyWeek}`),
    'n_days',
  );
}

/** The week's own numbers. A week the store does not hold is refused by
 * name, with the weeks it does hold. */
export function weekNumbersOf(db: QueryDb, weekStart: string): WeekNumbers {
  const [week] = allRowsOf(
    db,
    `SELECT * FROM ${WEEK_ROWS} WHERE ${weeksInSql([weekStart])} ORDER BY week_start`,
  );
  if (week === undefined) {
    const known = weekStartsOf(db);
    throw new Error(
      known.length === 0
        ? `no week starting ${weekStart} in the store: it holds no week yet`
        : `no week starting ${weekStart} in the store; its weeks start ${known.join(', ')}`,
    );
  }
  const pool = poolOf(db, [weekStart]);
  const trips = rowOf(
    db,
    `SELECT COUNT(*) AS n, ${measureExpressionOf('per_hr_on_trip')} AS per_hr_on_trip FROM trips WHERE ${inWeekSql('earnings_date', weekStart)}`,
  );
  return {
    weekStart,
    weekEnd: textOf(week, 'week_end') ?? addDays(weekStart, DAYS_PER_WEEK),
    daysWorked: daysWorkedOf(db, [weekStart]),
    totalCents: wholeOf(week, 'total_cents'),
    fareCents: wholeOf(week, 'net_fare_cents'),
    promotionsCents: wholeOf(week, 'promotions_cents'),
    tipCents: wholeOf(week, 'tip_cents'),
    onlineMin: wholeOf(week, 'online_min'),
    deadMin: wholeOf(week, 'dead_min'),
    perHrOnlineCents: pool.perHrOnlineCents,
    perHrOnlineNoPromoCents: pool.perHrOnlineNoPromoCents,
    trips: wholeOf(trips, 'n'),
    perHrOnTripCents: numberOf(trips, 'per_hr_on_trip'),
  };
}

/** The Mondays from `first` up to `weekStart` that no week row starts on. */
function missingWeeksOf(first: string, weekStart: string, known: readonly string[]): string[] {
  const missing: string[] = [];
  for (let monday = first; monday < weekStart; monday = addDays(monday, DAYS_PER_WEEK)) {
    if (!known.includes(monday)) missing.push(monday);
  }
  return missing;
}

/** What the week is held against: the worked weeks before it. */
export function trendOf(db: QueryDb, weekStart: string): Trend {
  const known = weekStartsOf(db);
  const before = known.filter((start) => start < weekStart);
  if (before.length === 0) return { kind: 'first-week' };
  if (before.length < MIN_TREND_WEEKS) return { kind: 'too-few', weeksBefore: before };
  const weeksBefore = before.slice(-TREND_WEEKS);
  const [first = weekStart] = weeksBefore;
  const pool = poolOf(db, weeksBefore);
  return {
    kind: 'trend',
    weeksBefore,
    missingWeeks: missingWeeksOf(first, weekStart, known),
    daysBefore: daysWorkedOf(db, weeksBefore),
    payCents: pool.payCents,
    perHrOnlineCents: pool.perHrOnlineCents,
    deadMin: pool.deadMin,
  };
}
