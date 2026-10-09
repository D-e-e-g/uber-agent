import { daySortMinutes, MINUTES_PER_DAY, weekdayOf } from '../pipeline/assemble.js';
import type { DaySummary, Run, WeekSummary } from '../schemas.js';
import { byDateThenStartTime, type DataStore } from '../store/csv.js';
import { byDateThenHour } from '../store/weather.js';
import {
  calendarDateOf,
  indexWeatherHours,
  isSpilloverRun,
  totalPrecipMm,
  weatherForDay,
  weatherForRun,
  type WeatherIndex,
} from '../weather/join.js';
import { rainClassOfCode, wettestRainClass, type RainClass } from '../weather/rainClass.js';
import { HOURS_PER_DAY, hourKey, WeatherHourSchema, type WeatherHour } from '../weather/schema.js';
import { zoneLabelOf, type ZoneQuality } from './zoneLabels.js';

// The read model's row sets: every --data dir merged into run, day, and week
// rows with every derived column computed here, by the existing rules, so the
// query layer never re-derives a domain rule in SQL.
//
// Vocabulary
// - source: one --data dir already loaded - its three store CSVs plus its
//   weather.csv - with a label (the dir) for error messages.
// - row: one object per table row; its keys are the SQL column names.
// - not known: SQL NULL, in every column (driver, 2026-10-09). A zone that
//   cannot be read is a null zone AND a null quality; a run or shift the
//   weather store does not fully cover has null weather columns. Never a
//   sentinel string, never a partial sum.
// - gap to next: the next run's start minus this run's end, in minutes,
//   within one earnings day in start order (the day-sort clock, so a
//   spillover run follows the evening); null for the day's last run. The
//   capability test's allowed proxy for dead time between runs. Negative
//   when the next run was accepted before this one ended (stacked offers:
//   16 of the 61 golden runs), so dead time is MAX(gap, 0), never the sum.
// - run id: a run's 1-based position in this dataset's order. Rebuilt every
//   session from the CSVs, so it is a handle within one session, never a
//   stable key across sessions.
// - shift window: the 24 weather rows closing an earnings day's clock hours
//   from the cutoff to the next cutoff (weatherForDay).

const MINUTES_PER_HOUR = 60;

/** One --data dir already loaded. */
export interface DatasetSource {
  readonly label: string;
  readonly store: DataStore;
  readonly weather: readonly WeatherHour[];
}

export interface RunRow {
  /** Position in this dataset's order (earnings day, then start); a
   * within-session handle, not a stable key. */
  run_id: number;
  /** The day the app files the run under. */
  earnings_date: string;
  /** Weekday of the earnings date. */
  day_of_week: string;
  /** The date the clock time really fell on: earnings date, or the day
   * after it for a spillover run. */
  calendar_date: string;
  start_time: string;
  /** Minutes after the CALENDAR date's midnight, 0-1439 (a 1:00 AM
   * spillover run is 60, on the day after its earnings date). */
  start_minute: number;
  /** The clock hour of start_minute, 0-23. */
  start_hour: number;
  /** 1 when the clock time is before the cutoff, so the run was filed under
   * the prior evening's earnings day. */
  is_spillover: 0 | 1;
  merchant: string;
  type: string;
  status: string;
  duration_min: number;
  miles: number;
  total_cents: number;
  tip_cents: number;
  toll_cents: number;
  dropoff_address: string;
  /** Where the run ended, read from the dropoff address; null when no zone
   * could be read. */
  dropoff_zone: string | null;
  /** How fine dropoff_zone is; null exactly when dropoff_zone is null. */
  zone_quality: Exclude<ZoneQuality, 'none'> | null;
  /** The zone of the pickup address the app prints as merchant on most
   * canceled runs; null when the merchant is a store name. Carries no
   * quality column. */
  pickup_zone: string | null;
  /** Next run's start minus this run's end, same earnings day; null for the
   * day's last run; negative when the next run was accepted before this one
   * ended. */
  gap_to_next_min: number | null;
  /** Precipitation over the hours the run drove, mm; null with weather
   * missing for any of them. */
  precip_mm: number | null;
  /** The wettest class among the hours the run drove; null without weather. */
  rain_class: RainClass | null;
  /** Instant readings at the close of the run's first driven hour (up to
   * 59 minutes after its start); null without weather. */
  temp_f: number | null;
  apparent_f: number | null;
  wind_mph: number | null;
}

export interface DayRow {
  date: string;
  day_of_week: string;
  online_min: number;
  active_min: number;
  /** online_min - active_min. */
  dead_min: number;
  uber_trip_count: number;
  completed_runs: number;
  net_fare_cents: number;
  other_earnings_cents: number;
  tip_cents: number;
  total_cents: number;
  /** Over the shift window's 24 rows; all three null unless every row is
   * stored - never a partial sum. */
  shift_precip_mm: number | null;
  shift_rain_hours: number | null;
  shift_drizzle_hours: number | null;
}

export interface WeekRow {
  week_start: string;
  week_end: string;
  online_min: number;
  active_min: number;
  uber_trip_count: number;
  net_fare_cents: number;
  other_earnings_cents: number;
  tip_cents: number;
  total_cents: number;
  points: number;
}

export interface Dataset {
  readonly runs: readonly RunRow[];
  readonly days: readonly DayRow[];
  readonly weeks: readonly WeekRow[];
  /** The merged weather hours, sorted by date then hour. */
  readonly weather: readonly WeatherHour[];
}

// --- merging sources ---

/** The earnings-day and pay-week keys one source claims. */
function earningsKeysOf(store: DataStore): string[] {
  return [
    ...store.runs.map((run) => `earnings date ${run.earningsDate}`),
    ...store.days.map((day) => `earnings date ${day.date}`),
    ...store.weeks.map((week) => `week ${week.weekStart}`),
  ];
}

/** Two sources may never both hold an earnings day (via runs or day
 * summaries) or a pay week: the store has no rule for choosing between
 * them. A source is its position, not its label - the same dir given twice
 * is two sources. */
function rejectOverlappingEarnings(sources: readonly DatasetSource[]): void {
  const ownerByKey = new Map<string, number>();
  sources.forEach((source, position) => {
    for (const key of earningsKeysOf(source.store)) {
      const owner = ownerByKey.get(key) ?? position;
      if (owner !== position) {
        throw new Error(`${key} is in both ${sources[owner]?.label ?? ''} and ${source.label}`);
      }
      ownerByKey.set(key, position);
    }
  });
}

const WEATHER_FIELDS = Object.keys(WeatherHourSchema.shape) as (keyof WeatherHour)[];

/** The first field two readings of one hour disagree on, or null when they
 * agree on every field the schema declares. */
function differingField(a: WeatherHour, b: WeatherHour): keyof WeatherHour | null {
  return WEATHER_FIELDS.find((field) => a[field] !== b[field]) ?? null;
}

/** Weather merges by (date, hour): the same reading in two dirs is one row
 * (the live store repeats the golden week's hours byte for byte); a
 * different reading for the same hour is refused naming both dirs. */
function mergeWeather(sources: readonly DatasetSource[]): WeatherHour[] {
  const byKey = new Map<string, { hour: WeatherHour; label: string }>();
  for (const { label, weather } of sources) {
    for (const hour of weather) {
      const key = hourKey(hour);
      const seen = byKey.get(key);
      if (seen === undefined) {
        byKey.set(key, { hour, label });
      } else {
        const field = differingField(seen.hour, hour);
        if (field !== null) {
          throw new Error(
            `weather hour ${key} differs between ${seen.label} and ${label}: ${field} ${String(seen.hour[field])} vs ${String(hour[field])}`,
          );
        }
      }
    }
  }
  return [...byKey.values()].map((entry) => entry.hour).sort(byDateThenHour);
}

// --- run rows ---

type RunWeatherColumns = Pick<
  RunRow,
  'precip_mm' | 'rain_class' | 'temp_f' | 'apparent_f' | 'wind_mph'
>;

const NO_RUN_WEATHER: RunWeatherColumns = {
  precip_mm: null,
  rain_class: null,
  temp_f: null,
  apparent_f: null,
  wind_mph: null,
};

/** Precipitation and class over the hours the run drove; the instant
 * readings are those of the row closing its first driven hour. */
function runWeatherColumns(run: Run, index: WeatherIndex): RunWeatherColumns {
  const weather = weatherForRun(run, index);
  const first = weather?.hours[0];
  if (weather === null || first === undefined) return NO_RUN_WEATHER;
  return {
    precip_mm: weather.precipMm,
    rain_class: wettestRainClass(weather.hours),
    temp_f: first.tempF,
    apparent_f: first.apparentF,
    wind_mph: first.windMph,
  };
}

type ZoneColumns = Pick<RunRow, 'dropoff_zone' | 'zone_quality'>;

/** The zone label at the table boundary: no zone is a null zone and a null
 * quality, never the TypeScript 'none'. */
function zoneColumns(address: string): ZoneColumns {
  const label = zoneLabelOf(address);
  return label.quality === 'none'
    ? { dropoff_zone: null, zone_quality: null }
    : { dropoff_zone: label.zone, zone_quality: label.quality };
}

/** Minutes from this run's end to the next run's start on the same earnings
 * day, on the day-sort clock; null when there is no next run that day. */
function gapToNext(run: Run, next: Run | undefined): number | null {
  if (next === undefined || next.earningsDate !== run.earningsDate) return null;
  return daySortMinutes(next.startTime) - (daySortMinutes(run.startTime) + run.durationMin);
}

function runRowOf(run: Run, runId: number, next: Run | undefined, index: WeatherIndex): RunRow {
  const startMinute = daySortMinutes(run.startTime) % MINUTES_PER_DAY;
  return {
    run_id: runId,
    earnings_date: run.earningsDate,
    day_of_week: weekdayOf(run.earningsDate),
    calendar_date: calendarDateOf(run),
    start_time: run.startTime,
    start_minute: startMinute,
    start_hour: Math.floor(startMinute / MINUTES_PER_HOUR),
    is_spillover: isSpilloverRun(run) ? 1 : 0,
    merchant: run.merchant,
    type: run.type,
    status: run.status,
    duration_min: run.durationMin,
    miles: run.miles,
    total_cents: run.totalCents,
    tip_cents: run.tipCents,
    toll_cents: run.tollCents,
    dropoff_address: run.dropoffArea,
    ...zoneColumns(run.dropoffArea),
    pickup_zone: zoneLabelOf(run.merchant).zone,
    gap_to_next_min: gapToNext(run, next),
    ...runWeatherColumns(run, index),
  };
}

function runRowsOf(runs: readonly Run[], index: WeatherIndex): RunRow[] {
  const ordered = [...runs].sort(byDateThenStartTime);
  return ordered.map((run, position) => runRowOf(run, position + 1, ordered[position + 1], index));
}

// --- day and week rows ---

type ShiftWeatherColumns = Pick<
  DayRow,
  'shift_precip_mm' | 'shift_rain_hours' | 'shift_drizzle_hours'
>;

const NO_SHIFT_WEATHER: ShiftWeatherColumns = {
  shift_precip_mm: null,
  shift_rain_hours: null,
  shift_drizzle_hours: null,
};

/** The shift window's rain, or all null unless every one of its 24 rows is
 * stored: a partial sum would read as a drier shift than was driven. */
function shiftWeatherColumns(date: string, index: WeatherIndex): ShiftWeatherColumns {
  const hours = weatherForDay(date, index);
  if (hours.length < HOURS_PER_DAY) return NO_SHIFT_WEATHER;
  const classes = hours.map((hour) => rainClassOfCode(hour.wmoCode));
  return {
    shift_precip_mm: totalPrecipMm(hours),
    shift_rain_hours: classes.filter((rainClass) => rainClass === 'rain').length,
    shift_drizzle_hours: classes.filter((rainClass) => rainClass === 'drizzle').length,
  };
}

function dayRowOf(day: DaySummary, index: WeatherIndex): DayRow {
  return {
    date: day.date,
    day_of_week: day.dayOfWeek,
    online_min: day.onlineMin,
    active_min: day.activeMin,
    dead_min: day.onlineMin - day.activeMin,
    uber_trip_count: day.uberTripCount,
    completed_runs: day.completedRuns,
    net_fare_cents: day.netFareCents,
    other_earnings_cents: day.otherEarningsCents,
    tip_cents: day.tipCents,
    total_cents: day.totalCents,
    ...shiftWeatherColumns(day.date, index),
  };
}

function weekRowOf(week: WeekSummary): WeekRow {
  return {
    week_start: week.weekStart,
    week_end: week.weekEnd,
    online_min: week.onlineMin,
    active_min: week.activeMin,
    uber_trip_count: week.uberTripCount,
    net_fare_cents: week.netFareCents,
    other_earnings_cents: week.otherEarningsCents,
    tip_cents: week.tipCents,
    total_cents: week.totalCents,
    points: week.points,
  };
}

function byDate(a: DaySummary, b: DaySummary): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

function byWeekStart(a: WeekSummary, b: WeekSummary): number {
  return a.weekStart < b.weekStart ? -1 : a.weekStart > b.weekStart ? 1 : 0;
}

// --- entry point ---

/** Pure: the sources stay unmodified. Refuses an earnings day or pay week
 * claimed by two sources, and a weather hour they read differently. */
export function buildDataset(sources: readonly DatasetSource[]): Dataset {
  rejectOverlappingEarnings(sources);
  const weather = mergeWeather(sources);
  const index = indexWeatherHours(weather);
  const runs = sources.flatMap((source) => source.store.runs);
  const days = sources.flatMap((source) => source.store.days);
  const weeks = sources.flatMap((source) => source.store.weeks);
  return {
    runs: runRowsOf(runs, index),
    days: [...days].sort(byDate).map((day) => dayRowOf(day, index)),
    weeks: [...weeks].sort(byWeekStart).map(weekRowOf),
    weather,
  };
}
