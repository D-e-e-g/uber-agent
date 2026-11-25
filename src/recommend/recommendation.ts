import { measureExpressionOf, WORKED_DAY_SQL } from '../agent/meaning.js';
import type { QueryDb, QueryRow } from '../agent/queryDb.js';
import { isThinCount } from '../agent/sampleSize.js';
import { weekdayOf } from '../pipeline/assemble.js';
import { ISO_DATE_PATTERN } from '../schemas.js';
import { allRowsOf, numberOf, rowOf, textOf, wholeOf } from '../summary/read.js';
import { rankingOf, MIN_RANKED, type RankedGroup } from '../summary/rankings.js';
import { weekStartsOf } from '../summary/weekFacts.js';
import { dayStandingOf, type DayStanding } from './dayStanding.js';
import { timesOfDayOf, type TimesOfDay } from './timesOfDay.js';

// The pre-session recommendation (M7; his answers of 2026-11-23): before
// he goes online he names a day, and code reads his whole record for it:
// how that day of the week pays, which of the times of day he drives now
// pay best on it, where well-paid orders went, and what the record holds
// about rain. Every line is worked out here; nothing is worded by a model.
//
// - actuals only (his call 1): what past trips paid. What an offer showed
//   before he took it is not captured and not needed for when and where.
// - a zone is where an order went (his call 2): the dropoff. Where he was
//   waiting when the offer came is not on record, so nothing here says
//   where to wait.
// - no forecast (his call 5): the record's rain figures are a fact he
//   holds his own forecast against.

/** How many zones are named. */
export const MAX_ZONES = 3;

const MS_PER_DAY = 86_400_000;

export interface RecordSpan {
  /** Worked days: with online time, or with a trip and no minutes
   * captured. */
  readonly days: number;
  /** Those of them with online minutes: the days a rate for each hour
   * online reads. */
  readonly daysWithMinutes: number;
  readonly trips: number;
  readonly firstDay: string;
  readonly lastDay: string;
  /** Days from the last day on record to the day asked about; 0 when
   * that day is not ahead of the record. */
  readonly ageDays: number;
}

/** Trips of one rain class, the days they fell on, and what they paid
 * for each hour on a trip (null with no trip). */
export interface RainClassFigures {
  readonly trips: number;
  readonly days: number;
  readonly rateCents: number | null;
}

/** What the record holds about rain: nothing when no weather is stored
 * for any trip, else the trips whose wettest hour was rain against the
 * dry ones. Drizzle is left out: it is the weather model's own and often
 * measured dry (prompts.ts). */
export type RainFigures =
  | { readonly kind: 'no weather' }
  | {
      readonly kind: 'figures';
      readonly rain: RainClassFigures;
      readonly dry: RainClassFigures;
    };

export interface Recommendation {
  /** The day asked about, YYYY-MM-DD. */
  readonly forDate: string;
  readonly record: RecordSpan;
  readonly day: DayStanding;
  readonly times: TimesOfDay;
  /** The first zones of the record's ranking; empty when it has none. */
  readonly zones: readonly RankedGroup[];
  readonly rain: RainFigures;
}

/** A store with no worked day: nothing to recommend from. */
export class NoRecordError extends Error {
  constructor() {
    super('no worked day on record to recommend from');
    this.name = 'NoRecordError';
  }
}

/** The date as UTC midnight; anything that is not a calendar date is
 * refused by name. */
function epochOf(date: string): number {
  const epoch = ISO_DATE_PATTERN.test(date) ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(epoch) || new Date(epoch).toISOString().slice(0, date.length) !== date) {
    throw new Error(`not a date: ${JSON.stringify(date)}`);
  }
  return epoch;
}

function recordSpanOf(db: QueryDb, forDate: string): RecordSpan {
  const days = rowOf(
    db,
    `SELECT COUNT(*) AS days, COUNT(online_min) AS timed, MIN(date) AS first_day, MAX(date) AS last_day FROM days WHERE ${WORKED_DAY_SQL}`,
  );
  const firstDay = textOf(days, 'first_day');
  const lastDay = textOf(days, 'last_day');
  if (firstDay === null || lastDay === null) {
    throw new NoRecordError();
  }
  const ahead = Math.round((epochOf(forDate) - epochOf(lastDay)) / MS_PER_DAY);
  return {
    days: wholeOf(days, 'days'),
    daysWithMinutes: wholeOf(days, 'timed'),
    trips: wholeOf(rowOf(db, 'SELECT COUNT(*) AS trips FROM trips'), 'trips'),
    firstDay,
    lastDay,
    ageDays: Math.max(0, ahead),
  };
}

/** The record's leading zones (rankings.ts: zones he can choose, thick,
 * by pay for each hour on a trip); none when there is no ranking. */
function zonesOf(db: QueryDb): readonly RankedGroup[] {
  const latestWeek = weekStartsOf(db).at(-1);
  if (latestWeek === undefined) return [];
  const { ranked } = rankingOf(db, 'zone', latestWeek);
  return ranked.length < MIN_RANKED ? [] : ranked.slice(0, MAX_ZONES);
}

function rainClassOf(rows: readonly QueryRow[], rainClass: string): RainClassFigures {
  const row = rows.find((candidate) => textOf(candidate, 'rain_class') === rainClass);
  const rate = row === undefined ? null : numberOf(row, 'rate');
  return {
    trips: row === undefined ? 0 : wholeOf(row, 'n'),
    days: row === undefined ? 0 : wholeOf(row, 'n_days'),
    rateCents: rate === null ? null : Math.round(rate),
  };
}

function rainOf(db: QueryDb): RainFigures {
  const rows = allRowsOf(
    db,
    `SELECT rain_class, COUNT(*) AS n, COUNT(DISTINCT earnings_date) AS n_days, ${measureExpressionOf('per_hr_on_trip')} AS rate FROM trips WHERE rain_class IS NOT NULL GROUP BY rain_class ORDER BY rain_class`,
  );
  if (rows.length === 0) return { kind: 'no weather' };
  return { kind: 'figures', rain: rainClassOf(rows, 'rain'), dry: rainClassOf(rows, 'dry') };
}

export function recommendationOf(db: QueryDb, forDate: string): Recommendation {
  const record = recordSpanOf(db, forDate);
  const dayOfWeek = weekdayOf(forDate);
  const day = dayStandingOf(db, dayOfWeek);
  return {
    forDate,
    record,
    day,
    // The times of day read trips, so the split needs worked days of that
    // day of the week, with online minutes or without.
    times: timesOfDayOf(
      db,
      isThinCount(day.days + day.daysWithoutMinutes, 'days') ? null : dayOfWeek,
    ),
    zones: zonesOf(db),
    rain: rainOf(db),
  };
}
