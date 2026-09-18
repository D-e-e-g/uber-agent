import { z } from 'zod';
import { MARKET_LATITUDE, MARKET_LONGITUDE, MARKET_TIMEZONE } from '../config.js';
import { describeZodIssues, IsoDateSchema } from '../schemas.js';
import { localDateHourOf, shiftIsoDate, type LocalDateHour } from './localTime.js';
import { WeatherHourSchema, type WeatherHour } from './schema.js';

// The Open-Meteo historical archive client (M3 D1): free, keyless, hourly.
// Network only through the injected fetch, so tests and CI replay the one
// committed fixture and never touch the API. The request asks for plain GMT
// epochs and the client resolves each hour to the market's local clock (see
// localTime.ts for why the API's own local labels cannot be trusted), and it
// widens the range one day each side so every local hour of the requested
// dates is covered whatever offset the archive slices the range with.

/** The slice of fetch's Response the client reads - injectable for tests. */
export interface OpenMeteoResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type OpenMeteoFetchLike = (
  url: string,
  init: { signal?: AbortSignal },
) => Promise<OpenMeteoResponseLike>;

export interface FetchWeatherRangeOptions {
  /** First local date wanted, YYYY-MM-DD. */
  from: string;
  /** Last local date wanted, inclusive. */
  to: string;
  fetchFn?: OpenMeteoFetchLike;
}

const ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
/** A few hundred rows of JSON; a hung socket must not stall a CLI run forever. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Days added on each side so the archive's offset choice never clips an edge hour. */
const RANGE_PADDING_DAYS = 1;

const HOURLY_FIELDS = [
  'temperature_2m',
  'apparent_temperature',
  'precipitation',
  'wind_speed_10m',
  'weather_code',
] as const;
type HourlyField = (typeof HOURLY_FIELDS)[number];

/** The units the request asks for, as the archive spells them back. A mismatch
 * means the request changed under us - refuse rather than store Celsius as F. */
const EXPECTED_UNITS: Readonly<Record<HourlyField, string>> = {
  temperature_2m: '°F',
  apparent_temperature: '°F',
  precipitation: 'mm',
  wind_speed_10m: 'mp/h',
  weather_code: 'wmo code',
};

// --- request ---

interface DateRange {
  from: string;
  to: string;
}

const DateRangeSchema = z.object({ from: IsoDateSchema, to: IsoDateSchema });

// IsoDateSchema enforces zero-padded YYYY-MM-DD, so string order is date order.
function parseRange(from: string, to: string): DateRange {
  const result = DateRangeSchema.safeParse({ from, to });
  if (!result.success) {
    throw new Error(`weather range rejected: ${describeZodIssues(result.error)}`);
  }
  const range = result.data;
  if (range.to < range.from) {
    throw new Error(`weather range rejected: to ${range.to} precedes from ${range.from}`);
  }
  return range;
}

function archiveRequestUrl(range: DateRange): string {
  const url = new URL(ARCHIVE_URL);
  url.search = new URLSearchParams({
    latitude: String(MARKET_LATITUDE),
    longitude: String(MARKET_LONGITUDE),
    start_date: shiftIsoDate(range.from, -RANGE_PADDING_DAYS),
    end_date: shiftIsoDate(range.to, RANGE_PADDING_DAYS),
    hourly: HOURLY_FIELDS.join(','),
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    precipitation_unit: 'mm',
    timezone: 'GMT',
    timeformat: 'unixtime',
  }).toString();
  return url.toString();
}

async function requestArchive(url: string, fetchFn: OpenMeteoFetchLike): Promise<unknown> {
  let response: OpenMeteoResponseLike;
  try {
    response = await fetchFn(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error: unknown) {
    throw new Error(`Open-Meteo request failed: ${messageOf(error)}`, { cause: error });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error: unknown) {
    throw new Error(`Open-Meteo response is not JSON: ${messageOf(error)}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(
      `Open-Meteo request failed with HTTP ${String(response.status)}: ${reasonOf(body)}`,
    );
  }
  return body;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ErrorBodySchema = z.object({ reason: z.string() });

function reasonOf(body: unknown): string {
  const result = ErrorBodySchema.safeParse(body);
  return result.success ? result.data.reason : 'no reason given';
}

// --- response ---

/** `null` is the archive's "not published yet" marker (it lags ~5 days). */
const readingColumn = z.array(z.number().nullable());

const ArchiveResponseSchema = z.object({
  hourly_units: z.object({
    temperature_2m: z.string(),
    apparent_temperature: z.string(),
    precipitation: z.string(),
    wind_speed_10m: z.string(),
    weather_code: z.string(),
  }),
  hourly: z.object({
    time: z.array(z.number()),
    temperature_2m: readingColumn,
    apparent_temperature: readingColumn,
    precipitation: readingColumn,
    wind_speed_10m: readingColumn,
    weather_code: readingColumn,
  }),
});
type ArchiveResponse = z.infer<typeof ArchiveResponseSchema>;
type HourlyColumns = ArchiveResponse['hourly'];

function parseArchive(body: unknown): ArchiveResponse {
  const result = ArchiveResponseSchema.safeParse(body);
  if (!result.success) {
    throw new Error(`Open-Meteo response rejected: ${describeZodIssues(result.error)}`);
  }
  const archive = result.data;
  for (const field of HOURLY_FIELDS) {
    const unit = archive.hourly_units[field];
    if (unit !== EXPECTED_UNITS[field]) {
      throw new Error(
        `Open-Meteo returned ${field} in ${unit}, expected ${EXPECTED_UNITS[field]} - the request's unit params changed`,
      );
    }
    const readings = archive.hourly[field].length;
    const times = archive.hourly.time.length;
    if (readings !== times) {
      throw new Error(
        `Open-Meteo response rejected: ${field} has ${String(readings)} readings for ${String(times)} times`,
      );
    }
  }
  return archive;
}

// --- mapping ---

interface LocatedHour extends LocalDateHour {
  index: number;
}

function readingAt(columns: HourlyColumns, field: HourlyField, located: LocatedHour): number {
  const value = columns[field][located.index];
  if (value === null || value === undefined) {
    throw new Error(
      `Open-Meteo has no ${field} reading for ${located.date} hour ${String(located.hour)} - the archive lags about five days, shorten the range`,
    );
  }
  // -0 has no place in the store (String(-0) is "0", so a reloaded row would
  // not compare strictly equal); `=== 0` is true for both zeros.
  return value === 0 ? 0 : value;
}

function weatherHourAt(columns: HourlyColumns, located: LocatedHour): WeatherHour {
  const result = WeatherHourSchema.safeParse({
    date: located.date,
    hour: located.hour,
    tempF: readingAt(columns, 'temperature_2m', located),
    apparentF: readingAt(columns, 'apparent_temperature', located),
    precipMm: readingAt(columns, 'precipitation', located),
    windMph: readingAt(columns, 'wind_speed_10m', located),
    wmoCode: readingAt(columns, 'weather_code', located),
  });
  if (!result.success) {
    throw new Error(
      `Open-Meteo reading for ${located.date} hour ${String(located.hour)} rejected: ${describeZodIssues(result.error)}`,
    );
  }
  return result.data;
}

/** Keep the requested local dates only, one row per (date, hour). Fall-back
 * repeats an hour: the first reading (daylight time) wins, the second is
 * dropped; spring-forward skips an hour and so does the result. */
function locateRequestedHours(columns: HourlyColumns, range: DateRange): LocatedHour[] {
  const seen = new Set<string>();
  return columns.time
    .map((epoch, index): LocatedHour => ({ index, ...localDateHourOf(epoch, MARKET_TIMEZONE) }))
    .filter((located) => located.date >= range.from && located.date <= range.to)
    .filter((located) => {
      const key = `${located.date} ${String(located.hour)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Fetch the market's hourly weather for the local dates `from`..`to`
 * (inclusive) from the Open-Meteo archive, as rows the weather store accepts. */
export async function fetchWeatherRange({
  from,
  to,
  fetchFn = globalThis.fetch,
}: FetchWeatherRangeOptions): Promise<WeatherHour[]> {
  const range = parseRange(from, to);
  const body = await requestArchive(archiveRequestUrl(range), fetchFn);
  const { hourly } = parseArchive(body);
  return locateRequestedHours(hourly, range).map((located) => weatherHourAt(hourly, located));
}
