import { z } from 'zod';
import { MARKET_LATITUDE, MARKET_LONGITUDE, MARKET_TIMEZONE } from '../config.js';
import { errorMessageOf } from '../errors.js';
import { describeZodIssues, IsoDateSchema } from '../schemas.js';
import { localDateHourOf, shiftIsoDate, type LocalDateHour } from './localTime.js';
import { hourKey, WeatherHourSchema, type WeatherHour } from './schema.js';

// The Open-Meteo historical archive client (M3 D1): free, keyless, hourly.
// Network only through the injected fetch, so tests and CI replay the one
// committed fixture and never touch the API. The request asks for plain GMT
// epochs and the client resolves each hour to the market's local clock (see
// localTime.ts for why the API's own local labels cannot be trusted), and it
// widens the request one day each side because the archive slices the range
// by UTC day while the dates wanted are local days. Asking in GMT also makes
// the answer's shape fully predictable - one epoch per hour of the requested
// UTC days, in order - and the client refuses anything else, so a truncated
// or reshuffled answer can never land as a partial day.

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
/** Days added on each side so UTC-day slicing never clips a local edge hour. */
const RANGE_PADDING_DAYS = 1;
const SECONDS_PER_HOUR = 3600;
const MS_PER_SECOND = 1000;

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

/** The UTC days actually requested: the local range padded one day each side. */
interface RequestWindow {
  startDate: string;
  endDate: string;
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

function windowOf(range: DateRange): RequestWindow {
  return {
    startDate: shiftIsoDate(range.from, -RANGE_PADDING_DAYS),
    endDate: shiftIsoDate(range.to, RANGE_PADDING_DAYS),
  };
}

function archiveRequestUrl(window: RequestWindow): string {
  const url = new URL(ARCHIVE_URL);
  url.search = new URLSearchParams({
    latitude: String(MARKET_LATITUDE),
    longitude: String(MARKET_LONGITUDE),
    start_date: window.startDate,
    end_date: window.endDate,
    hourly: HOURLY_FIELDS.join(','),
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    precipitation_unit: 'mm',
    timezone: 'GMT',
    timeformat: 'unixtime',
  }).toString();
  return url.toString();
}

/** Names both the local range asked for and the padded UTC days actually
 * sent: the archive's own refusals quote the padded dates, which the caller
 * never typed. */
function describeRequest(range: DateRange, window: RequestWindow): string {
  return (
    `local ${range.from}..${range.to} ` +
    `(sent padded as UTC days ${window.startDate}..${window.endDate})`
  );
}

async function requestArchive(
  url: string,
  fetchFn: OpenMeteoFetchLike,
  asked: string,
): Promise<unknown> {
  let response: OpenMeteoResponseLike;
  try {
    response = await fetchFn(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`Open-Meteo request timed out after ${String(REQUEST_TIMEOUT_MS)}ms`, {
        cause: error,
      });
    }
    throw new Error(`Open-Meteo request failed: ${errorMessageOf(error)}`, { cause: error });
  }
  if (!response.ok) {
    // An error body is JSON on a good day ({"error":true,"reason":...}) and an
    // HTML page on a bad one; the status is the fact either way.
    const body = await response.json().catch(() => null);
    throw new Error(
      `Open-Meteo request for ${asked} failed with HTTP ${String(response.status)}: ${reasonOf(body)}`,
    );
  }
  try {
    return await response.json();
  } catch (error: unknown) {
    throw new Error(`Open-Meteo response is not JSON: ${errorMessageOf(error)}`, {
      cause: error,
    });
  }
}

const ErrorBodySchema = z.object({ reason: z.string() });

function reasonOf(body: unknown): string {
  const result = ErrorBodySchema.safeParse(body);
  return result.success ? result.data.reason : 'no reason given';
}

// --- response ---

/** `null` is the archive's "not published yet" marker (it lags ~5 days). */
const readingColumn = z.array(z.number().nullable());

// The literals pin the design's premise: epochs are true UTC (offset 0), so
// the local clock is resolved here and nowhere else.
const ArchiveResponseSchema = z.object({
  utc_offset_seconds: z.literal(0),
  hourly_units: z.object({
    time: z.literal('unixtime'),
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

/** Every hour of the window's UTC days, in order - the only `time` column a
 * GMT request can legitimately come back with. */
function expectedEpochGrid(window: RequestWindow): number[] {
  const first = Date.parse(`${window.startDate}T00:00:00Z`) / MS_PER_SECOND;
  const last = Date.parse(`${window.endDate}T23:00:00Z`) / MS_PER_SECOND;
  const count = (last - first) / SECONDS_PER_HOUR + 1;
  return Array.from({ length: count }, (_, index) => first + index * SECONDS_PER_HOUR);
}

function rejectOffGridEpochs(times: readonly number[], window: RequestWindow): void {
  const grid = expectedEpochGrid(window);
  if (times.length !== grid.length) {
    throw new Error(
      `Open-Meteo response rejected: expected ${String(grid.length)} hourly epochs from ${window.startDate}T00:00Z, got ${String(times.length)}`,
    );
  }
  const offGrid = times.findIndex((epoch, index) => epoch !== grid[index]);
  if (offGrid !== -1) {
    throw new Error(
      `Open-Meteo response rejected: epoch at index ${String(offGrid)} is ${String(times[offGrid])}, expected ${String(grid[offGrid])}`,
    );
  }
}

function rejectUnitAndShapeDrift(archive: ArchiveResponse): void {
  const times = archive.hourly.time.length;
  for (const field of HOURLY_FIELDS) {
    const unit = archive.hourly_units[field];
    if (unit !== EXPECTED_UNITS[field]) {
      throw new Error(
        `Open-Meteo returned ${field} in ${unit}, expected ${EXPECTED_UNITS[field]} - the request's unit params changed`,
      );
    }
    const readings = archive.hourly[field].length;
    if (readings !== times) {
      throw new Error(
        `Open-Meteo response rejected: ${field} has ${String(readings)} readings for ${String(times)} times`,
      );
    }
  }
}

function parseArchive(body: unknown, window: RequestWindow): ArchiveResponse {
  const result = ArchiveResponseSchema.safeParse(body);
  if (!result.success) {
    throw new Error(`Open-Meteo response rejected: ${describeZodIssues(result.error)}`);
  }
  rejectUnitAndShapeDrift(result.data);
  rejectOffGridEpochs(result.data.hourly.time, window);
  return result.data;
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

/** Keep the requested local dates only, one row per (date, hour). The epochs
 * are on the verified ascending grid, so fall-back's repeated 1 AM keeps its
 * first reading (the daylight-time one); spring-forward skips an hour and so
 * does the result. */
function locateRequestedHours(columns: HourlyColumns, range: DateRange): LocatedHour[] {
  const firstByKey = new Map<string, LocatedHour>();
  columns.time
    .map((epoch, index): LocatedHour => ({ index, ...localDateHourOf(epoch, MARKET_TIMEZONE) }))
    .filter((located) => located.date >= range.from && located.date <= range.to)
    .forEach((located) => {
      const key = hourKey(located);
      if (!firstByKey.has(key)) firstByKey.set(key, located);
    });
  return [...firstByKey.values()];
}

/** Fetch the market's hourly weather for the local dates `from`..`to`
 * (inclusive) from the Open-Meteo archive, as rows the weather store accepts. */
export async function fetchWeatherRange({
  from,
  to,
  fetchFn = globalThis.fetch,
}: FetchWeatherRangeOptions): Promise<WeatherHour[]> {
  const range = parseRange(from, to);
  const window = windowOf(range);
  const body = await requestArchive(
    archiveRequestUrl(window),
    fetchFn,
    describeRequest(range, window),
  );
  const { hourly } = parseArchive(body, window);
  return locateRequestedHours(hourly, range).map((located) => weatherHourAt(hourly, located));
}
