import { measureExpressionOf, TIME_OF_DAY_BANDS } from '../agent/meaning.js';
import type { QueryDb } from '../agent/queryDb.js';
import { isThinCount } from '../agent/sampleSize.js';
import { allRowsOf, dateLiteral, numberOf, textOf, wholeOf } from '../summary/read.js';
import { TREND_WEEKS, weekStartsOf } from '../summary/weekFacts.js';

// The times of day of the recommendation (M7): his five bands by pay for
// each hour on a trip, over the day of the week he asks about.
//
// - scope: that day of the week when it can be rated, every day when it
//   cannot (a day of the week with too few days has too few trips to split
//   five ways).
// - driven now (his addition of 2026-11-23: "i work mornings evry day now
//   and no more nights"): a time of day with more than the thin limit of
//   trips in the last TREND_WEEKS worked weeks on record. Only those are
//   ranked; the others are left out, however well they paid, and said in
//   one line with the trips they did have in those weeks.
// - too few: a time he drives now with too few trips in the scope to rate.
// - no pick (his call 7): the ranking is printed, no time is named as the
//   one to take. Checking a pick against later weeks comes when the record
//   has the weeks for it.
// - the wait beside a time is the median of the waits view (waitRule.ts):
//   a few long waits drag an average. It is said with its count, and not
//   at all when the waits are too few (meaning.ts: the waits' limits).

export type TimesScope = 'day of week' | 'all days';

export interface TimeFigures {
  /** The band's name (meaning.ts). */
  readonly name: string;
  readonly trips: number;
  /** Its trips in the last worked weeks, over every day. */
  readonly recentTrips: number;
  /** Cents for each hour on a trip; null with no time on a trip. */
  readonly rateCents: number | null;
  /** The waits after a trip that started in the band. */
  readonly waits: number;
  /** Null when there is no wait to read. */
  readonly medianWaitMin: number | null;
}

export interface TimesOfDay {
  readonly scope: TimesScope;
  /** Driven now and thick in the scope, best rate first. */
  readonly ranked: readonly TimeFigures[];
  /** Driven now, too few trips in the scope to rate. */
  readonly tooFew: readonly TimeFigures[];
  /** Too few trips in the last worked weeks to count as driven now, with
   * a trip in the scope; in the order of the day. */
  readonly leftOut: readonly TimeFigures[];
  /** How many worked weeks "now" reads. */
  readonly recentWeeks: number;
}

function medianOf(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

/** The waits of each band in the scope, shortest first. */
function waitsByBand(db: QueryDb, where: string): ReadonlyMap<string, readonly number[]> {
  const rows = allRowsOf(
    db,
    `SELECT time_of_day AS name, wait_min FROM waits WHERE ${where} ORDER BY name, wait_min`,
  );
  return rows.reduce((byBand, row) => {
    const name = textOf(row, 'name') ?? '';
    return new Map(byBand).set(name, [...(byBand.get(name) ?? []), wholeOf(row, 'wait_min')]);
  }, new Map<string, readonly number[]>());
}

/** The bands of the scope with a trip, best rate first. */
function figuresIn(
  db: QueryDb,
  where: string,
  recent: ReadonlyMap<string, number>,
): readonly TimeFigures[] {
  const waits = waitsByBand(db, where);
  return allRowsOf(
    db,
    `SELECT time_of_day AS name, COUNT(*) AS n, ${measureExpressionOf('per_hr_on_trip')} AS rate FROM trips WHERE ${where} GROUP BY time_of_day ORDER BY rate DESC, n DESC, name ASC`,
  ).map((row): TimeFigures => {
    const name = textOf(row, 'name') ?? '';
    const rate = numberOf(row, 'rate');
    const bandWaits = waits.get(name) ?? [];
    return {
      name,
      trips: wholeOf(row, 'n'),
      recentTrips: recent.get(name) ?? 0,
      rateCents: rate === null ? null : Math.round(rate),
      waits: bandWaits.length,
      medianWaitMin: medianOf(bandWaits),
    };
  });
}

/** Each band's trips in the last worked weeks on record, over every day. */
function recentTripsOf(
  db: QueryDb,
  recentWeekStarts: readonly string[],
): ReadonlyMap<string, number> {
  const [from] = recentWeekStarts;
  if (from === undefined) return new Map();
  const rows = allRowsOf(
    db,
    `SELECT time_of_day AS name, COUNT(*) AS n FROM trips WHERE earnings_date >= ${dateLiteral(from)} GROUP BY time_of_day ORDER BY name`,
  );
  return new Map(rows.map((row) => [textOf(row, 'name') ?? '', wholeOf(row, 'n')]));
}

const DAYS_OF_WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** The times of day over one day of the week, or over every day when
 * `dayOfWeek` is null. */
export function timesOfDayOf(db: QueryDb, dayOfWeek: string | null): TimesOfDay {
  if (dayOfWeek !== null && !DAYS_OF_WEEK.includes(dayOfWeek)) {
    throw new Error(`not a day of the week: ${JSON.stringify(dayOfWeek)}`);
  }
  const recentWeekStarts = weekStartsOf(db).slice(-TREND_WEEKS);
  const figures = figuresIn(
    db,
    dayOfWeek === null ? '1 = 1' : `day_of_week = '${dayOfWeek}'`,
    recentTripsOf(db, recentWeekStarts),
  );
  const isDrivenNow = (time: TimeFigures): boolean => !isThinCount(time.recentTrips, 'runs');
  const isThick = (time: TimeFigures): boolean =>
    !isThinCount(time.trips, 'runs') && time.rateCents !== null;
  const now = figures.filter(isDrivenNow);
  return {
    scope: dayOfWeek === null ? 'all days' : 'day of week',
    ranked: now.filter(isThick),
    tooFew: now.filter((time) => !isThick(time)),
    leftOut: TIME_OF_DAY_BANDS.flatMap((band) =>
      figures.filter((time) => time.name === band.name && !isDrivenNow(time)),
    ),
    recentWeeks: recentWeekStarts.length,
  };
}
