import type { DatasetSource } from '../../src/agent/dataset.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb } from '../../src/agent/queryDb.js';
import type { DaySummary, Run, WeekSummary } from '../../src/schemas.js';

// A small five-week store for the weekly summary's rules, every figure
// chosen to be added up by hand. The weeks are not back to back: there is
// no week of 2026-03-23, as his real record has no week of Aug 31.
//
// Week rows (cents, minutes):
//   2026-03-02  $400.00 (promotions $20.00)  1200 online, 1100 active, 4 days
//   2026-03-09  $500.00 (promotions  $0.00)  1500 online, 1380 active, 4 days
//   2026-03-16  $600.00 (promotions $40.00)  1800 online, 1700 active, 4 days
//   2026-03-30  $500.00 (promotions $20.00)  1500 online, 1420 active, 4 days
//   2026-04-06  $450.00 (fare $300.00, promotions $50.00, tips $100.00)
//               1500 online, 1200 active, 5 days: THE WEEK most tests read
// The four weeks before 2026-04-06: $500.00 a week, 6000 minutes online
// ($20.00 for each hour online), 400 minutes with no trip (100 a week).
// The week itself: $18.00 for each hour online ($16.00 without
// promotions), 300 minutes with no trip.
//
// Trips (zone, type, band, minutes, pay, tip; "week" is 2026-04-06):
//   Astoria (neighborhood)   EATS Delivery  lunch      2 before at 30 min $24.00, 6 in the week at 30 min $12.00, tip $2.00 each
//   Hollis (neighborhood)    Courier        morning    4 before, 2 in the week, 20 min $9.00
//   Brooklyn (borough-wide)  Shop and pay   dinner     6 before, 60 min $20.00
//   Forest Hills (neigh.)    Order and pay  afternoon  3 before, 30 min $30.00 (thin: the best rate, never ranked)
//   NYC (borough unknown)    EATS Delivery  lunch      7 before, 30 min $10.00 (thick, never ranked: not a place he can choose)
//   Newtown Test (unverified) EATS Delivery lunch      1 in the week, 30 min $10.00
//   no dropoff zone read     EATS Delivery  lunch      1 before, 30 min $10.00
// plus one driver cancel in the week, which is not a trip.

export const FIXTURE_WEEK = '2026-04-06';
export const FIXTURE_WEEK_STARTS = [
  '2026-03-02',
  '2026-03-09',
  '2026-03-16',
  '2026-03-30',
  FIXTURE_WEEK,
] as const;
export const FIXTURE_MISSING_WEEK = '2026-03-23';

const DAYS_OF_WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const DAYS_PER_WEEK = 7;

function addDays(date: string, days: number): string {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

interface WeekShape {
  readonly start: string;
  readonly days: number;
  readonly onlineMin: number;
  readonly activeMin: number;
  readonly netFareCents: number;
  readonly otherEarningsCents: number;
  readonly tipCents: number;
}

const WEEK_SHAPES: readonly WeekShape[] = [
  {
    start: '2026-03-02',
    days: 4,
    onlineMin: 1200,
    activeMin: 1100,
    netFareCents: 30000,
    otherEarningsCents: 2000,
    tipCents: 8000,
  },
  {
    start: '2026-03-09',
    days: 4,
    onlineMin: 1500,
    activeMin: 1380,
    netFareCents: 40000,
    otherEarningsCents: 0,
    tipCents: 10000,
  },
  {
    start: '2026-03-16',
    days: 4,
    onlineMin: 1800,
    activeMin: 1700,
    netFareCents: 44000,
    otherEarningsCents: 4000,
    tipCents: 12000,
  },
  {
    start: '2026-03-30',
    days: 4,
    onlineMin: 1500,
    activeMin: 1420,
    netFareCents: 38000,
    otherEarningsCents: 2000,
    tipCents: 10000,
  },
  {
    start: FIXTURE_WEEK,
    days: 5,
    onlineMin: 1500,
    activeMin: 1200,
    netFareCents: 30000,
    otherEarningsCents: 5000,
    tipCents: 10000,
  },
];

function weekRowOf(shape: WeekShape, hasMinutes: boolean): WeekSummary {
  return {
    weekStart: shape.start,
    weekEnd: addDays(shape.start, DAYS_PER_WEEK),
    onlineMin: hasMinutes ? shape.onlineMin : null,
    activeMin: hasMinutes ? shape.activeMin : null,
    uberTripCount: 0,
    points: 0,
    netFareCents: shape.netFareCents,
    otherEarningsCents: shape.otherEarningsCents,
    tipCents: shape.tipCents,
    totalCents: shape.netFareCents + shape.otherEarningsCents + shape.tipCents,
  };
}

/** The week's figures split evenly over its worked days (every figure
 * above divides). */
function dayRowsOf(shape: WeekShape, hasMinutes: boolean): DaySummary[] {
  return Array.from({ length: shape.days }, (_, index): DaySummary => {
    const share = (value: number): number => value / shape.days;
    return {
      date: addDays(shape.start, index),
      dayOfWeek: DAYS_OF_WEEK[index] ?? 'Mon',
      onlineMin: hasMinutes ? share(shape.onlineMin) : null,
      activeMin: hasMinutes ? share(shape.activeMin) : null,
      uberTripCount: 0,
      completedRuns: 0,
      netFareCents: share(shape.netFareCents),
      otherEarningsCents: share(shape.otherEarningsCents),
      tipCents: share(shape.tipCents),
      totalCents: share(shape.netFareCents + shape.otherEarningsCents + shape.tipCents),
    };
  });
}

interface TripShape {
  readonly dropoffArea: string;
  readonly type: string;
  readonly startTime: string;
  readonly durationMin: number;
  readonly totalCents: number;
  readonly tipCents: number;
}

const ASTORIA_BEFORE: TripShape = {
  dropoffArea: '1 Example St, Astoria, NY, US',
  type: 'EATS Delivery',
  startTime: '12:00 PM',
  durationMin: 30,
  totalCents: 2400,
  tipCents: 200,
};
const ASTORIA_WEEK: TripShape = { ...ASTORIA_BEFORE, totalCents: 1200 };
const HOLLIS: TripShape = {
  dropoffArea: '2 Example Ave, Hollis, NY, US',
  type: 'Courier',
  startTime: '8:00 AM',
  durationMin: 20,
  totalCents: 900,
  tipCents: 0,
};
const BROOKLYN: TripShape = {
  dropoffArea: '3 Example Rd, Brooklyn, NY, US',
  type: 'Shop and pay',
  startTime: '6:00 PM',
  durationMin: 60,
  totalCents: 2000,
  tipCents: 0,
};
const FOREST_HILLS: TripShape = {
  dropoffArea: '4 Example Blvd, Forest Hills, NY, US',
  type: 'Order and pay',
  startTime: '3:00 PM',
  durationMin: 30,
  totalCents: 3000,
  tipCents: 0,
};
const NYC: TripShape = {
  dropoffArea: '5 Example Pl, New York, NY, US',
  type: 'EATS Delivery',
  startTime: '12:30 PM',
  durationMin: 30,
  totalCents: 1000,
  tipCents: 0,
};
const NEWTOWN: TripShape = { ...NYC, dropoffArea: '6 Example Ct, Newtown Test, NY, US' };
const NO_DROPOFF: TripShape = { ...NYC, dropoffArea: 'Unknown' };

/** [the trip, the week it is in, how many of it]. */
const TRIPS: readonly (readonly [TripShape, string, number])[] = [
  [ASTORIA_BEFORE, '2026-03-02', 2],
  [NO_DROPOFF, '2026-03-02', 1],
  [BROOKLYN, '2026-03-02', 3],
  [BROOKLYN, '2026-03-09', 3],
  [NYC, '2026-03-09', 4],
  [HOLLIS, '2026-03-16', 4],
  [FOREST_HILLS, '2026-03-30', 3],
  [NYC, '2026-03-30', 3],
  [ASTORIA_WEEK, FIXTURE_WEEK, 6],
  [HOLLIS, FIXTURE_WEEK, 2],
  [NEWTOWN, FIXTURE_WEEK, 1],
];

function runOf(shape: TripShape, earningsDate: string): Run {
  return {
    earningsDate,
    startTime: shape.startTime,
    durationMin: shape.durationMin,
    merchant: 'Example Store',
    type: shape.type,
    miles: 3,
    totalCents: shape.totalCents,
    tipCents: shape.tipCents,
    tollCents: 0,
    status: 'completed',
    dropoffArea: shape.dropoffArea,
  };
}

const CANCEL_IN_THE_WEEK: Run = {
  ...runOf(HOLLIS, FIXTURE_WEEK),
  startTime: '9:00 AM',
  durationMin: 0,
  totalCents: 0,
  status: 'driver_canceled',
  dropoffArea: 'Unknown',
};

function runsOf(): Run[] {
  const trips = TRIPS.flatMap(([shape, weekStart, count]) =>
    // Spread over the week's first two days, so no day holds them all.
    Array.from({ length: count }, (_, index) => runOf(shape, addDays(weekStart, index % 2))),
  );
  return [...trips, CANCEL_IN_THE_WEEK];
}

/** The store, cut to the weeks named when any are (a record as it stood
 * on an earlier Monday). The weeks of `withoutMinutes` are landed as the
 * website serves them with no minutes typed: pay and trips, no online or
 * active minutes. */
export function fixtureSource(
  weekStarts: readonly string[] = FIXTURE_WEEK_STARTS,
  withoutMinutes: readonly string[] = [],
): DatasetSource {
  const hasMinutes = (shape: WeekShape): boolean => !withoutMinutes.includes(shape.start);
  const shapes = WEEK_SHAPES.filter((shape) => weekStarts.includes(shape.start));
  const inWeeks = (date: string): boolean =>
    shapes.some((shape) => date >= shape.start && date < addDays(shape.start, DAYS_PER_WEEK));
  return {
    label: 'fixture',
    store: {
      runs: runsOf().filter((run) => inWeeks(run.earningsDate)),
      days: shapes.flatMap((shape) => dayRowsOf(shape, hasMinutes(shape))),
      weeks: shapes.map((shape) => weekRowOf(shape, hasMinutes(shape))),
    },
    weather: [],
  };
}

export function openFixtureDb(
  weekStarts: readonly string[] = FIXTURE_WEEK_STARTS,
  withoutMinutes: readonly string[] = [],
): QueryDb {
  return openQueryDb(buildDataset([fixtureSource(weekStarts, withoutMinutes)]));
}
