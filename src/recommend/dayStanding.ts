import { measureExpressionOf, WORKED_DAY_SQL } from '../agent/meaning.js';
import type { QueryDb, QueryRow } from '../agent/queryDb.js';
import { isThinCount } from '../agent/sampleSize.js';
import { allRowsOf, numberOf, rowOf, textOf, wholeOf } from '../summary/read.js';

// The day of the week he asks about, over his record (M7). Day grain is
// the only grain with online time, so this is the one place the
// recommendation speaks of pay for each hour online.
//
// - rated: a day of the week with more than the thin limit of days
//   (sampleSize.ts). A thin one is reported, never placed.
// - promotions left out (his call 3 of 2026-11-23): a Quest is earned over
//   a week and paid on one day, so with promotions in, that day leads for
//   a reason that has nothing to do with the day. The ranking leaves them
//   out and says what they added beside.

const PERCENT = 100;

/** What promotions added to a day of the week, said beside its rate. */
export interface DayPromotions {
  /** The share of that day's pay that was promotions, in whole percent. */
  readonly percent: number;
  /** Cents for each hour online with promotions in. */
  readonly rateWithCents: number;
}

export interface DayStanding {
  /** Mon..Sun, as the day table writes it. */
  readonly dayOfWeek: string;
  /** The days of that day of the week on record with online minutes: the
   * days its rate reads. */
  readonly days: number;
  /** Worked days of that day of the week landed with no online minutes:
   * on record, and in no rate. */
  readonly daysWithoutMinutes: number;
  /** Cents for each hour online without promotions; null when the day is
   * not rated. */
  readonly rateCents: number | null;
  /** Its place among the rated days, 1 the best, days with the same rate
   * sharing a place; null when not rated. */
  readonly place: number | null;
  /** How many days of the week are rated. */
  readonly ratedDays: number;
  /** Null when the day is not rated or had no promotions. */
  readonly promotions: DayPromotions | null;
  /** Cents for each hour online without promotions over every worked
   * day, for the day to be held against. */
  readonly allDaysRateCents: number | null;
}

const RATE_SQL = `${measureExpressionOf('per_hr_online_no_promo')} AS rate, ${measureExpressionOf('per_hr_online')} AS rate_with, SUM(promotions_cents) AS promotions, SUM(total_cents) AS total, COUNT(*) AS n_days`;

function roundedOf(row: QueryRow, column: string): number | null {
  const value = numberOf(row, column);
  return value === null ? null : Math.round(value);
}

function promotionsOf(row: QueryRow): DayPromotions | null {
  const promotions = wholeOf(row, 'promotions');
  const total = wholeOf(row, 'total');
  const rateWithCents = roundedOf(row, 'rate_with');
  if (promotions <= 0 || total <= 0 || rateWithCents === null) return null;
  return { percent: Math.round((promotions * PERCENT) / total), rateWithCents };
}

export function dayStandingOf(db: QueryDb, dayOfWeek: string): DayStanding {
  const rows = allRowsOf(
    db,
    `SELECT day_of_week, ${RATE_SQL} FROM day_rates GROUP BY day_of_week ORDER BY rate DESC, n_days DESC, day_of_week ASC`,
  );
  const rated = rows.filter(
    (row) => !isThinCount(wholeOf(row, 'n_days'), 'days') && numberOf(row, 'rate') !== null,
  );
  const all = rowOf(db, `SELECT ${RATE_SQL} FROM day_rates`);
  const row = rows.find((candidate) => textOf(candidate, 'day_of_week') === dayOfWeek);
  const isRated = row !== undefined && rated.includes(row);
  const rateCents = isRated ? roundedOf(row, 'rate') : null;
  // The place is read from the cents he is shown, so a tie is a tie.
  const ahead = rated.filter((other) => (roundedOf(other, 'rate') ?? 0) > (rateCents ?? 0));
  const untimed = allRowsOf(
    db,
    `SELECT day_of_week, COUNT(*) AS n_days FROM days WHERE online_min IS NULL AND ${WORKED_DAY_SQL} GROUP BY day_of_week ORDER BY day_of_week`,
  ).find((candidate) => textOf(candidate, 'day_of_week') === dayOfWeek);
  return {
    dayOfWeek,
    days: row === undefined ? 0 : wholeOf(row, 'n_days'),
    daysWithoutMinutes: untimed === undefined ? 0 : wholeOf(untimed, 'n_days'),
    rateCents,
    place: rateCents === null ? null : ahead.length + 1,
    ratedDays: rated.length,
    promotions: isRated ? promotionsOf(row) : null,
    allDaysRateCents: roundedOf(all, 'rate'),
  };
}
