import type { DaySummary, Run } from '../schemas.js';
import {
  calendarDateOf,
  indexWeatherHours,
  weatherAddressOf,
  weatherForDay,
  weatherForRun,
} from '../weather/join.js';
import type { WeatherHour } from '../weather/schema.js';

// The weather half of the golden eval (the M3 exit test): every assembled run
// must find the hour it started in, and every earnings day must have its
// whole shift window (cutoff hour to cutoff hour, across midnight) in the
// store. A gap is a named FAIL, never a skip. The hours come from the
// committed golden/weather.csv - the eval never touches the network.

const HOURS_PER_DAY = 24;

export interface WeatherComparison {
  pass: boolean;
  /** Rows in the weather store the eval joined against. */
  hourCount: number;
  runsTotal: number;
  runsJoined: number;
  /** Runs whose start hour has no weather row, naming the address looked up. */
  unjoined: string[];
  /** Runs that started after midnight and so joined the next calendar date. */
  spilloverCount: number;
  daysTotal: number;
  daysCovered: number;
  /** Earnings days with fewer than 24 stored shift hours, with the count. */
  shortDays: string[];
}

function unjoinedLabel(run: Run): string {
  const address = weatherAddressOf(run);
  return `run ${run.earningsDate} ${run.startTime} ${run.merchant} -> no weather for ${address.date} ${String(address.hour)}`;
}

function isSpillover(run: Run): boolean {
  return calendarDateOf(run) !== run.earningsDate;
}

/** Join every run and every earnings day against the weather store and
 * account each gap by name. */
export function compareWeather(
  runs: readonly Run[],
  days: readonly DaySummary[],
  hours: readonly WeatherHour[],
): WeatherComparison {
  const index = indexWeatherHours(hours);
  const unjoined = runs.filter((run) => weatherForRun(run, index) === null).map(unjoinedLabel);
  const shortDays = days.flatMap((day) => {
    const stored = weatherForDay(day.date, index).length;
    return stored < HOURS_PER_DAY
      ? [`day ${day.date}: ${String(stored)}/${String(HOURS_PER_DAY)} hours`]
      : [];
  });
  return {
    pass: unjoined.length === 0 && shortDays.length === 0,
    hourCount: hours.length,
    runsTotal: runs.length,
    runsJoined: runs.length - unjoined.length,
    unjoined,
    spilloverCount: runs.filter(isSpillover).length,
    daysTotal: days.length,
    daysCovered: days.length - shortDays.length,
    shortDays,
  };
}

/** The one-line weather summary for the eval report. */
export function formatWeatherSummary(weather: WeatherComparison): string {
  return (
    `Weather: ${String(weather.hourCount)} stored hours; ` +
    `runs joined ${String(weather.runsJoined)}/${String(weather.runsTotal)} ` +
    `(${String(weather.spilloverCount)} spillover -> next calendar date); ` +
    `days fully covered ${String(weather.daysCovered)}/${String(weather.daysTotal)}`
  );
}

/** Every weather gap by name, for the report's detail section (empty on pass). */
export function formatWeatherGaps(weather: WeatherComparison): string[] {
  const lines: string[] = [];
  if (weather.unjoined.length > 0) {
    lines.push('Runs without weather:', ...weather.unjoined.map((item) => `  ${item}`));
  }
  if (weather.shortDays.length > 0) {
    lines.push('Earnings days missing hours:', ...weather.shortDays.map((item) => `  ${item}`));
  }
  return lines;
}
