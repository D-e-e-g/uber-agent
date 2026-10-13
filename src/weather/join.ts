import { DAY_START_MIN, daySortMinutes, MINUTES_PER_DAY } from '../dayBoundary.js';
import type { Run } from '../schemas.js';
import { shiftIsoDate, type LocalDateHour } from './localTime.js';
import { HOURS_PER_DAY, hourKey, type WeatherHour } from './schema.js';

// Joins runs to hourly weather across the earnings-day boundary. The app
// files post-midnight runs under the PRIOR evening's earnings day, so a run's
// weather lives on the calendar date its clock time actually happened on.
//
// Vocabulary
// - earnings date: the day the app files a run under (runs.csv earnings_date).
// - calendar date: the date the run's clock time really fell on.
// - spillover: a run whose clock time is before the day boundary (4 AM,
//   dayBoundary.ts) - it belongs to the prior evening's earnings day, so
//   calendar date = earnings date + 1. The boundary is daySortMinutes's: the
//   rule that orders rows within a day and the rule that dates them can
//   never disagree.
// - closing row: the weather row that describes clock hour H is the one
//   stamped H+1. Open-Meteo's precipitation is a "preceding hour sum" (row H
//   holds H-1:00..H:00) and its weather code is derived from that sum (every
//   stored row agrees), so the row stamped at a run's start describes the
//   hour BEFORE it. The row's temperature, feels-like and wind are instant
//   readings at its stamp - the end of the hour it closes.
// - driven hours: the clock hours a run's [start, start + duration) touches;
//   a 0-minute cancel still happened in its start minute. Minute resolution:
//   the app gives no start seconds and duration is rounded to the minute, so
//   a run within ~1 minute of a boundary may gain or lose that hour.
// Hours step on the local label grid. On the spring-forward night the row
// closing 1-2 AM (stamped 3 AM) is looked up as 2 AM, found missing, and the
// run joins null - loud, never guessed. On the fall-back night the store
// keeps one 1 AM row (the first), so a run in either pass of 1 AM is
// weathered by the 2 AM row: right for the second pass, one real hour late
// for the first - silent, and the app's "1:30 AM" cannot say which pass.

const MINUTES_PER_HOUR = 60;
/** Weather is addressed by whole hours, so the boundary must stay hour-aligned. */
const DAY_START_HOUR = DAY_START_MIN / MINUTES_PER_HOUR;
/** A canceled run drove 0 minutes but still happened in its start minute. */
const MIN_DRIVEN_MINUTES = 1;
/** Precipitation is summed in hundredths of a mm so 0.1 + 0.2 stays 0.3 (the
 * archive reports tenths). */
const PRECIP_STEPS_PER_MM = 100;

/** The two fields of a run that date it. */
export type RunClock = Pick<Run, 'earningsDate' | 'startTime'>;

/** The fields the weather join reads: when a run started and how long it drove. */
export type RunSpan = RunClock & Pick<Run, 'durationMin'>;

/** Weather rows addressed by (date, hour) - build once, join many runs. */
export type WeatherIndex = ReadonlyMap<string, WeatherHour>;

/** The weather a run drove through. */
export interface RunWeather {
  /** The closing row of every clock hour the run drove in, in time order. */
  hours: readonly WeatherHour[];
  /** Precipitation over those hours, mm (drizzle included - the class, not the
   * amount, says whether it was rain): the sum of their preceding-hour totals. */
  precipMm: number;
}

export function indexWeatherHours(hours: readonly WeatherHour[]): WeatherIndex {
  return new Map(hours.map((hour) => [hourKey(hour), hour]));
}

/** Whether a run's clock time falls before the day boundary, so it was filed
 * under the prior evening's earnings day. */
export function isSpilloverRun(run: RunClock): boolean {
  return daySortMinutes(run.startTime) >= MINUTES_PER_DAY;
}

/** The calendar date a run's start time fell on: the earnings date, or the
 * day after it for a spillover run. */
export function calendarDateOf(run: RunClock): string {
  return isSpilloverRun(run) ? shiftIsoDate(run.earningsDate, 1) : run.earningsDate;
}

/** Minutes after midnight of the run's calendar date, 0-1439. */
export function clockMinuteOf(run: RunClock): number {
  return daySortMinutes(run.startTime) % MINUTES_PER_DAY;
}

/** The clock hour of the run's start, 0-23. */
export function clockHourOf(run: RunClock): number {
  return Math.floor(clockMinuteOf(run) / MINUTES_PER_HOUR);
}

/** The row closing clock hour `clockHour` counted from `date`'s midnight
 * (24 and up run into the following dates). */
function closingRowOf(date: string, clockHour: number): LocalDateHour {
  const closingHour = clockHour + 1;
  return {
    date: shiftIsoDate(date, Math.floor(closingHour / HOURS_PER_DAY)),
    hour: closingHour % HOURS_PER_DAY,
  };
}

/** The (date, hour) addresses of the rows closing every clock hour a run
 * drove in, in time order. */
export function weatherAddressesOf(run: RunSpan): LocalDateHour[] {
  const startMinute = clockMinuteOf(run);
  const lastMinute = startMinute + Math.max(run.durationMin, MIN_DRIVEN_MINUTES) - 1;
  const firstHour = clockHourOf(run);
  const lastHour = Math.floor(lastMinute / MINUTES_PER_HOUR);
  const date = calendarDateOf(run);
  return Array.from({ length: lastHour - firstHour + 1 }, (_, offset) =>
    closingRowOf(date, firstHour + offset),
  );
}

/** Precipitation over a span of rows, mm, summed in hundredths (see PRECIP_STEPS_PER_MM). */
export function totalPrecipMm(hours: readonly WeatherHour[]): number {
  const steps = hours.reduce(
    (sum, hour) => sum + Math.round(hour.precipMm * PRECIP_STEPS_PER_MM),
    0,
  );
  return steps / PRECIP_STEPS_PER_MM;
}

/** The weather of the hours a run drove in, or null when the store lacks any
 * of them (not fetched yet, or the hour a spring-forward skips) - the caller
 * decides how loud that is. */
export function weatherForRun(run: RunSpan, index: WeatherIndex): RunWeather | null {
  const addresses = weatherAddressesOf(run);
  const hours = addresses.flatMap((address) => index.get(hourKey(address)) ?? []);
  if (hours.length < addresses.length) return null;
  return { hours, precipMm: totalPrecipMm(hours) };
}

/** The rows closing every clock hour of one earnings day's shift window
 * (boundary to boundary), in shift order: the earnings date from the hour
 * after the boundary on, then the next calendar date through the boundary
 * hour. */
export function weatherForDay(earningsDate: string, index: WeatherIndex): WeatherHour[] {
  const addresses = Array.from({ length: HOURS_PER_DAY }, (_, offset) =>
    closingRowOf(earningsDate, DAY_START_HOUR + offset),
  );
  return addresses.flatMap((address) => index.get(hourKey(address)) ?? []);
}
