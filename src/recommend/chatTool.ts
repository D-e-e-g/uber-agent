import { z } from 'zod';
import { RECOMMEND_TOOL_NAME, toolInputSchemaOf, type ExecutedQuery } from '../agent/protocol.js';
import type { QueryDb, QueryRow, SqlValue } from '../agent/queryDb.js';
import { isThinCount, type GuardedResult } from '../agent/sampleSize.js';
import { RUN_COUNT_COLUMN } from '../agent/tables.js';
import type { ToolSpec } from '../llm/adapter.js';
import { weekdayOf } from '../pipeline/assemble.js';
import { ISO_DATE_PATTERN, listZodIssues } from '../schemas.js';
import { groupNameOf } from '../summary/words.js';
import { shiftIsoDate } from '../weather/localTime.js';
import { earningsDateOf } from '../web/normalize.js';
import {
  NoRecordError,
  recommendationOf,
  type RainClassFigures,
  type Recommendation,
} from './recommendation.js';
import { DAY_NAMES } from './renderRecommendation.js';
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
// - thin: a day of the week with too few days, a time of day with too few
//   trips that day, a time left out (too few trips in the last worked
//   weeks), a rain or dry line too thin to compare. A thin row carries its
//   count and no small figure an answer could print by chance.
// - no pick (his call 7): the times of day come in rate order with their
//   place; the note tells the model to name no pick.

export { RECOMMEND_TOOL_NAME };

const RecommendInputSchema = z.object({ day: z.string().trim().min(1) });

export const RECOMMEND_TOOL: ToolSpec = {
  name: RECOMMEND_TOOL_NAME,
  description:
    'Get the recommendation for one day he means to go out on, worked out by code from his whole record: the same figures the recommend command prints. day: today, tomorrow, a day of the week (the next one, today included), or a date as YYYY-MM-DD. The result is one table you cite like a query result (it has an id and counts as one of the queries of the turn): a line a row, the line name first, its count in n (days or trips, as the counted column says), rates in cents for each hour. Rows marked thin (thinRowPositions) may be reported, never ranked. Read the note: it says what the rows are and that no time of day is picked.',
  inputSchema: toolInputSchemaOf(RecommendInputSchema),
};

const MS_PER_SECOND = 1000;
const DAYS_PER_WEEK = 7;
const DAY_ABBREVIATION_LENGTH = 3;

/** What the model asked for is not a day. */
export class NotADayError extends Error {
  constructor(day: string) {
    super(
      `day ${JSON.stringify(day)} is not a day: give today, tomorrow, a day of the week, or a date as YYYY-MM-DD`,
    );
    this.name = 'NotADayError';
  }
}

/** The date he means: today and tomorrow on his 4 AM day, a day of the
 * week as the next one from today (today included), a date as it is. */
export function dayAskedOf(day: string, now: () => Date): string {
  const today = earningsDateOf(Math.floor(now().getTime() / MS_PER_SECOND));
  const asked = day.trim().toLowerCase();
  if (asked === 'today') return today;
  if (asked === 'tomorrow') return shiftIsoDate(today, 1);
  if (ISO_DATE_PATTERN.test(asked)) {
    if (weekdayOf(asked) in DAY_NAMES && shiftIsoDate(asked, 0) === asked) return asked;
    throw new NotADayError(day);
  }
  const dayOfWeek = Object.entries(DAY_NAMES).find(
    ([short, full]) => asked === full.toLowerCase() || asked === short.toLowerCase(),
  )?.[0];
  if (dayOfWeek === undefined || asked.length < DAY_ABBREVIATION_LENGTH) {
    throw new NotADayError(day);
  }
  const ahead = Array.from({ length: DAYS_PER_WEEK }, (_, offset) => shiftIsoDate(today, offset));
  return ahead.find((date) => weekdayOf(date) === dayOfWeek) ?? today;
}

const COLUMNS = [
  'line',
  RUN_COUNT_COLUMN,
  'counted',
  'section',
  'per_hr_cents',
  'place',
  'note',
  'ranked_among',
  'with_promotions_per_hr_cents',
  'promotions_percent',
  'waits',
  'median_wait_min',
  'on_days',
  'record_trips',
  'age_days',
  'age_weeks',
  'recent_weeks',
] as const;
type Column = (typeof COLUMNS)[number];

/** One line of the table before it is laid out. */
interface Line {
  readonly cells: Partial<Record<Column, SqlValue>>;
  readonly isThin: boolean;
}

const line = (cells: Line['cells'], isThin = false): Line => ({ cells, isThin });

function dayLines({ day, record }: Recommendation): Line[] {
  const dayName = DAY_NAMES[day.dayOfWeek] ?? day.dayOfWeek;
  const isRated = day.rateCents !== null;
  return [
    line(
      {
        line: dayName,
        n: day.days,
        counted: 'days',
        section: 'the day',
        per_hr_cents: day.rateCents,
        place: day.ratedDays > 1 ? day.place : null,
        note: isRated
          ? 'pay for each hour online on that day of the week, promotions left out; place is among the days of the week with enough days to rate (ranked_among)'
          : 'too few days of that day of the week to rate: report the count, never rate it',
        ranked_among: isRated ? day.ratedDays : null,
        with_promotions_per_hr_cents: day.promotions?.rateWithCents ?? null,
        promotions_percent: day.promotions?.percent ?? null,
      },
      !isRated,
    ),
    line({
      line: 'all days',
      n: record.days,
      counted: 'days',
      section: 'the day',
      per_hr_cents: day.allDaysRateCents,
      note: 'pay for each hour online over every worked day, promotions left out',
    }),
  ];
}

const bandNameOf = (time: TimeFigures): string => groupNameOf({ name: time.name, quality: null });

function timeLines({ times, day }: Recommendation): Line[] {
  const over =
    times.scope === 'day of week'
      ? `on ${DAY_NAMES[day.dayOfWeek] ?? day.dayOfWeek}s`
      : 'over every day (too few days of that day of the week to split)';
  const base = (time: TimeFigures): Line['cells'] => ({
    line: bandNameOf(time),
    n: time.trips,
    counted: 'trips',
    section: 'when',
  });
  return [
    ...times.ranked.map((time, index) => {
      const hasWait = time.medianWaitMin !== null && !isThinCount(time.waits, 'runs');
      return line({
        ...base(time),
        per_hr_cents: time.rateCents,
        place: index + 1,
        note: `a time of day he drives now; pay for each hour on a trip ${over}${hasWait ? '; median_wait_min is the wait after a trip that half of its waits stay under' : ''}`,
        waits: hasWait ? time.waits : null,
        median_wait_min: hasWait ? Math.round(time.medianWaitMin ?? 0) : null,
      });
    }),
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
          note: `left out of the ranking: ${String(time.recentTrips)} trips in the last ${String(times.recentWeeks)} worked weeks; report it, never rank it`,
        },
        true,
      ),
    ),
  ];
}

function zoneLines({ zones }: Recommendation): Line[] {
  return zones.map((zone, index) =>
    line({
      line: groupNameOf(zone),
      n: zone.record.trips,
      counted: 'trips',
      section: 'where orders went',
      per_hr_cents:
        zone.record.perHrOnTripCents === null ? null : Math.round(zone.record.perHrOnTripCents),
      place: index + 1,
      note: 'a dropoff zone over his whole record, by pay for each hour on a trip: where orders ended, not where to wait',
    }),
  );
}

function isRatedRain(figures: RainClassFigures): boolean {
  return (
    figures.rateCents !== null &&
    !isThinCount(figures.trips, 'runs') &&
    !isThinCount(figures.days, 'days')
  );
}

function rainLines({ rain }: Recommendation): Line[] {
  if (rain.kind === 'no weather') return [];
  const canCompare = isRatedRain(rain.rain) && isRatedRain(rain.dry);
  const rainLine = (name: string, figures: RainClassFigures, what: string): Line[] =>
    figures.trips === 0
      ? []
      : [
          line(
            {
              line: name,
              n: figures.trips,
              counted: 'trips',
              section: 'rain',
              per_hr_cents: canCompare ? figures.rateCents : null,
              note: canCompare
                ? `${what}; pay for each hour on a trip; on_days is the days they fell on; there is no forecast`
                : `${what}; too few trips or days to compare rain with dry`,
              on_days: canCompare ? figures.days : null,
            },
            !canCompare,
          ),
        ];
  return [
    ...rainLine('rain', rain.rain, 'trips whose wettest hour was rain'),
    ...rainLine('dry', rain.dry, 'trips with no rain or drizzle'),
  ];
}

function recordLine({ record, times, forDate }: Recommendation): Line {
  return line({
    line: 'record',
    n: record.days,
    counted: 'days',
    section: 'how sure',
    note: `his record runs ${record.firstDay} to ${record.lastDay}; age_days is how many days it stops before ${forDate}; recent_weeks is the worked weeks "drives now" reads`,
    record_trips: record.trips,
    age_days: record.ageDays,
    age_weeks: Math.floor(record.ageDays / DAYS_PER_WEEK),
    recent_weeks: times.recentWeeks,
  });
}

function noteOf(recommendation: Recommendation): string {
  const { day, forDate, rain } = recommendation;
  return [
    `The recommendation for ${DAY_NAMES[day.dayOfWeek] ?? day.dayOfWeek} ${forDate}, worked out by code: the figures the recommend command prints.`,
    'A line a row; n counts what the counted column says.',
    'The times of day are in rate order by place. No time is picked for him: report them with their trips and name no pick.',
    'A row marked thin may be reported, never ranked.',
    'Zones are where orders ended, not where to wait. There is no forecast.',
    ...(rain.kind === 'no weather' ? ['No weather is stored: say nothing of rain.'] : []),
  ].join(' ');
}

type OkResult = Extract<GuardedResult, { ok: true }>;

/** The recommendation as one result table the answer checks read. */
export function recommendResultOf(recommendation: Recommendation): OkResult {
  const lines = [
    ...dayLines(recommendation),
    ...timeLines(recommendation),
    ...zoneLines(recommendation),
    ...rainLines(recommendation),
    recordLine(recommendation),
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
    const result = recommendResultOf(recommendationOf(db, forDate));
    return { ok: true, query: { id, sql: `${RECOMMEND_TOOL_NAME}(${forDate})`, result } };
  } catch (error: unknown) {
    if (error instanceof NotADayError || error instanceof NoRecordError) {
      return { ok: false, problems: [error.message] };
    }
    throw error;
  }
}
