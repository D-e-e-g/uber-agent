import type { DatasetSource } from '../../src/agent/dataset.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb } from '../../src/agent/queryDb.js';
import type { DaySummary, Run, WeekSummary } from '../../src/schemas.js';
import type { WeatherHour } from '../../src/weather/schema.js';

// A small six-week record for the pre-session recommendation's rules,
// every figure chosen to be worked out by hand.
//
// Worked days (each 600 minutes online):
//   Saturdays  03-07, 03-14, 03-28, 04-11   $220.00 a day, no promotions   -> $22.00 an hour online
//   Fridays    03-06, 03-13, 04-03, 04-10   $200.00 a day, no promotions   -> $20.00
//   Wednesdays 03-04, 03-11, 03-18, 03-25   $180.00 a day + $70.00 promotions
//                                           -> $18.00 without them, $25.00 with (28% promotions)
//   Monday     04-06                        $200.00, no promotions (1 day: thin)
//   All 13 days without promotions: $2,600.00 over 130 hours -> $20.00
// The last 4 worked weeks start 2026-03-16.
//
// Trips (30 minutes each unless said; dropoff):
//   morning   3 from 8:00 AM, $12.00 ($24.00/hr)  every Saturday (12), 3 on the Monday   Astoria
//             the waits between them on the Saturdays: 5 and 15, 10 and 20, 0 and 12,
//             12 and 8 minutes -> 8 waits, the middle one 11; 10 and 10 on the Monday
//   lunch     12:00, 12:40, 1:20 PM, $10.00 ($20.00/hr)  Saturdays 03-28 and 04-11 (6),
//             Wednesdays 03-04 and 03-11 (6)                                              Hollis
//   afternoon 3:00 PM on, $15.00 ($30.00/hr)  Saturday 03-28 (3, back to back),
//             2 each on Fridays 04-03 and 04-10                                           Forest Hills
//   dinner    60 minutes, $28.00 ($28.00/hr)  Saturdays 03-07 (4) and 03-14 (3): none
//             in the last 4 worked weeks                                                  Brooklyn
// Rain fell all day on 4 days (03-04, 03-07, 03-11, 03-14): 6 morning, 6
// lunch and 7 dinner trips, $328.00 over 780 minutes -> $25.23. The other
// 22 trips, on 5 days, are dry: $273.00 over 660 minutes -> $24.82.

export const RECORD_FIRST_DAY = '2026-03-04';
export const RECORD_LAST_DAY = '2026-04-11';
export const RECORD_DAYS = 13;
export const RECORD_TRIPS = 41;

const ONLINE_MIN = 600;
const ACTIVE_MIN = 540;
const DAYS_PER_WEEK = 7;
const HOURS_PER_DAY = 24;
const WMO_CLEAR = 0;
const WMO_RAIN = 63;
const RAIN_DAYS: readonly string[] = ['2026-03-04', '2026-03-07', '2026-03-11', '2026-03-14'];
const WEEK_STARTS = [
  '2026-03-02',
  '2026-03-09',
  '2026-03-16',
  '2026-03-23',
  '2026-03-30',
  '2026-04-06',
] as const;

function addDays(date: string, days: number): string {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

interface DayShape {
  readonly dayOfWeek: DaySummary['dayOfWeek'];
  readonly dates: readonly string[];
  readonly payCents: number;
  readonly promotionsCents: number;
}

const DAY_SHAPES: readonly DayShape[] = [
  {
    dayOfWeek: 'Sat',
    dates: ['2026-03-07', '2026-03-14', '2026-03-28', '2026-04-11'],
    payCents: 22000,
    promotionsCents: 0,
  },
  {
    dayOfWeek: 'Fri',
    dates: ['2026-03-06', '2026-03-13', '2026-04-03', '2026-04-10'],
    payCents: 20000,
    promotionsCents: 0,
  },
  {
    dayOfWeek: 'Wed',
    dates: ['2026-03-04', '2026-03-11', '2026-03-18', '2026-03-25'],
    payCents: 18000,
    promotionsCents: 7000,
  },
  { dayOfWeek: 'Mon', dates: ['2026-04-06'], payCents: 20000, promotionsCents: 0 },
];

function dayRows(options: RecordOptions): DaySummary[] {
  return DAY_SHAPES.flatMap((shape) => {
    const payCents =
      shape.dayOfWeek === 'Fri' ? (options.fridayPayCents ?? shape.payCents) : shape.payCents;
    const hasMinutes = (date: string): boolean => !(options.withoutMinutes ?? []).includes(date);
    return shape.dates.map((date): DaySummary => ({
      date,
      dayOfWeek: shape.dayOfWeek,
      onlineMin: hasMinutes(date) ? ONLINE_MIN : null,
      activeMin: hasMinutes(date) ? ACTIVE_MIN : null,
      uberTripCount: 0,
      completedRuns: 0,
      netFareCents: payCents,
      otherEarningsCents: shape.promotionsCents,
      tipCents: 0,
      totalCents: payCents + shape.promotionsCents,
    }));
  });
}

function weekRows(days: readonly DaySummary[]): WeekSummary[] {
  return WEEK_STARTS.flatMap((weekStart): WeekSummary[] => {
    const weekEnd = addDays(weekStart, DAYS_PER_WEEK);
    const inWeek = days.filter((day) => day.date >= weekStart && day.date < weekEnd);
    if (inWeek.length === 0) return [];
    const sum = (pick: (day: DaySummary) => number): number =>
      inWeek.reduce((total, day) => total + pick(day), 0);
    // As a week lands: its minutes are unknown when any day's are.
    const isKnown = inWeek.every((day) => day.onlineMin !== null);
    return [
      {
        weekStart,
        weekEnd,
        onlineMin: isKnown ? sum((day) => day.onlineMin ?? 0) : null,
        activeMin: isKnown ? sum((day) => day.activeMin ?? 0) : null,
        uberTripCount: 0,
        points: 0,
        netFareCents: sum((day) => day.netFareCents),
        otherEarningsCents: sum((day) => day.otherEarningsCents),
        tipCents: 0,
        totalCents: sum((day) => day.totalCents),
      },
    ];
  });
}

interface TripShape {
  readonly dropoffArea: string;
  readonly durationMin: number;
  readonly totalCents: number;
}

const MORNING: TripShape = {
  dropoffArea: '1 Example St, Astoria, NY, US',
  durationMin: 30,
  totalCents: 1200,
};
const LUNCH: TripShape = {
  dropoffArea: '2 Example Ave, Hollis, NY, US',
  durationMin: 30,
  totalCents: 1000,
};
const AFTERNOON: TripShape = {
  dropoffArea: '4 Example Blvd, Forest Hills, NY, US',
  durationMin: 30,
  totalCents: 1500,
};
const DINNER: TripShape = {
  dropoffArea: '3 Example Rd, Brooklyn, NY, US',
  durationMin: 60,
  totalCents: 2800,
};

const MORNING_STARTS = ['8:00 AM', '8:40 AM', '9:20 AM'] as const;
/** Each Saturday's three morning starts: the waits between them differ. */
const SATURDAY_MORNINGS: readonly (readonly [string, readonly string[]])[] = [
  ['2026-03-07', ['8:00 AM', '8:35 AM', '9:20 AM']],
  ['2026-03-14', ['8:00 AM', '8:40 AM', '9:30 AM']],
  ['2026-03-28', ['8:00 AM', '8:30 AM', '9:12 AM']],
  ['2026-04-11', ['8:00 AM', '8:42 AM', '9:20 AM']],
];
const LUNCH_STARTS = ['12:00 PM', '12:40 PM', '1:20 PM'] as const;
const AFTERNOON_STARTS = ['3:00 PM', '3:30 PM', '4:00 PM'] as const;
const DINNER_STARTS = ['5:00 PM', '6:00 PM', '7:00 PM', '8:00 PM'] as const;

/** [the trip, the day, its start times]. */
const TRIPS: readonly (readonly [TripShape, string, readonly string[]])[] = [
  ...SATURDAY_MORNINGS.map(([date, starts]) => [MORNING, date, starts] as const),
  [MORNING, '2026-04-06', MORNING_STARTS],
  [LUNCH, '2026-03-28', LUNCH_STARTS],
  [LUNCH, '2026-04-11', LUNCH_STARTS],
  [LUNCH, '2026-03-04', LUNCH_STARTS],
  [LUNCH, '2026-03-11', LUNCH_STARTS],
  [AFTERNOON, '2026-03-28', AFTERNOON_STARTS],
  [AFTERNOON, '2026-04-03', AFTERNOON_STARTS.slice(0, 2)],
  [AFTERNOON, '2026-04-10', AFTERNOON_STARTS.slice(0, 2)],
  [DINNER, '2026-03-07', DINNER_STARTS],
  [DINNER, '2026-03-14', DINNER_STARTS.slice(0, 3)],
];

function runs(options: RecordOptions): Run[] {
  const isDropped = (date: string, start: string): boolean =>
    (options.withoutTrips ?? []).some(([day, time]) => day === date && time === start);
  return TRIPS.flatMap(([shape, earningsDate, starts]) =>
    starts
      .filter((startTime) => !isDropped(earningsDate, startTime))
      .map((startTime): Run => ({
        earningsDate,
        startTime,
        durationMin: shape.durationMin,
        merchant: 'Example Store',
        type: 'EATS Delivery',
        miles: 3,
        totalCents: shape.totalCents,
        tipCents: 0,
        tollCents: 0,
        status: 'completed',
        dropoffArea: shape.dropoffArea,
      })),
  );
}

/** Every clock hour from the first week to past the last day, dry but for
 * the rain days. */
function weatherHours(rainDays: readonly string[]): WeatherHour[] {
  const [firstWeek] = WEEK_STARTS;
  const dayCount = WEEK_STARTS.length * DAYS_PER_WEEK + 1;
  return Array.from({ length: dayCount }, (_, offset) => addDays(firstWeek, offset)).flatMap(
    (date) =>
      Array.from({ length: HOURS_PER_DAY }, (_, hour): WeatherHour => ({
        date,
        hour,
        tempF: 60,
        apparentF: 60,
        precipMm: rainDays.includes(date) ? 2 : 0,
        windMph: 5,
        wmoCode: rainDays.includes(date) ? WMO_RAIN : WMO_CLEAR,
      })),
  );
}

export interface RecordOptions {
  /** False for a record with no weather stored. */
  readonly hasWeather?: boolean;
  /** The days it rained all day; the four of the header when not given. */
  readonly rainDays?: readonly string[];
  /** Worked days left out, with their trips. */
  readonly withoutDays?: readonly string[];
  /** Worked days landed with no online or active minutes: pay and trips
   * only. */
  readonly withoutMinutes?: readonly string[];
  /** Trips left out, as [day, start time]. */
  readonly withoutTrips?: readonly (readonly [string, string])[];
  /** What a Friday paid; $200.00 when not given. */
  readonly fridayPayCents?: number;
}

export function recordSource(options: RecordOptions = {}): DatasetSource {
  const isKept = (date: string): boolean => !(options.withoutDays ?? []).includes(date);
  const days = dayRows(options).filter((day) => isKept(day.date));
  return {
    label: 'record',
    store: {
      runs: runs(options).filter((run) => isKept(run.earningsDate)),
      days,
      weeks: weekRows(days),
    },
    weather: options.hasWeather === false ? [] : weatherHours(options.rainDays ?? RAIN_DAYS),
  };
}

export function openRecordDb(options: RecordOptions = {}): QueryDb {
  return openQueryDb(buildDataset([recordSource(options)]));
}

/** A store with nothing landed. */
export function openEmptyDb(): QueryDb {
  return openQueryDb(
    buildDataset([{ label: 'empty', store: { runs: [], days: [], weeks: [] }, weather: [] }]),
  );
}
