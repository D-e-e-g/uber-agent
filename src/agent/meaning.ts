import { DAY_START_MIN, MINUTES_PER_DAY, MINUTES_PER_HOUR } from '../dayBoundary.js';
import { NOT_CAPTURED } from './notCaptured.js';
import { THIN_LIMITS } from './sampleSize.js';
import { DAY_COUNT_COLUMN, RUN_COUNT_COLUMN } from './tables.js';
import { BREAK_GAP_MIN, WAIT_MIN_SQL, WAIT_ROWS_SQL } from './waitRule.js';

// The meaning layer (diagnosis step 6 of 2026-10-27): the contract for his
// words. One declaration per idea, with the words that mean it, one plain
// line, its source clock, its SQL (a view the database creates, or a
// measure written once) and its limits. Both the database (the views) and
// the system prompt (the glossary) are generated from this list, so the
// idea the model is told is the idea the SQL computes, and the same word
// cannot come out as two formulas in one pass ("dead time" counting breaks
// in one query and leaving them out in the next).
//
// Vocabulary
// - entry: one idea. Its name is what the SQL reads (a view, a measure
//   expression, a column, a list of labels) and the glossary line is what
//   the model reads.
// - view: a saved SELECT the model queries like a table. Created after the
//   rows are loaded and before the database is locked, so the model's own
//   CREATE VIEW is still refused.
// - measure: a rate SQLite views cannot hold (a pooled sum over the slice
//   the question picks), written once here and named in the glossary.
// - source clock: the trip list (per run) or Uber's day summary (per day).
//   Two clocks, never mixed: a day's dead_min is online minus active from
//   the day summary; the waits are read from trip times. Close in total,
//   not day by day.
// - his bands: time_of_day by start hour on the 4 AM day (his pick of
//   2026-10-26): morning 4-10, lunch 11-13, afternoon 14-16, dinner 17-20,
//   late 21-3.
// - the guard: one entry per idea, never one per test question; a
//   look-alike that is really different gets its own entry.

/** The filter every per-trip rate shares: a completed run that drove. */
export const COMPLETED_TRIP_SQL = `status = 'completed' AND duration_min > 0`;

/** The clock hour his day turns over on (dayBoundary.ts). */
const DAY_START_HOUR = DAY_START_MIN / MINUTES_PER_HOUR;
/** His "later start": a shift whose first trip began at 2 PM or after. */
export const LATE_START_HOUR = 14;
export const LATE_START_MIN = LATE_START_HOUR * MINUTES_PER_HOUR;
/** The hour as he says it. */
const LATE_START_LABEL = `${String(LATE_START_HOUR - 12)} PM`;
/** The day_shape column, named after the hour so the name follows it. */
export const LATE_START_COLUMN = `started_after_${String(LATE_START_HOUR - 12)}pm`;
const THIN_TRIPS = `thin at ${String(THIN_LIMITS.runs)} or fewer trips`;
const THIN_DAYS = `thin at ${String(THIN_LIMITS.days)} or fewer days`;

export interface TimeOfDayBand {
  readonly name: string;
  /** First and last start hour of the band, inclusive; a band that wraps
   * past midnight has toHour < fromHour. */
  readonly fromHour: number;
  readonly toHour: number;
}

/** His bands, by the clock hour a trip started. */
export const TIME_OF_DAY_BANDS: readonly TimeOfDayBand[] = [
  { name: 'morning', fromHour: DAY_START_HOUR, toHour: 10 },
  { name: 'lunch', fromHour: 11, toHour: 13 },
  { name: 'afternoon', fromHour: 14, toHour: 16 },
  { name: 'dinner', fromHour: 17, toHour: 20 },
  { name: 'late', fromHour: 21, toHour: DAY_START_HOUR - 1 },
];

function bandTestSql(band: TimeOfDayBand): string {
  const { fromHour, toHour } = band;
  if (toHour < fromHour) {
    return `start_hour >= ${String(fromHour)} OR start_hour <= ${String(toHour)}`;
  }
  return `start_hour BETWEEN ${String(fromHour)} AND ${String(toHour)}`;
}

function bandLabel(band: TimeOfDayBand): string {
  return `${band.name} ${String(band.fromHour)}-${String(band.toHour)}`;
}

/** The CASE that labels a run's start hour with his band. */
export const TIME_OF_DAY_SQL = `CASE ${TIME_OF_DAY_BANDS.map(
  (band) => `WHEN ${bandTestSql(band)} THEN '${band.name}'`,
).join(' ')} END`;

/** Minutes after midnight of the EARNINGS date (the 4 AM day): a spillover
 * run at 1 AM reads 1500, after the evening it belongs to. */
export const DAY_CLOCK_MIN_SQL = `start_minute + is_spillover * ${String(MINUTES_PER_DAY)}`;

/** The offer types as the app names them. */
export const TRIP_TYPES: readonly string[] = [
  'EATS Delivery',
  'Shop and pay',
  'Courier',
  'Courier Saver',
  'Order and pay',
];

export type MeaningSource =
  'the trip list' | "Uber's day summary" | 'a rule' | 'the dropoff address';

interface EntryBase {
  readonly name: string;
  /** His words for it. */
  readonly words: readonly string[];
  /** One plain line, written for the model. */
  readonly meaning: string;
  readonly source: MeaningSource;
  /** Grain, thin rule, what is left out. */
  readonly limits: string;
}

export interface ViewEntry extends EntryBase {
  readonly kind: 'view';
  /** The SELECT the view holds. */
  readonly select: string;
  /** The columns the view adds or renames beyond its base table, each with
   * one line; the base columns keep their table's meaning. */
  readonly columns: readonly (readonly [string, string])[];
}

export interface MeasureEntry extends EntryBase {
  readonly kind: 'measure';
  /** The aggregate expression, written once. */
  readonly expression: string;
  /** The view it is taken over. */
  readonly over: string;
}

export interface ColumnEntry extends EntryBase {
  readonly kind: 'column';
  /** `view.column` the idea lives in. */
  readonly column: string;
}

export interface ListEntry extends EntryBase {
  readonly kind: 'list';
  readonly values: readonly string[];
}

export interface NotInDataEntry extends EntryBase {
  readonly kind: 'not-in-data';
}

export type MeaningEntry = ViewEntry | MeasureEntry | ColumnEntry | ListEntry | NotInDataEntry;

const TRIPS_VIEW: ViewEntry = {
  kind: 'view',
  name: 'trips',
  words: ['trip', 'run', 'order', 'delivery'],
  meaning: `one completed trip that drove (${COMPLETED_TRIP_SQL}); every runs column, plus time_of_day`,
  source: 'the trip list',
  select: `SELECT runs.*, ${TIME_OF_DAY_SQL} AS time_of_day FROM runs WHERE ${COMPLETED_TRIP_SQL}`,
  columns: [['time_of_day', 'his band for the start hour (see time_of_day)']],
  limits: `the base of every per-trip figure; cancels are out of it, so count them from runs when asked about cancels; ${THIN_TRIPS} in a slice (COUNT(*) AS ${RUN_COUNT_COLUMN})`,
};

/** Which rate a per-hour question means, in precedence order (his verdict on
 * Q19 of 2026-11-07): the word "online" wins; otherwise a named slice means
 * pay per hour on a trip; only a plain, unsliced "per hour" means online
 * time, and then both rates are given. One declaration, stated in the two
 * rate entries and in the prompt's grain rule, so the glossary and the rule
 * cannot route the same question two ways. */
export const PER_HOUR_ROUTES = [
  'asked per hour "online" (the word said, or real shift $/hr), it is per_hr_online: at day or day-of-week grain, promotions said; with a finer slice named beside it (a window, zone or trip type), online time for that slice was never captured, so the answer is not-in-data with per_hr_on_trip for the slice named as the proxy',
  'asked per hour with a trip type, zone, band, window or payout band named and the word "online" absent ("per hour on Shop and pay trips", "per hour at dinner"), it is per_hr_on_trip for that slice, answered from the trips, never not-in-data: the trust word follows the rows, solid when they are thick',
  'asked a plain per hour with no slice named ("what do I make per hour?"), give per_hr_online and per_hr_on_trip both by name, say what the gap is (a day\'s dead time, dead_min: online with no trip; plus promotions) and what it tells him: chain the next trip before this one ends',
] as const;

/** The routes as the prompt states them, numbered in precedence order. */
export function perHourRoutesTextOf(): string {
  return [
    'Which rate a per-hour question means, in this order:',
    ...PER_HOUR_ROUTES.map((route, index) => `${String(index + 1)}) ${route}`),
  ].join(' ');
}

const PER_HR_ON_TRIP: MeasureEntry = {
  kind: 'measure',
  name: 'per_hr_on_trip',
  words: ['per hour on a trip', 'active $/hr', 'trip pay rate', 'what a trip pays an hour'],
  meaning: `pay for each hour spent on a trip, pooled over the trips of the slice; ${PER_HOUR_ROUTES[1]}`,
  source: 'the trip list',
  expression: 'SUM(total_cents) * 60.0 / SUM(duration_min)',
  over: 'trips',
  limits:
    'any slice (a band, a zone, a type, a payout or mileage band); never AVG of per-trip rates; total_cents includes the tip, so never the bar for an offer (see per_hr_on_trip_no_tip)',
};

/** Trips of about an offer's length: duration within this many minutes of
 * the offer's time, either way (his ruling of 2026-11-08 after the 19 of 20
 * run: an offer is held against every trip and against trips of about its
 * length, both). */
export const LIKE_LENGTH_MINUTES = 5;

const PER_HR_ON_TRIP_NO_TIP: MeasureEntry = {
  kind: 'measure',
  name: 'per_hr_on_trip_no_tip',
  words: ['the offer bar', 'is this offer worth it', 'per hour on a trip before tips'],
  meaning:
    'pay for each hour spent on a trip with the tip left out, pooled over the trips of the slice: the figure an offer (pay shown without the tip) is held against',
  source: 'the trip list',
  expression: 'SUM(total_cents - tip_cents) * 60.0 / SUM(duration_min)',
  over: 'trips',
  limits: `as per_hr_on_trip; the answer names it as pay for each hour on a trip before tips. An offer is held against it over every trip and over the trips of about its length (duration_min within ${String(LIKE_LENGTH_MINUTES)} minutes of the offer's time, either way), both rates named in the answer`,
};

/** A worked day, over the days table: one with online time, or one whose
 * minutes were never captured that has a trip (a week landed from the
 * website with no minutes typed: his word of 2026-11-24). day_rates holds
 * only the first kind, because a rate needs the minutes. */
export const WORKED_DAY_SQL =
  '(online_min > 0 OR (online_min IS NULL AND date IN (SELECT earnings_date FROM trips)))';

const DAY_RATES_VIEW: ViewEntry = {
  kind: 'view',
  name: 'day_rates',
  words: ["a day's numbers", 'a worked day', 'by day of week', 'online time', 'active time'],
  meaning:
    "one earnings day with online time, from Uber's day summary, with its two per-hour-online rates (pooled over days, use the measures below) and, beside its dead_min, that day's waits summed (waits_min), so the two clocks compare over every worked day; a day whose online minutes were never captured (days.online_min NULL) is not here: it has trips and pay but no per-hour-online rate, so a rate from this view rests on the days it counts and on no other; for pay or promotions in all, or a count of every worked day, read days",
  source: "Uber's day summary",
  select:
    'SELECT date, day_of_week, online_min, active_min, dead_min, completed_runs, uber_trip_count, net_fare_cents, tip_cents, other_earnings_cents AS promotions_cents, total_cents, total_cents * 60.0 / online_min AS per_hr_online, (total_cents - other_earnings_cents) * 60.0 / online_min AS per_hr_online_no_promo, COALESCE((SELECT SUM(wait_min) FROM waits WHERE waits.earnings_date = days.date), 0) AS waits_min FROM days WHERE online_min > 0',
  columns: [
    ['promotions_cents', 'promotions and other non-fare pay that day (days.other_earnings_cents)'],
    ['per_hr_online', "that day's pay for each hour online, promotions included"],
    ['per_hr_online_no_promo', "that day's pay for each hour online without promotions"],
    [
      'active_min',
      "Uber's minutes on a trip that day (the day clock); per_hr_on_trip reads the trips' own duration_min instead (the trip clock), so never mix the two",
    ],
    [
      'waits_min',
      "that day's between-trip waits summed (the waits view), 0 on a day with no wait row: the cell the two-clock comparison reads (see dead_min)",
    ],
  ],
  limits: `day or day-of-week grain only: online time exists per day, never per window, zone or type; ${THIN_DAYS} (COUNT(*) AS ${DAY_COUNT_COLUMN}); waits against dead time: see dead_min`,
};

const PER_HR_ONLINE: MeasureEntry = {
  kind: 'measure',
  name: 'per_hr_online',
  words: ['per hour online', 'real shift $/hr', 'hourly', 'what I make an hour'],
  meaning: `pay for each hour online, pooled over the days of the slice, promotions included, and the answer says how much of it came from promotions; ${PER_HOUR_ROUTES[0]}; ${PER_HOUR_ROUTES[2]}`,
  source: "Uber's day summary",
  expression: 'SUM(total_cents) * 60.0 / SUM(online_min)',
  over: 'day_rates',
  limits:
    'day or day-of-week grain only; never AVG(per_hr_online) over days; beside it, SUM(promotions_cents) says what promotions added, and per_hr_online_no_promo leaves them out',
};

const PER_HR_ONLINE_NO_PROMO: MeasureEntry = {
  kind: 'measure',
  name: 'per_hr_online_no_promo',
  words: ['per hour online without promotions', 'base hourly'],
  meaning: 'pay for each hour online with promotions and other non-fare pay left out',
  source: "Uber's day summary",
  expression: 'SUM(total_cents - promotions_cents) * 60.0 / SUM(online_min)',
  over: 'day_rates',
  limits: 'as per_hr_online',
};

const WAITS_VIEW: ViewEntry = {
  kind: 'view',
  name: 'waits',
  words: [
    'wait',
    'wait time',
    'wait after a dropoff',
    'dead time after a trip',
    'dead time between trips',
    'downtime between orders',
    'time between deliveries',
  ],
  meaning: `one wait: a completed trip whose next accepted offer (any run, a cancel included) came the same earnings day at most ${String(BREAK_GAP_MIN)} minutes after it ended; every trips column, plus wait_min, the minutes until that offer, zero when it was accepted before this trip ended`,
  source: 'the trip list',
  select: `SELECT trips.*, ${WAIT_MIN_SQL} AS wait_min FROM trips WHERE ${WAIT_ROWS_SQL}`,
  columns: [['wait_min', `${WAIT_MIN_SQL}: the wait in minutes, never negative`]],
  limits: `left out, and stated when asked about waits: the day's last trips (gap_to_next_min IS NULL) and the breaks (gap_to_next_min > ${String(BREAK_GAP_MIN)}), both counted from trips; a few long waits drag the average, so give median(wait_min) and COUNT(*) AS ${RUN_COUNT_COLUMN} beside AVG(wait_min); not a day's dead_min (waits against dead time: see dead_min)`,
};

/** The two clocks compared over every worked day (his verdict on M5 of
 * 2026-11-07): one statement, quoted by the dead_min entry and the prompt's
 * wait rule, pointed at by day_rates and waits. */
export const TWO_CLOCKS_RULE =
  'asked whether the waits add up to the dead time, compare SUM(waits_min) with SUM(dead_min) over every row of day_rates: every day with online minutes counts, a day with no wait row as zero wait minutes, never dropped by a join; the answer may add that such a day had dead minutes and no wait row';

const DEAD_MIN: ColumnEntry = {
  kind: 'column',
  name: 'dead_min',
  words: ["a day's dead time", 'idle time online', 'time online with no trip'],
  meaning: "minutes online with no trip that day: Uber's online_min minus active_min, per day",
  source: "Uber's day summary",
  column: 'day_rates.dead_min',
  limits: `per day only; where in the day it fell is not captured; a different clock from the waits (trip times): close in total, not day by day, so never add one to the other; ${TWO_CLOCKS_RULE}`,
};

const DAY_SHAPE_VIEW: ViewEntry = {
  kind: 'view',
  name: 'day_shape',
  words: [
    'when I start',
    'a late start',
    'a short day',
    'how long my day runs',
    'an evening shift',
  ],
  meaning: `one earnings day as its trips shape it, on the ${String(DAY_START_HOUR)} AM day clock: first start, last end, hours spanned, evening trips, whether it started at ${LATE_START_LABEL} or later`,
  source: 'the trip list',
  select: `SELECT earnings_date AS date, day_of_week, COUNT(*) AS n_trips, MIN(${DAY_CLOCK_MIN_SQL}) AS first_start_min, MAX(${DAY_CLOCK_MIN_SQL} + duration_min) AS last_end_min, (MAX(${DAY_CLOCK_MIN_SQL} + duration_min) - MIN(${DAY_CLOCK_MIN_SQL})) / 60.0 AS hours_spanned, SUM(time_of_day IN ('dinner', 'late')) AS evening_trips, CASE WHEN MIN(${DAY_CLOCK_MIN_SQL}) >= ${String(LATE_START_MIN)} THEN 1 ELSE 0 END AS ${LATE_START_COLUMN} FROM trips GROUP BY earnings_date`,
  columns: [
    ['n_trips', 'completed trips that day'],
    [
      'first_start_min',
      'minutes after midnight of the earnings date when the first trip started (a 1 AM spillover reads 1500)',
    ],
    ['last_end_min', 'minutes after midnight of the earnings date when the last trip ended'],
    ['hours_spanned', 'first start to last end, in hours'],
    ['evening_trips', 'trips in the dinner and late bands'],
    [LATE_START_COLUMN, `1 when the first trip started at ${LATE_START_LABEL} or later`],
  ],
  limits: `shaped by trips, not by log-on time (not captured); join day_rates ON date for the day's per-hour-online rate; ${THIN_DAYS} (COUNT(*) AS ${DAY_COUNT_COLUMN})`,
};

const TIME_OF_DAY_LIST: ListEntry = {
  kind: 'list',
  name: 'time_of_day',
  words: ['morning', 'lunch', 'afternoon', 'dinner', 'evening', 'late', 'at night'],
  meaning: `his bands, by the clock hour a trip started: ${TIME_OF_DAY_BANDS.map(bandLabel).join(', ')}; "evening" is dinner and late together`,
  source: 'a rule',
  values: TIME_OF_DAY_BANDS.map((band) => band.name),
  limits:
    "a column of trips, waits and the views over them; filter with time_of_day = 'dinner' (single quotes), never with hour windows of your own",
};

const TRIP_TYPES_LIST: ListEntry = {
  kind: 'list',
  name: 'type',
  words: ['Eats', 'food', 'shop', 'Shop and pay', 'courier', 'order and pay'],
  meaning: `the offer type as the app names it: 'EATS Delivery' (Eats, food), 'Shop and pay' (shop), 'Courier', 'Courier Saver', 'Order and pay'`,
  source: 'the trip list',
  values: TRIP_TYPES,
  limits: 'a column of runs and trips; the exact text, single-quoted',
};

const PROMOTIONS: ColumnEntry = {
  kind: 'column',
  name: 'promotions_cents',
  words: ['promotions', 'bonuses', 'quests', 'boosts paid as promotions', 'non-fare pay'],
  meaning:
    'promotions and other non-fare pay, per day (days.other_earnings_cents; weeks carry the same with lagged adjustments)',
  source: "Uber's day summary",
  column: 'day_rates.promotions_cents',
  limits:
    "per day only: no trip carries its share (but for a rare adjustment printed on a trip's own card, which is in that trip's total_cents too), so it is in per_hr_online and never in per_hr_on_trip; not the surge split (not captured); for promotions in all read SUM(other_earnings_cents) FROM days, which holds the days with no online minutes that day_rates leaves out",
};

const ZONES: ColumnEntry = {
  kind: 'column',
  name: 'dropoff_zone',
  words: [
    'zone',
    'area',
    'neighborhood',
    'where I drop off',
    'a good place to drop off',
    'the zone names',
  ],
  meaning:
    'where a trip ENDED, one name per locality the app printed, with zone_quality saying how fine it is: neighborhood (a named neighborhood or town the driver has delivered to before), borough-wide (Brooklyn, Queens, the Bronx, Staten Island: as coarse as a whole borough), ambiguous (NYC, borough unknown: the app named no borough), unverified (a locality never seen before; reported, never recommended)',
  source: 'the dropoff address',
  column: 'trips.dropoff_zone',
  limits: `always say the quality when zones are compared; NULL is a dropoff the app did not print, a group of its own; ${THIN_TRIPS}; whether a zone is a good place to drop off is first the wait after a dropoff there (the waits view by dropoff_zone: count, median, average), since the offer already shows the trip's own pay and time, with per_hr_on_trip_no_tip for trips ending there beside it`,
};

/** Generated from the one not-captured list, so the glossary and the
 * prompt's rule name the same measurements by the same ids. */
const NOT_IN_DATA: NotInDataEntry = {
  kind: 'not-in-data',
  name: 'not captured',
  words: NOT_CAPTURED.flatMap((measurement) => measurement.words),
  meaning: `never captured: ${NOT_CAPTURED.map((measurement) => `${measurement.name} (missing: ${measurement.id})`).join('; ')}`,
  source: 'a rule',
  limits:
    'set missing to the id (the trust word then reads not-in-data); the answer names the measurement first; a proxy may follow, named as a proxy; promotions are not surge',
};

/** Every entry, in glossary order: the trip clock first (trips, its rate,
 * the waits), then the day clock (day_rates, which reads the waits, its
 * rates, dead_min), then the lists, then what is not in the data. */
export const MEANING_ENTRIES: readonly MeaningEntry[] = [
  TRIPS_VIEW,
  PER_HR_ON_TRIP,
  PER_HR_ON_TRIP_NO_TIP,
  WAITS_VIEW,
  DAY_RATES_VIEW,
  PER_HR_ONLINE,
  PER_HR_ONLINE_NO_PROMO,
  DEAD_MIN,
  DAY_SHAPE_VIEW,
  TIME_OF_DAY_LIST,
  TRIP_TYPES_LIST,
  PROMOTIONS,
  ZONES,
  NOT_IN_DATA,
];

/** The views, in creation order (waits reads trips; day_rates reads waits;
 * day_shape reads trips). */
export const MEANING_VIEWS: readonly ViewEntry[] = MEANING_ENTRIES.filter(
  (entry): entry is ViewEntry => entry.kind === 'view',
);

/** A measure's expression by name, for code that computes the rate the
 * glossary names (the weekly summary): read from the list, never retyped. */
export function measureExpressionOf(name: string): string {
  const entry = MEANING_ENTRIES.find(
    (candidate): candidate is MeasureEntry =>
      candidate.kind === 'measure' && candidate.name === name,
  );
  if (entry === undefined) throw new Error(`no measure named ${name}`);
  return entry.expression;
}

export function viewDdlOf(view: ViewEntry): string {
  return `CREATE VIEW ${view.name} AS ${view.select}`;
}

function sqlOf(entry: MeaningEntry): string | null {
  switch (entry.kind) {
    case 'view':
      return `a view: ${entry.select}`;
    case 'measure':
      return `${entry.name} := ${entry.expression} FROM ${entry.over}`;
    case 'column':
      return `the column ${entry.column}`;
    case 'list':
      return `the labels ${entry.values.map((value) => `'${value}'`).join(', ')}`;
    case 'not-in-data':
      return null;
  }
}

function entryTextOf(entry: MeaningEntry): string {
  const sql = sqlOf(entry);
  const lines = [
    `${entry.name} (${entry.kind}) - his words: ${entry.words.join(', ')}`,
    `  ${entry.meaning}. Source: ${entry.source}.`,
    ...(sql === null ? [] : [`  SQL: ${sql}`]),
    ...(entry.kind === 'view'
      ? entry.columns.map(([column, meaning]) => `  ${column} - ${meaning}`)
      : []),
    `  Limits: ${entry.limits}.`,
  ];
  return lines.join('\n');
}

/** The glossary section of the system prompt, generated from the entries
 * the database creates its views from. */
export function glossaryTextOf(entries: readonly MeaningEntry[]): string {
  return [
    'Meaning (one entry per idea; when his words name one, read its view or measure, not the raw tables, so the same word always means the same SQL):',
    ...entries.map(entryTextOf),
  ].join('\n\n');
}
