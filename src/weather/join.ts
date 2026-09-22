import { daySortMinutes, MINUTES_PER_DAY, SPILLOVER_CUTOFF_MIN } from '../pipeline/assemble.js';
import type { Run } from '../schemas.js';
import { shiftIsoDate } from './localTime.js';
import { HOURS_PER_DAY, hourKey, type WeatherHour } from './schema.js';

// Joins runs to hourly weather across the earnings-day boundary. The app
// files post-midnight runs under the PRIOR evening's earnings day, so a run's
// weather lives on the calendar date its clock time actually happened on.
//
// Vocabulary
// - earnings date: the day the app files a run under (runs.csv earnings_date).
// - calendar date: the date the run's clock time really fell on.
// - spillover: a run whose clock time is before the cutoff - it belongs to
//   the prior evening's earnings day, so calendar date = earnings date + 1.
//   The cutoff is assemble's (daySortMinutes): the rule that orders rows
//   within a day and the rule that dates them can never disagree.

const MINUTES_PER_HOUR = 60;
/** Weather is addressed by whole hours, so the cutoff must stay hour-aligned. */
const SPILLOVER_CUTOFF_HOUR = SPILLOVER_CUTOFF_MIN / MINUTES_PER_HOUR;

/** The two fields of a run the join reads. */
export type RunClock = Pick<Run, 'earningsDate' | 'startTime'>;

/** Weather rows addressed by (date, hour) - build once, join many runs. */
export type WeatherIndex = ReadonlyMap<string, WeatherHour>;

export function indexWeatherHours(hours: readonly WeatherHour[]): WeatherIndex {
  return new Map(hours.map((hour) => [hourKey(hour), hour]));
}

/** Whether a run's clock time falls before the cutoff, so it was filed under
 * the prior evening's earnings day. */
export function isSpilloverRun(run: RunClock): boolean {
  return daySortMinutes(run.startTime) >= MINUTES_PER_DAY;
}

/** The calendar date a run's start time fell on: the earnings date, or the
 * day after it for a spillover run. */
export function calendarDateOf(run: RunClock): string {
  return isSpilloverRun(run) ? shiftIsoDate(run.earningsDate, 1) : run.earningsDate;
}

/** The clock hour (0-23) a run started in. */
function startHourOf(startTime: string): number {
  return Math.floor((daySortMinutes(startTime) % MINUTES_PER_DAY) / MINUTES_PER_HOUR);
}

/** The (date, hour) address a run's weather lives at: its calendar date and
 * the clock hour it started in. */
export function weatherAddressOf(run: RunClock): { date: string; hour: number } {
  return { date: calendarDateOf(run), hour: startHourOf(run.startTime) };
}

/** The weather of the hour a run started in, or null when the store has no
 * row for it (not fetched yet, or the hour a spring-forward skips) - the
 * caller decides how loud that is. */
export function weatherForRun(run: RunClock, index: WeatherIndex): WeatherHour | null {
  return index.get(hourKey(weatherAddressOf(run))) ?? null;
}

/** Every stored hour of one earnings day, in shift order: the earnings date
 * from the cutoff hour on, then the next calendar date before it. */
export function weatherForDay(earningsDate: string, index: WeatherIndex): WeatherHour[] {
  const nextDate = shiftIsoDate(earningsDate, 1);
  const addresses = Array.from({ length: HOURS_PER_DAY }, (_, offset) => {
    const hour = (SPILLOVER_CUTOFF_HOUR + offset) % HOURS_PER_DAY;
    return { date: hour >= SPILLOVER_CUTOFF_HOUR ? earningsDate : nextDate, hour };
  });
  return addresses.flatMap((address) => index.get(hourKey(address)) ?? []);
}
