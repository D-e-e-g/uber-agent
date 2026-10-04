import path from 'node:path';
import { DAYS_FILE, loadDataStore } from '../store/csv.js';
import { loadWeather, mergeWeather, saveWeather, WEATHER_FILE } from '../store/weather.js';
import type { DaySummary } from '../schemas.js';
import { shiftIsoDate } from './localTime.js';
import { fetchWeatherRange, type OpenMeteoFetchLike } from './openMeteo.js';

// The fetch-weather command: resolve the local date range, fetch it from the
// archive, and hour-level merge it into the data dir's weather.csv. Unlike
// ingest it has no golden-dir guard: weather is public data, and writing
// golden/weather.csv through `--data golden` is how that fixture is made.

/** Earnings-day spillover (~4 AM) puts a day's last runs on the next
 * calendar date, so the default range reaches one day past the last day. */
const SPILLOVER_DAYS = 1;

export interface WeatherDateRange {
  /** First local date wanted, YYYY-MM-DD. */
  from: string;
  /** Last local date wanted, inclusive. */
  to: string;
}

export interface FetchWeatherOptions {
  dataDir: string;
  /** null = default from the store's days (first..last + spillover day). */
  range: WeatherDateRange | null;
  fetchFn?: OpenMeteoFetchLike;
}

export interface FetchWeatherResult {
  report: string;
}

function rangeOfStoredDays(dataRoot: string, days: readonly DaySummary[]): WeatherDateRange {
  const dates = days.map((day) => day.date).sort();
  const first = dates[0];
  const last = dates[dates.length - 1];
  if (first === undefined || last === undefined) {
    throw new Error(
      `no days in ${path.join(dataRoot, DAYS_FILE)} to take a weather range from - ` +
        'ingest a week first, or pass --from <YYYY-MM-DD> --to <YYYY-MM-DD>',
    );
  }
  return { from: first, to: shiftIsoDate(last, SPILLOVER_DAYS) };
}

/**
 * Fetch the range and merge it into weather.csv. Nothing is written unless
 * the whole range came back valid: the client refuses partial or drifted
 * answers (including the archive's ~5-day lag, naming the first unpublished
 * hour), and the save is atomic.
 */
export async function fetchWeather(options: FetchWeatherOptions): Promise<FetchWeatherResult> {
  const dataRoot = path.resolve(options.dataDir);
  const range = options.range ?? rangeOfStoredDays(dataRoot, (await loadDataStore(dataRoot)).days);
  const existing = await loadWeather(dataRoot);
  const fetched = await fetchWeatherRange({ ...range, fetchFn: options.fetchFn });
  await saveWeather(dataRoot, mergeWeather(existing, fetched));
  return {
    report:
      `Fetched ${String(fetched.length)} hourly rows for ${range.from}..${range.to} -> ` +
      path.join(dataRoot, WEATHER_FILE),
  };
}
