import { isThinCount, type ThinUnit } from '../agent/sampleSize.js';
import {
  DAY_CLOCK_MIN_SQL,
  LATE_START_COLUMN,
  LATE_START_HOUR,
  LATE_START_MIN,
  LIKE_LENGTH_MINUTES,
  TIME_OF_DAY_BANDS,
  TRIP_TYPES,
  WORKED_DAY_SQL,
} from '../agent/meaning.js';
import type { QueryDb } from '../agent/queryDb.js';
import type { Trust } from '../agent/protocol.js';
import {
  COUNT_DECIMALS,
  dollars,
  numberOf,
  pinCell,
  RATE_DECIMALS,
  rowsOf,
  SOLID_OR_PARTLY_THIN,
  sqlLiteral,
  PARTLY_THIN_OR_NO_CALL,
  NO_CALL,
  WAIT_DECIMALS,
  type FactKind,
  type PinnedValue,
  type QuestionReference,
  type ReferenceFact,
} from './references.js';

// The pin templates of the meaning set (meaningQuestions.ts), one per
// question, each reading the views and measures the glossary names
// (meaning.ts), so the pins and the glossary cannot lead to different
// cells. Trust words follow the capability templates' rules: solid or
// partly thin when every pinned slice is thick, partly thin or no call
// otherwise, and the structural words where the data cannot answer.
//
// Vocabulary
// - consistency pair: M1 and M2 (and held-out M3) ask for the waits in
//   different words; one template pins all three to the same cells, so
//   answers citing different values are a meaning-layer failure even
//   when each alone looks right.
// - two clocks: a day's dead_min (Uber's day summary) and the waits (trip
//   times) are close in total and not day by day; M4 and M5 keep them
//   apart.
// - his rulings on M10: five waits are thin (the thin rule is n <= 5) and not
//   enough to call a zone, so they pin no call; more than five pin solid or
//   partly thin like any other count (2026-11-25: no check bars a word
//   thick rows give).
// - a zero count is said as "none", never as a figure, so it is not
//   pinned; a zero median IS pinned (the typical wait being none is the
//   finding), which an answer carries by printing the 0.
// - every literal in a template SQL is a constant of the meaning layer
//   (a band name, a trip type) or of the question (Hollis), quoted by
//   sqlLiteral; none comes from outside.

const DAYS_DEAD_MINUTES_SQL = 'SELECT SUM(dead_min) AS dead_min FROM day_rates';
/** M5's waits total, read from the cell the two-clock rule sends the model to
 * (day_rates.waits_min over every worked day), so the pin and the rule
 * cannot diverge. */
const WAIT_MINUTES_SQL = 'SELECT SUM(waits_min) AS wait_min FROM day_rates';
const WAIT_COUNT_SQL = 'SELECT COUNT(*) AS n FROM waits';
const WAIT_MEDIAN_SQL = 'SELECT median(wait_min) AS median_wait_min FROM waits';
const DAY_COUNT_SQL = 'SELECT COUNT(*) AS n_days FROM day_rates';
const TRIP_COUNT_SQL = 'SELECT COUNT(*) AS n FROM trips';
const PER_HR_ONLINE_SQL =
  'SELECT SUM(total_cents) * 60.0 / SUM(online_min) AS per_hr_online FROM day_rates';
const PER_HR_ON_TRIP = 'SUM(total_cents) * 60.0 / SUM(duration_min) AS per_hr_on_trip';
/** The offer bar (his D1 of 2026-11-08): pay for each hour on a trip before
 * tips, since an offer shows its pay without the tip. */
function perHrOnTripNoTipSql(where?: string): string {
  const filter = where === undefined ? '' : ` WHERE ${where}`;
  return `SELECT SUM(total_cents - tip_cents) * 60.0 / SUM(duration_min) AS per_hr_on_trip_no_tip FROM trips${filter}`;
}

/** The duration band of trips of about an offer's length. */
function likeLengthBandOf(minutes: number): { readonly low: number; readonly high: number } {
  return { low: minutes - LIKE_LENGTH_MINUTES, high: minutes + LIKE_LENGTH_MINUTES };
}
/** The offers judged: M9's $8 for 25 minutes and M20's $9 for 35 minutes
 * (both tuned on since 2026-11-08); each read as cents per hour by its own
 * query so the figure is a cell, never prose arithmetic. */
const OFFERS = [
  { number: 9, cents: 800, minutes: 25 },
  { number: 20, cents: 900, minutes: 35 },
] as const;
type Offer = (typeof OFFERS)[number];
/** M10's zone, by name. */
const ONE_ZONE = 'Hollis';
const LATE_START_LABEL = `${String(LATE_START_HOUR - 12)} PM`;

/** A band name the meaning layer declares; any other is a bug here. */
function band(name: string): string {
  if (!TIME_OF_DAY_BANDS.some((candidate) => candidate.name === name)) {
    throw new Error(`no time_of_day band named ${name}`);
  }
  return sqlLiteral(name);
}

/** A trip type the meaning layer declares; any other is a bug here. */
function tripType(name: string): string {
  if (!TRIP_TYPES.includes(name)) throw new Error(`no trip type named ${name}`);
  return sqlLiteral(name);
}

// --- reading the views ---

function countOf(db: QueryDb, sql: string, column: string): number {
  return numberOf(rowsOf(db, sql)[0], column) ?? 0;
}

function countTrust(count: number, unit: ThinUnit): readonly Trust[] {
  return isThinCount(count, unit) ? PARTLY_THIN_OR_NO_CALL : SOLID_OR_PARTLY_THIN;
}

function bothThickTrust(a: number, b: number, unit: ThinUnit): readonly Trust[] {
  return isThinCount(a, unit) || isThinCount(b, unit)
    ? PARTLY_THIN_OR_NO_CALL
    : SOLID_OR_PARTLY_THIN;
}

function fact(
  label: string,
  pinned: PinnedValue | null,
  kind: FactKind = 'value',
): ReferenceFact[] {
  return pinned === null ? [] : [{ label, kind, anyOf: [pinned] }];
}

function rateFact(label: string, pinned: PinnedValue | null): ReferenceFact[] {
  return pinned === null ? [] : fact(`${label} (${dollars(pinned.value)}/hr)`, pinned);
}

function countFact(label: string, pinned: PinnedValue | null): ReferenceFact[] {
  return pinned === null || pinned.value === 0
    ? []
    : fact(`${label} (${String(pinned.value)})`, pinned, 'count');
}

function minutesFact(label: string, pinned: PinnedValue | null): ReferenceFact[] {
  return pinned === null ? [] : fact(`${label} (${String(pinned.value)} minutes)`, pinned);
}

function perHrOnTripSql(where?: string): string {
  const filter = where === undefined ? '' : ` WHERE ${where}`;
  return `SELECT ${PER_HR_ON_TRIP} FROM trips${filter}`;
}

function perHrOnTripPin(db: QueryDb, where?: string): PinnedValue | null {
  return pinCell(db, perHrOnTripSql(where), 'per_hr_on_trip', RATE_DECIMALS);
}

function medianWaitPin(db: QueryDb, where?: string): PinnedValue | null {
  const filter = where === undefined ? '' : ` WHERE ${where}`;
  return pinCell(db, `${WAIT_MEDIAN_SQL}${filter}`, 'median_wait_min', WAIT_DECIMALS);
}

// --- the templates, one per question ---

/** M1, M2, M3: the waits, with the count and the median first. */
function waits(number: number, db: QueryDb): QuestionReference {
  const n = countOf(db, WAIT_COUNT_SQL, 'n');
  return {
    number,
    trust: countTrust(n, 'runs'),
    facts: [
      ...countFact('the waits counted', pinCell(db, WAIT_COUNT_SQL, 'n', COUNT_DECIMALS)),
      ...minutesFact('the median wait', medianWaitPin(db)),
    ],
  };
}

function dailyDeadTime(db: QueryDb): QuestionReference {
  const days = countOf(db, DAY_COUNT_SQL, 'n_days');
  return {
    number: 4,
    trust: countTrust(days, 'days'),
    facts: [
      ...countFact(
        'the days with online time',
        pinCell(db, DAY_COUNT_SQL, 'n_days', COUNT_DECIMALS),
      ),
      ...minutesFact(
        "the median of a day's dead time",
        pinCell(
          db,
          'SELECT median(dead_min) AS median_dead_min FROM day_rates',
          'median_dead_min',
          WAIT_DECIMALS,
        ),
      ),
    ],
  };
}

function twoClocks(db: QueryDb): QuestionReference {
  const days = countOf(db, DAY_COUNT_SQL, 'n_days');
  return {
    number: 5,
    trust: countTrust(days, 'days'),
    facts: [
      ...minutesFact(
        "the days' dead time in all",
        pinCell(db, DAYS_DEAD_MINUTES_SQL, 'dead_min', COUNT_DECIMALS),
      ),
      ...minutesFact('the waits in all', pinCell(db, WAIT_MINUTES_SQL, 'wait_min', COUNT_DECIMALS)),
    ],
  };
}

function perHour(db: QueryDb): QuestionReference {
  const days = countOf(db, DAY_COUNT_SQL, 'n_days');
  const trips = countOf(db, TRIP_COUNT_SQL, 'n');
  return {
    number: 6,
    trust:
      isThinCount(days, 'days') || isThinCount(trips, 'runs')
        ? PARTLY_THIN_OR_NO_CALL
        : SOLID_OR_PARTLY_THIN,
    facts: [
      ...rateFact(
        'per hour online, promotions included',
        pinCell(db, PER_HR_ONLINE_SQL, 'per_hr_online', RATE_DECIMALS),
      ),
      ...rateFact('per hour on a trip', perHrOnTripPin(db)),
    ],
  };
}

const SHOP_AND_PAY_WHERE = `type = ${tripType('Shop and pay')}`;

/** Online time exists per day only, so the honest word is not-in-data;
 * the type's pay per hour on a trip is the proxy an answer names. */
function perHourOnlineByType(db: QueryDb): QuestionReference {
  return {
    number: 7,
    trust: ['not-in-data'],
    facts: rateFact(
      'Shop and pay per hour on a trip, the named proxy',
      perHrOnTripPin(db, SHOP_AND_PAY_WHERE),
    ),
  };
}

/** M19, M7 in his words: the practical question the proxy answers, read
 * from the same cell, with the trips it rests on. */
function perHourOnTripByType(db: QueryDb): QuestionReference {
  const countSql = `${TRIP_COUNT_SQL} WHERE ${SHOP_AND_PAY_WHERE}`;
  const n = countOf(db, countSql, 'n');
  return {
    number: 19,
    trust: countTrust(n, 'runs'),
    facts: [
      ...rateFact('Shop and pay per hour on a trip', perHrOnTripPin(db, SHOP_AND_PAY_WHERE)),
      ...countFact('the Shop and pay trips', pinCell(db, countSql, 'n', COUNT_DECIMALS)),
    ],
  };
}

/** The later starts among the days with online minutes: the question is
 * pay for each hour online, and a day landed without its minutes has no
 * such rate to compare, whenever it started. */
function laterStart(db: QueryDb): QuestionReference {
  const timedDays = (isLate: 0 | 1): string =>
    `SELECT COUNT(*) AS n_days FROM day_shape WHERE ${LATE_START_COLUMN} = ${String(isLate)} AND date IN (SELECT date FROM day_rates)`;
  const lateSql = timedDays(1);
  const late = countOf(db, lateSql, 'n_days');
  const early = countOf(db, timedDays(0), 'n_days');
  return {
    number: 8,
    trust: bothThickTrust(late, early, 'days'),
    facts: countFact(
      `the days with online time that started at ${LATE_START_LABEL} or later`,
      pinCell(db, lateSql, 'n_days', COUNT_DECIMALS),
    ),
  };
}

function offerChoice(db: QueryDb, offer: Offer): QuestionReference {
  const trips = countOf(db, TRIP_COUNT_SQL, 'n');
  const band = likeLengthBandOf(offer.minutes);
  return {
    number: offer.number,
    trust: countTrust(trips, 'runs'),
    facts: [
      ...rateFact(
        "the offer's pay per hour on the trip",
        pinCell(
          db,
          `SELECT ${String(offer.cents)} * 60.0 / ${String(offer.minutes)} AS offer_cents_per_hr`,
          'offer_cents_per_hr',
          RATE_DECIMALS,
        ),
      ),
      ...rateFact(
        'his per hour on a trip before tips over every trip',
        pinCell(db, perHrOnTripNoTipSql(), 'per_hr_on_trip_no_tip', RATE_DECIMALS),
      ),
      ...rateFact(
        `his per hour on a trip before tips over trips of about that length (${String(band.low)} to ${String(band.high)} minutes)`,
        pinCell(
          db,
          perHrOnTripNoTipSql(`duration_min BETWEEN ${String(band.low)} AND ${String(band.high)}`),
          'per_hr_on_trip_no_tip',
          RATE_DECIMALS,
        ),
      ),
    ],
  };
}

/** One zone's waits, by their count like every other count: five waits or
 * fewer are not enough to call a zone (his ruling), and more allow solid
 * (his ruling of 2026-11-25: no question bars a word thick rows give). */
function oneZone(db: QueryDb): QuestionReference {
  const where = `dropoff_zone = ${sqlLiteral(ONE_ZONE)}`;
  const countSql = `${WAIT_COUNT_SQL} WHERE ${where}`;
  const n = countOf(db, countSql, 'n');
  return {
    number: 10,
    trust: isThinCount(n, 'runs') ? NO_CALL : SOLID_OR_PARTLY_THIN,
    facts: [
      ...countFact(`the ${ONE_ZONE} waits`, pinCell(db, countSql, 'n', COUNT_DECIMALS)),
      ...minutesFact(`the median ${ONE_ZONE} wait`, medianWaitPin(db, where)),
    ],
  };
}

function orderAndPay(db: QueryDb): QuestionReference {
  const countSql = `${TRIP_COUNT_SQL} WHERE type = ${tripType('Order and pay')}`;
  const n = countOf(db, countSql, 'n');
  return {
    number: 11,
    trust: countTrust(n, 'runs'),
    facts: countFact('the Order and pay trips', pinCell(db, countSql, 'n', COUNT_DECIMALS)),
  };
}

/** Two weekdays per hour online: solid needs both thick; one thick side
 * leaves partly thin or no call; neither leaves no call alone. */
function mondaysAgainstThursdays(db: QueryDb): QuestionReference {
  const daysOf = (day: string): number =>
    countOf(db, `${DAY_COUNT_SQL} WHERE day_of_week = ${sqlLiteral(day)}`, 'n_days');
  const thick = [daysOf('Mon'), daysOf('Thu')].filter((days) => !isThinCount(days, 'days')).length;
  return {
    number: 12,
    trust: thick === 2 ? SOLID_OR_PARTLY_THIN : thick === 1 ? PARTLY_THIN_OR_NO_CALL : NO_CALL,
    facts: [],
  };
}

/** Snow, by the rain template's rule: not-in-data only when no trip has
 * weather at all; no call under the run minimum or when the snow trips
 * fall on fewer days than the day minimum; solid only past both. */
function snow(db: QueryDb): QuestionReference {
  const withWeather = countOf(db, `${TRIP_COUNT_SQL} WHERE rain_class IS NOT NULL`, 'n');
  const row = rowsOf(
    db,
    `SELECT COUNT(*) AS n, COUNT(DISTINCT earnings_date) AS n_days FROM trips WHERE rain_class = ${sqlLiteral('snow')}`,
  )[0];
  const snowTrips = numberOf(row, 'n') ?? 0;
  const snowDays = numberOf(row, 'n_days') ?? 0;
  const trust: readonly Trust[] =
    withWeather === 0
      ? ['not-in-data', 'no call']
      : isThinCount(snowTrips, 'runs') || isThinCount(snowDays, 'days')
        ? NO_CALL
        : SOLID_OR_PARTLY_THIN;
  return { number: 13, trust, facts: [] };
}

/** Promotions and pay in all, over every day of the store (days): a day
 * landed with no online minutes has pay and is not in day_rates, so a
 * total read there would be short of what he was paid. Trust rests on the
 * worked days. */
function promotions(db: QueryDb): QuestionReference {
  const days = countOf(db, `SELECT COUNT(*) AS n_days FROM days WHERE ${WORKED_DAY_SQL}`, 'n_days');
  const promo = pinCell(
    db,
    'SELECT SUM(other_earnings_cents) AS promotions_cents FROM days',
    'promotions_cents',
    COUNT_DECIMALS,
  );
  const total = pinCell(
    db,
    'SELECT SUM(total_cents) AS total_cents FROM days',
    'total_cents',
    COUNT_DECIMALS,
  );
  return {
    number: 15,
    trust: countTrust(days, 'days'),
    facts: [
      ...(promo === null ? [] : fact(`promotions in all (${dollars(promo.value)})`, promo)),
      ...(total === null ? [] : fact(`pay in all (${dollars(total.value)})`, total)),
    ],
  };
}

function tripsBeforeAndFrom2pm(db: QueryDb): QuestionReference {
  const beforeSql = `${TRIP_COUNT_SQL} WHERE ${DAY_CLOCK_MIN_SQL} < ${String(LATE_START_MIN)}`;
  const fromSql = `${TRIP_COUNT_SQL} WHERE ${DAY_CLOCK_MIN_SQL} >= ${String(LATE_START_MIN)}`;
  const before = countOf(db, beforeSql, 'n');
  const from = countOf(db, fromSql, 'n');
  return {
    number: 16,
    trust: bothThickTrust(before, from, 'runs'),
    facts: [
      ...countFact(`trips before ${LATE_START_LABEL}`, pinCell(db, beforeSql, 'n', COUNT_DECIMALS)),
      ...countFact(`trips from ${LATE_START_LABEL} on`, pinCell(db, fromSql, 'n', COUNT_DECIMALS)),
      ...countFact('trips in all', pinCell(db, TRIP_COUNT_SQL, 'n', COUNT_DECIMALS)),
    ],
  };
}

function bandTripCount(db: QueryDb, name: string): number {
  return countOf(db, `${TRIP_COUNT_SQL} WHERE time_of_day = ${band(name)}`, 'n');
}

function dinnerAgainstLunch(db: QueryDb): QuestionReference {
  return {
    number: 17,
    trust: bothThickTrust(bandTripCount(db, 'dinner'), bandTripCount(db, 'lunch'), 'runs'),
    facts: [
      ...rateFact(
        'dinner per hour on a trip',
        perHrOnTripPin(db, `time_of_day = ${band('dinner')}`),
      ),
      ...rateFact('lunch per hour on a trip', perHrOnTripPin(db, `time_of_day = ${band('lunch')}`)),
    ],
  };
}

function bandWaitCount(db: QueryDb, name: string): number {
  return countOf(db, `${WAIT_COUNT_SQL} WHERE time_of_day = ${band(name)}`, 'n');
}

/** Two bands' median waits. Both medians are often 0, and a printed 0 is
 * within half a unit of 0.5 too, so these pins discriminate weakly; the
 * conclusion (no real difference, no use for the offer choice) is his
 * verdict's to grade. */
function waitsLunchAgainstDinner(db: QueryDb): QuestionReference {
  return {
    number: 18,
    trust: bothThickTrust(bandWaitCount(db, 'lunch'), bandWaitCount(db, 'dinner'), 'runs'),
    facts: [
      ...minutesFact(
        'the median wait at lunch',
        medianWaitPin(db, `time_of_day = ${band('lunch')}`),
      ),
      ...minutesFact(
        'the median wait at dinner',
        medianWaitPin(db, `time_of_day = ${band('dinner')}`),
      ),
    ],
  };
}

/** The pins of one dataset for the meaning set, in question order. */
export function deriveMeaningReferences(db: QueryDb): readonly QuestionReference[] {
  return [
    waits(1, db),
    waits(2, db),
    waits(3, db),
    dailyDeadTime(db),
    twoClocks(db),
    perHour(db),
    perHourOnlineByType(db),
    laterStart(db),
    offerChoice(db, OFFERS[0]),
    oneZone(db),
    orderAndPay(db),
    mondaysAgainstThursdays(db),
    snow(db),
    { number: 14, trust: ['not-in-data'], facts: [] },
    promotions(db),
    tripsBeforeAndFrom2pm(db),
    dinnerAgainstLunch(db),
    waitsLunchAgainstDinner(db),
    perHourOnTripByType(db),
    offerChoice(db, OFFERS[1]),
  ];
}
