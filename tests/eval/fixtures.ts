import { DaySummarySchema, RunSchema, WeekSummarySchema } from '../../src/schemas.js';
import type { DaySummary, Run, WeekSummary } from '../../src/schemas.js';
import { serializeWeather } from '../../src/store/weather.js';
import { WeatherHourSchema, type WeatherHour } from '../../src/weather/schema.js';

// zod-parsed fixture builders shared by the eval suites (same pattern as the
// reconcile/store suites: invalid fixtures fail at build time, not
// mid-assertion). One golden-shaped run/day/week plus synthetic weather.

export function makeRun(overrides: Partial<Run> = {}): Run {
  return RunSchema.parse({
    earningsDate: '2026-06-03',
    startTime: '7:02 PM',
    durationMin: 30,
    tollCents: 0,
    merchant: 'Merchant A',
    type: 'EATS',
    miles: 5.5,
    totalCents: 2000,
    tipCents: 500,
    status: 'completed',
    dropoffArea: 'Areaville',
    ...overrides,
  });
}

export function makeDay(overrides: Partial<DaySummary> = {}): DaySummary {
  return DaySummarySchema.parse({
    date: '2026-06-03',
    dayOfWeek: 'Wed',
    onlineMin: 200,
    activeMin: 150,
    uberTripCount: 2,
    completedRuns: 2,
    netFareCents: 2550,
    otherEarningsCents: 0,
    tipCents: 500,
    totalCents: 3050,
    ...overrides,
  });
}

export function makeWeek(overrides: Partial<WeekSummary> = {}): WeekSummary {
  return WeekSummarySchema.parse({
    weekStart: '2026-06-01',
    weekEnd: '2026-06-08',
    onlineMin: 200,
    activeMin: 150,
    uberTripCount: 2,
    points: 10,
    netFareCents: 2550,
    otherEarningsCents: 0,
    tipCents: 500,
    totalCents: 3050,
    ...overrides,
  });
}

export function makeHour(date: string, hour: number, overrides: Partial<WeatherHour> = {}) {
  return WeatherHourSchema.parse({
    date,
    hour,
    tempF: 70,
    apparentF: 68,
    precipMm: 0,
    windMph: 5,
    wmoCode: 1,
    ...overrides,
  });
}

const HOURS_PER_DAY = 24;

/** All 24 hours of each date, in store order. */
export function fullDayHours(dates: readonly string[]): WeatherHour[] {
  return dates.flatMap((date) =>
    Array.from({ length: HOURS_PER_DAY }, (_, hour) => makeHour(date, hour)),
  );
}

/** The hours minus one address - the gap a FAIL must name. */
export function withoutHour(
  hours: readonly WeatherHour[],
  date: string,
  hour: number,
): WeatherHour[] {
  return hours.filter((row) => !(row.date === date && row.hour === hour));
}

/** weather.csv text exactly as the store writes it. */
export function weatherCsvOf(hours: readonly WeatherHour[]): string {
  return serializeWeather(hours);
}
