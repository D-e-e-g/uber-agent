import path from 'node:path';
import { WeatherHourSchema, type WeatherHour } from '../weather/schema.js';
import {
  csvLineOf,
  formatDecimal,
  parseNonnegativeDecimal,
  parseRows,
  parseSignedDecimal,
  parseWholeNumber,
  readOptionalFile,
  saveFilesAtomically,
  toCsv,
} from './csvFormat.js';

// The persistence layer for weather.csv (the live store and the committed
// golden/ fixture share the format). One row per local clock hour at the
// market coordinate, addressed by (date, hour). Numbers print as JavaScript
// renders them ("72", "68.2", "-4.5", "0") - the file is only ever written
// by this module, so that is the canonical form and serialize(load(x))
// reproduces x byte-for-byte. Loading validates every row through the zod
// schema so a hand-edited or corrupted file fails loudly at the boundary.

export const WEATHER_FILE = 'weather.csv';
const WEATHER_HEADER = 'date,hour,temp_f,apparent_f,precip_mm,wind_mph,wmo_code';

// --- serialization ---

function weatherHourToFields(hour: WeatherHour): string[] {
  return [
    hour.date,
    String(hour.hour),
    formatDecimal(hour.tempF, 'temp_f'),
    formatDecimal(hour.apparentF, 'apparent_f'),
    formatDecimal(hour.precipMm, 'precip_mm'),
    formatDecimal(hour.windMph, 'wind_mph'),
    String(hour.wmoCode),
  ];
}

/** Refuses (rather than writes) anything `loadWeather` would reject: a
 * measure with no plain-decimal form, or the same hour twice. */
export function serializeWeather(hours: readonly WeatherHour[]): string {
  rejectDuplicateHours(WEATHER_FILE, hours);
  return toCsv(WEATHER_HEADER, hours.map(weatherHourToFields));
}

// --- parsing ---

function weatherHourFromFields(fields: readonly string[]): WeatherHour {
  const [date, hour, tempF, apparentF, precipMm, windMph, wmoCode] = fields;
  return WeatherHourSchema.parse({
    date,
    hour: parseWholeNumber(hour ?? '', 'hour'),
    tempF: parseSignedDecimal(tempF ?? '', 'temp_f'),
    apparentF: parseSignedDecimal(apparentF ?? '', 'apparent_f'),
    precipMm: parseNonnegativeDecimal(precipMm ?? '', 'precip_mm'),
    windMph: parseNonnegativeDecimal(windMph ?? '', 'wind_mph'),
    wmoCode: parseWholeNumber(wmoCode ?? '', 'wmo_code'),
  });
}

/** The (date, hour) address of a row - the key merge replaces on and the
 * key a stored file must hold at most once. */
function hourKey(hour: WeatherHour): string {
  return `${hour.date} ${String(hour.hour)}`;
}

/** The same hour twice means a corrupt file (a hand-merge gone wrong) or a
 * batch that bypassed `mergeWeather`: refuse it naming both lines (the lines
 * the rows sit on, or would land on) rather than letting one row shadow the
 * other. */
function rejectDuplicateHours(file: string, hours: readonly WeatherHour[]): void {
  const firstLineByKey = new Map<string, number>();
  hours.forEach((hour, index) => {
    const key = hourKey(hour);
    const firstLine = firstLineByKey.get(key);
    if (firstLine !== undefined) {
      throw new Error(
        `${file}:${String(csvLineOf(index))}: duplicate hour ${key} (first seen on line ${String(firstLine)})`,
      );
    }
    firstLineByKey.set(key, csvLineOf(index));
  });
}

// --- load / merge / save ---

/** Load weather.csv from a data dir. A missing file means no weather yet;
 * a present file must validate row-by-row or loading fails with file:line. */
export async function loadWeather(dataDir: string): Promise<WeatherHour[]> {
  const text = await readOptionalFile(path.join(dataDir, WEATHER_FILE));
  if (text === null) return [];
  const hours = parseRows(WEATHER_FILE, text, WEATHER_HEADER, weatherHourFromFields);
  rejectDuplicateHours(WEATHER_FILE, hours);
  return hours;
}

function byDateThenHour(a: WeatherHour, b: WeatherHour): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  return a.hour - b.hour;
}

/**
 * Hour-level replace: every (date, hour) the incoming batch carries replaces
 * the stored row at that address; untouched hours survive as-is. Within the
 * incoming batch the last row for an address wins. Pure - both inputs stay
 * unmodified; the result is sorted by date then hour.
 */
export function mergeWeather(
  existing: readonly WeatherHour[],
  incoming: readonly WeatherHour[],
): WeatherHour[] {
  const merged = new Map(existing.map((hour) => [hourKey(hour), hour]));
  for (const hour of incoming) {
    merged.set(hourKey(hour), hour);
  }
  return [...merged.values()].sort(byDateThenHour);
}

/** Atomic save via the shared temp-then-rename publish. */
export async function saveWeather(dataDir: string, hours: readonly WeatherHour[]): Promise<void> {
  await saveFilesAtomically(dataDir, [{ file: WEATHER_FILE, content: serializeWeather(hours) }]);
}
