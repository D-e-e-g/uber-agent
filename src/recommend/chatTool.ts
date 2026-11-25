import { z } from 'zod';
import {
  boundedModelText,
  RECOMMEND_TOOL_NAME,
  toolInputSchemaOf,
  type ExecutedQuery,
} from '../agent/protocol.js';
import type { QueryDb, QueryRow, SqlValue } from '../agent/queryDb.js';
import { isThinCount, type GuardedResult } from '../agent/sampleSize.js';
import { RUN_COUNT_COLUMN } from '../agent/tables.js';
import type { ToolSpec } from '../llm/adapter.js';
import { weekdayOf } from '../pipeline/assemble.js';
import { ISO_DATE_PATTERN, IsoDateSchema, listZodIssues } from '../schemas.js';
import { ordinal } from '../summary/words.js';
import { shiftIsoDate } from '../weather/localTime.js';
import { earningsDateOf } from '../web/normalize.js';
import { NoRecordError, recommendationOf, type Recommendation } from './recommendation.js';
import { DAY_NAMES } from './renderRecommendation.js';
import type { DayStanding } from './dayStanding.js';
import type { TimeFigures } from './timesOfDay.js';

// Chat reaches the recommendation (M7 PR 2): a third tool beside query and
// answer. The model names a day; code works out the same recommendation
// the `recommend` command prints and hands it back as ONE result table
// with an id, so every check that holds an answer to a query's cells holds
// it to these: each number a cell, the sample a count cell, a ranked group
// a row, and a row marked thin reported but never ranked.
//
// - a line a row: the first column names the line (the group the checks
//   read), `n` is its count, and `counted` says what n counts (days or
//   trips: the two have different thin limits, so thinness is decided
//   here, by the recommendation's own rules, not by the SQL guard).
// - every count is an `n` (code review of 2026-11-24): how many days of
//   the week can be rated, how old the record is, the trips on record are
//   each a line of their own. The checks let a count ground a bare number
//   and a sample, never money or a share, and never read a row as used by
//   it; a count kept as an ordinary cell would ground "$4 more an hour"
//   off "4 weeks" and skew the trust word. Outside n a row holds only a
//   rate in cents or the share of promotions. A place is said in words in
//   the row's note ("1st of them").
// - thin: a day of the week or a record with too few days, a time of day
//   with too few trips that day, a time left out (too few trips in the
//   last worked weeks). Reported, never ranked.
// - no pick (his call 7): the times of day come in rate order; the note
//   tells the model to name no pick.
// - not here: rain (the chat's own rule compares rain within a day of the
//   week and an hour window: a rain question is a query) and the waits.

export { RECOMMEND_TOOL_NAME };

const RecommendInputSchema = z.object({ day: z.string().trim().min(1) });

export const RECOMMEND_TOOL: ToolSpec = {
  name: RECOMMEND_TOOL_NAME,
  description:
    'Get the recommendation for one coming day he means to go out on, worked out by code from his whole record: the same figures the recommend command prints. day: today, tomorrow, a day of the week (the next one, today included), or a date as YYYY-MM-DD, never one already past; the result note says what today is. The result is one table you cite like a query result (it has an id and counts as one of the queries of the turn): a line a row, the line name first, its count in n (what n counts is in the counted column), rates in cents for each hour. Each row note says which rate the row holds and its place in words. Rows marked thin (thinRowPositions) may be reported, never ranked.',
  inputSchema: toolInputSchemaOf(RecommendInputSchema),
};

const MS_PER_SECOND = 1000;
const DAYS_PER_WEEK = 7;
/** From this many days on, the age of the record is also given in weeks
 * (renderRecommendation.ts says it in weeks from there). */
const WEEKS_FROM_DAYS = 14;
/** A day of the week is read from this many letters on ("sat", "thurs"). */
const MIN_DAY_LETTERS = 3;
/** The most of the model's own text a refusal quotes back. */
const MAX_QUOTED_DAY = 80;

/** What the model asked for is not a day he can mean to go out on. */
export class NotADayError extends Error {
  constructor(day: string, why: string) {
    super(`day ${JSON.stringify(boundedModelText(day, MAX_QUOTED_DAY))} ${why}`);
    this.name = 'NotADayError';
  }
}

const NOT_A_DAY = 'is not a day: give today, tomorrow, a day of the week, or a date as YYYY-MM-DD';

const dayNameOf = (date: string): string => DAY_NAMES[weekdayOf(date)] ?? weekdayOf(date);

/** Today as he counts days: the market's date, the day before until 4 AM. */
function todayOf(now: () => Date): string {
  return earningsDateOf(Math.floor(now().getTime() / MS_PER_SECOND));
}

/** The day of the week a word names, as the day table writes it: its
 * name, the start of it from three letters on ("sat", "thurs"), or its
 * plural ("Saturdays", "weds"). */
function dayOfWeekOf(word: string): string | undefined {
  const stems = [word, word.replace(/s$/, '')].filter((stem) => stem.length >= MIN_DAY_LETTERS);
  return Object.entries(DAY_NAMES).find(([, full]) =>
    stems.some((stem) => full.toLowerCase().startsWith(stem)),
  )?.[0];
}

/** The date he means: today and tomorrow on his 4 AM day, a day of the
 * week as the next one from today (today included), a date as it is when
 * the calendar has it and it is not past. */
export function dayAskedOf(day: string, now: () => Date): string {
  const today = todayOf(now);
  const asked = day.trim().toLowerCase().replace(/\.$/, '');
  if (asked === 'today' || asked === 'tonight') return today;
  if (asked === 'tomorrow') return shiftIsoDate(today, 1);
  if (ISO_DATE_PATTERN.test(asked)) {
    if (!IsoDateSchema.safeParse(asked).success) throw new NotADayError(day, NOT_A_DAY);
    if (asked < today) {
      throw new NotADayError(
        day,
        `is before today, ${dayNameOf(today)} ${today}: give the day he means to go out on`,
      );
    }
    return asked;
  }
  const dayOfWeek = dayOfWeekOf(asked.replace(/^this\s+/, ''));
  const ahead = Array.from({ length: DAYS_PER_WEEK }, (_, offset) => shiftIsoDate(today, offset));
  const date = ahead.find((candidate) => weekdayOf(candidate) === dayOfWeek);
  if (date === undefined) throw new NotADayError(day, NOT_A_DAY);
  return date;
}

const COLUMNS = [
  'line',
  RUN_COUNT_COLUMN,
  'counted',
  'section',
  'per_hr_cents',
  'with_promotions_per_hr_cents',
  'promotions_percent',
  'zone_quality',
  'note',
] as const;
type Column = (typeof COLUMNS)[number];

/** One line of the table before it is laid out. */
interface Line {
  readonly cells: Partial<Record<Column, SqlValue>>;
  readonly isThin: boolean;
}

const line = (cells: Line['cells'], isThin = false): Line => ({ cells, isThin });

const ONLINE_RATE =
  'pay for each hour online on that day of the week WITHOUT promotions (per_hr_online_no_promo)';
const TRIP_RATE = 'pay for each hour on a trip';

/** Worked days of that day of the week landed with no online minutes: a
 * count row of their own, so the day's row is never read as all of them. */
function untimedDayLines(day: DayStanding, dayName: string): Line[] {
  if (day.daysWithoutMinutes === 0) return [];
  return [
    line({
      line: `${dayName}s with no online minutes`,
      n: day.daysWithoutMinutes,
      counted: 'days',
      section: 'the day',
      note: `worked ${dayName}s landed without online minutes: on his record, in no rate for each hour online; a count, not a group to rank`,
    }),
  ];
}

function dayLines({ day, record }: Recommendation): Line[] {
  const dayName = DAY_NAMES[day.dayOfWeek] ?? day.dayOfWeek;
  const isRated = day.rateCents !== null && day.place !== null;
  const ratedNote =
    day.promotions === null
      ? ONLINE_RATE
      : `${ONLINE_RATE}; with_promotions_per_hr_cents is the same with them, promotions_percent their share of that day of the week's pay`;
  const placeNote =
    day.ratedDays === 1
      ? `${dayName} is the only one`
      : `${dayName} is ${ordinal(day.place ?? 0)} of them, by pay for each hour online without promotions`;
  return [
    line(
      {
        line: dayName,
        n: day.days,
        counted: 'days',
        section: 'the day',
        per_hr_cents: day.rateCents,
        with_promotions_per_hr_cents: day.promotions?.rateWithCents ?? null,
        promotions_percent: day.promotions?.percent ?? null,
        note: isRated
          ? ratedNote
          : day.daysWithoutMinutes === 0
            ? 'too few days of that day of the week to rate: report the count, never rate it'
            : `too few ${dayName}s with online minutes to rate (n counts those; the ${dayName}s with no online minutes have their own row): report both counts, never rate it`,
      },
      !isRated,
    ),
    ...(isRated
      ? [
          line({
            line: 'days of the week with enough days to rate',
            n: day.ratedDays,
            counted: 'days of the week',
            section: 'the day',
            note: placeNote,
          }),
        ]
      : []),
    line(
      {
        line: 'all days',
        n: record.daysWithMinutes,
        counted: 'days',
        section: 'the day',
        per_hr_cents: day.allDaysRateCents,
        note: 'pay for each hour online over every worked day with online minutes, without promotions',
      },
      isThinCount(record.daysWithMinutes, 'days'),
    ),
    ...untimedDayLines(day, dayName),
  ];
}

function timeLines({ times, day }: Recommendation): Line[] {
  const dayName = DAY_NAMES[day.dayOfWeek] ?? day.dayOfWeek;
  const over =
    times.scope === 'day of week'
      ? `on ${dayName}s`
      : `over every day (too few ${dayName}s to split)`;
  const base = (time: TimeFigures): Line['cells'] => ({
    line: time.name,
    n: time.trips,
    counted: 'trips',
    section: 'when',
  });
  return [
    ...times.ranked.map((time, index) =>
      line({
        ...base(time),
        per_hr_cents: time.rateCents,
        note: `a time of day he drives now, ${ordinal(index + 1)} of them ${over} by ${TRIP_RATE}`,
      }),
    ),
    ...times.tooFew.map((time) =>
      line(
        { ...base(time), note: `a time of day he drives now, with too few trips ${over} to rate` },
        true,
      ),
    ),
    ...times.leftOut.map((time) =>
      line(
        {
          ...base(time),
          per_hr_cents: isThinCount(time.trips, 'runs') ? null : time.rateCents,
          note: 'left out of the ranking: too few trips in his last worked weeks; report it, never rank it',
        },
        true,
      ),
    ),
  ];
}

function zoneLines({ zones }: Recommendation): Line[] {
  return zones.map((zone, index) =>
    line({
      line: zone.name ?? 'no dropoff zone read',
      n: zone.record.trips,
      counted: 'trips',
      section: 'where orders went',
      per_hr_cents:
        zone.record.perHrOnTripCents === null ? null : Math.round(zone.record.perHrOnTripCents),
      zone_quality: zone.quality,
      note: `${ordinal(index + 1)} of the zones orders went to, over his whole record, by ${TRIP_RATE}: where orders ended, not where to wait`,
    }),
  );
}

/** How much record there is and how old it is, each count a line. */
function recordLines({ record, times }: Recommendation): Line[] {
  const count = (name: string, n: number, counted: string): Line =>
    line({ line: name, n, counted, section: 'how sure', note: 'a count, not a group to rank' });
  return [
    line(
      {
        line: 'record',
        n: record.days,
        counted: 'days',
        section: 'how sure',
        note: `his record runs ${record.firstDay} to ${record.lastDay}`,
      },
      isThinCount(record.days, 'days'),
    ),
    count('trips on record', record.trips, 'trips'),
    ...(record.daysWithMinutes === record.days
      ? []
      : [
          count('worked days with no online minutes', record.days - record.daysWithMinutes, 'days'),
        ]),
    ...(record.ageDays === 0
      ? []
      : [count('days the record stops before that day', record.ageDays, 'days')]),
    ...(record.ageDays < WEEKS_FROM_DAYS
      ? []
      : [
          count(
            'whole weeks the record stops before that day',
            Math.floor(record.ageDays / DAYS_PER_WEEK),
            'weeks',
          ),
        ]),
    count('worked weeks "drives now" reads', times.recentWeeks, 'weeks'),
  ];
}

function noteOf({ day, forDate }: Recommendation): string {
  return [
    `The recommendation for ${DAY_NAMES[day.dayOfWeek] ?? day.dayOfWeek} ${forDate}, worked out by code: the figures the recommend command prints.`,
    'A line a row; n counts what the counted column says, and each row note says which rate the row holds.',
    'The times of day are in rate order. No time is picked for him: report them with their trips and name no pick.',
    'A row marked thin may be reported, never ranked.',
    'Zones are where orders ended, not where to wait.',
    'There is no rain row and no forecast: a question about rain is a query.',
  ].join(' ');
}

type OkResult = Extract<GuardedResult, { ok: true }>;

/** The recommendation as one result table the answer checks read. */
export function recommendResultOf(recommendation: Recommendation): OkResult {
  const lines = [
    ...dayLines(recommendation),
    ...timeLines(recommendation),
    ...zoneLines(recommendation),
    ...recordLines(recommendation),
  ];
  const rowOf = ({ cells }: Line): QueryRow =>
    Object.fromEntries(COLUMNS.map((column) => [column, cells[column] ?? null]));
  return {
    ok: true,
    columns: COLUMNS,
    rows: lines.map(rowOf),
    truncated: false,
    note: noteOf(recommendation),
    countColumn: RUN_COUNT_COLUMN,
    thinRows: lines.flatMap(({ isThin }, index) => (isThin ? [index] : [])),
    totals: null,
  };
}

export type RecommendCallOutcome =
  | { readonly ok: true; readonly query: ExecutedQuery }
  | { readonly ok: false; readonly problems: readonly string[] };

/** One recommend call, read and run: the result under the id given, or
 * the reasons it is sent back (an input that is not a day, a store with
 * nothing landed). A failure that is neither is a bug and is thrown. */
export function runRecommendCall(
  input: unknown,
  db: QueryDb,
  now: () => Date,
  id: string,
): RecommendCallOutcome {
  const parsed = RecommendInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, problems: listZodIssues(parsed.error) };
  try {
    const forDate = dayAskedOf(parsed.data.day, now);
    const table = recommendResultOf(recommendationOf(db, forDate));
    const today = todayOf(now);
    // The model is told no date anywhere else: it reads today from here.
    const result = { ...table, note: `Today is ${dayNameOf(today)} ${today}. ${table.note ?? ''}` };
    return { ok: true, query: { id, sql: `${RECOMMEND_TOOL_NAME}(${forDate})`, result } };
  } catch (error: unknown) {
    if (error instanceof NotADayError || error instanceof NoRecordError) {
      return { ok: false, problems: [error.message] };
    }
    throw error;
  }
}
