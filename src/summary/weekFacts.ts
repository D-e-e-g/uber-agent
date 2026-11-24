import { measureExpressionOf, WORKED_DAY_SQL } from '../agent/meaning.js';
import type { QueryDb } from '../agent/queryDb.js';
import {
  allRowsOf,
  dateLiteral,
  inWeekSql,
  numberOf,
  rowOf,
  textOf,
  weekEndOf,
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
const WEEK_ROWS = `(SELECT week_start, online_min, online_min - active_min AS dead_min, net_fare_cents, tip_cents, other_earnings_cents AS promotions_cents, total_cents FROM weeks)`;

export interface WeekNumbers {
  readonly weekStart: string;
  /** The Monday after it: the first day not in the week. */
  readonly weekEnd: string;
  /** Worked days in the week. */
  readonly daysWorked: number;
  readonly totalCents: number;
  readonly fareCents: number;
  readonly promotionsCents: number;
  readonly tipCents: number;
  /** Day rows of the week with no online minutes captured. */
  readonly daysWithoutMinutes: number;
  /** Null when any day of the week has no online minutes captured. */
  readonly onlineMin: number | null;
  /** Minutes online with no trip; null with onlineMin. */
  readonly deadMin: number | null;
  /** Cents for each hour online, unrounded; null with no online time, or
   * with online minutes never captured. */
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
      /** Worked days over those weeks. */
      readonly daysBefore: number;
      /** Their pay, the average for a week, unrounded cents. */
      readonly payCents: number;
      /** Those of them with no online minutes captured: left out of the
       * two figures below, which read the others. */
      readonly weeksWithoutMinutes: readonly string[];
      /** Their pay for each hour online, pooled over those with online
       * minutes; null when fewer than MIN_TREND_WEEKS of them have any (one
       * week is no more a usual hour than it is a usual week). */
      readonly perHrOnlineCents: number | null;
      /** Their minutes online with no trip, the average for a week over
       * those with online minutes; null on the same rule. */
      readonly deadMin: number | null;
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
  readonly deadMin: number | null;
  readonly weeksWithoutMinutes: readonly string[];
  readonly perHrOnlineCents: number | null;
  readonly perHrOnlineNoPromoCents: number | null;
}

/** Some weeks as one: pay averaged for a week over all of them; the dead
 * minutes averaged and the two hourly rates pooled over those with online
 * minutes only. A week landed without its minutes still has its pay, and
 * pay over the minutes of the other weeks would be a rate nobody earned. */
function poolOf(db: QueryDb, weekStarts: readonly string[]): WeekPool {
  const inWeeks = weeksInSql(weekStarts);
  const pay = rowOf(db, `SELECT AVG(total_cents) AS pay_cents FROM ${WEEK_ROWS} WHERE ${inWeeks}`);
  const timed = rowOf(
    db,
    `SELECT AVG(dead_min) AS dead_min, ${measureExpressionOf('per_hr_online')} AS per_hr_online, ${measureExpressionOf('per_hr_online_no_promo')} AS per_hr_online_no_promo FROM ${WEEK_ROWS} WHERE ${inWeeks} AND online_min IS NOT NULL`,
  );
  const untimed = allRowsOf(
    db,
    `SELECT week_start FROM ${WEEK_ROWS} WHERE ${inWeeks} AND online_min IS NULL ORDER BY week_start`,
  );
  return {
    payCents: wholeOf(pay, 'pay_cents'),
    deadMin: numberOf(timed, 'dead_min'),
    weeksWithoutMinutes: untimed.flatMap((row) => textOf(row, 'week_start') ?? []),
    perHrOnlineCents: numberOf(timed, 'per_hr_online'),
    perHrOnlineNoPromoCents: numberOf(timed, 'per_hr_online_no_promo'),
  };
}

/** Worked days over the given weeks (meaning.ts WORKED_DAY_SQL: a day with
 * online time, or one with a trip whose minutes were never captured). */
function daysWorkedOf(db: QueryDb, weekStarts: readonly string[]): number {
  const inAnyWeek = weekStarts.map((start) => `(${inWeekSql('date', start)})`).join(' OR ');
  return wholeOf(
    rowOf(db, `SELECT COUNT(*) AS n_days FROM days WHERE ${WORKED_DAY_SQL} AND (${inAnyWeek})`),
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
    weekEnd: weekEndOf(weekStart),
    daysWorked: daysWorkedOf(db, [weekStart]),
    daysWithoutMinutes: wholeOf(
      rowOf(
        db,
        `SELECT COUNT(*) AS n_days FROM days WHERE online_min IS NULL AND ${inWeekSql('date', weekStart)}`,
      ),
      'n_days',
    ),
    totalCents: wholeOf(week, 'total_cents'),
    fareCents: wholeOf(week, 'net_fare_cents'),
    promotionsCents: wholeOf(week, 'promotions_cents'),
    tipCents: wholeOf(week, 'tip_cents'),
    onlineMin: numberOf(week, 'online_min'),
    deadMin: numberOf(week, 'dead_min'),
    perHrOnlineCents: pool.perHrOnlineCents,
    perHrOnlineNoPromoCents: pool.perHrOnlineNoPromoCents,
    trips: wholeOf(trips, 'n'),
    perHrOnTripCents: numberOf(trips, 'per_hr_on_trip'),
  };
}

/** The Mondays from `first` up to `weekStart` that no week row starts on. */
function missingWeeksOf(first: string, weekStart: string, known: readonly string[]): string[] {
  const missing: string[] = [];
  for (let monday = first; monday < weekStart; monday = weekEndOf(monday)) {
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
  const timedWeeks = weeksBefore.length - pool.weeksWithoutMinutes.length;
  const hasUsualOnline = timedWeeks >= MIN_TREND_WEEKS;
  return {
    kind: 'trend',
    weeksBefore,
    missingWeeks: missingWeeksOf(first, weekStart, known),
    daysBefore: daysWorkedOf(db, weeksBefore),
    payCents: pool.payCents,
    weeksWithoutMinutes: pool.weeksWithoutMinutes,
    perHrOnlineCents: hasUsualOnline ? pool.perHrOnlineCents : null,
    deadMin: hasUsualOnline ? pool.deadMin : null,
  };
}
