import { z } from 'zod';
import { IsoDateSchema } from '../schemas.js';

/** The condition classes the driver's questions reason about ("does rain
 * pay?"). Derived from the raw WMO code at read time, never stored. */
export type WeatherCondition = 'clear' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'storm';

/** Every WMO weather code Open-Meteo's archive emits, mapped to its class.
 * Drizzle (51-57, freezing included) is its own class, never rain: the
 * archive's drizzle hours are model output that stations have measured dry.
 * Freezing rain counts as rain (wet road either way); snow grains and snow
 * showers count as snow; thunderstorm with or without hail is storm.
 * The schema below admits exactly these keys, so `classifyWmoCode` is total
 * over validated rows and loud on anything else. */
const WMO_CONDITIONS: ReadonlyMap<number, WeatherCondition> = new Map<number, WeatherCondition>([
  [0, 'clear'], // clear sky
  [1, 'clear'], // mainly clear
  [2, 'cloudy'], // partly cloudy
  [3, 'cloudy'], // overcast
  [45, 'fog'],
  [48, 'fog'], // depositing rime fog
  [51, 'drizzle'], // drizzle: light
  [53, 'drizzle'], // drizzle: moderate
  [55, 'drizzle'], // drizzle: dense
  [56, 'drizzle'], // freezing drizzle: light
  [57, 'drizzle'], // freezing drizzle: dense
  [61, 'rain'], // rain: slight
  [63, 'rain'], // rain: moderate
  [65, 'rain'], // rain: heavy
  [66, 'rain'], // freezing rain: light
  [67, 'rain'], // freezing rain: heavy
  [71, 'snow'], // snow fall: slight
  [73, 'snow'], // snow fall: moderate
  [75, 'snow'], // snow fall: heavy
  [77, 'snow'], // snow grains
  [80, 'rain'], // rain showers: slight
  [81, 'rain'], // rain showers: moderate
  [82, 'rain'], // rain showers: violent
  [85, 'snow'], // snow showers: slight
  [86, 'snow'], // snow showers: heavy
  [95, 'storm'], // thunderstorm
  [96, 'storm'], // thunderstorm with slight hail
  [99, 'storm'], // thunderstorm with heavy hail
]);

const isKnownWmoCode = (code: number): boolean => WMO_CONDITIONS.has(code);
const UNKNOWN_WMO_CODE_MESSAGE = 'unknown WMO weather code';

/** Weather is addressed by whole local hours: 24 per calendar date. */
export const HOURS_PER_DAY = 24;
const LAST_HOUR_OF_DAY = HOURS_PER_DAY - 1;
// Temperatures may be negative; precipitation and wind cannot. zod's number
// already refuses NaN, Infinity, and null (Open-Meteo's missing-value marker),
// so no extra finiteness guard is needed - zod 4's .finite() is a no-op.
const temperatureF = z.number();
const nonnegativeMeasure = z.number().nonnegative();

/** One row of weather.csv: one clock hour at the market coordinate. `hour`
 * is the LOCAL hour (market timezone), 0-23, so a row is addressed by the
 * same (date, hour) a run's calendar timestamp resolves to. */
export const WeatherHourSchema = z.object({
  date: IsoDateSchema,
  hour: z.number().int().min(0).max(LAST_HOUR_OF_DAY),
  tempF: temperatureF,
  apparentF: temperatureF,
  precipMm: nonnegativeMeasure,
  windMph: nonnegativeMeasure,
  wmoCode: z.number().int().refine(isKnownWmoCode, { message: UNKNOWN_WMO_CODE_MESSAGE }),
});
export type WeatherHour = z.infer<typeof WeatherHourSchema>;

/** The (date, hour) address of a weather row - the key the store merges and
 * dedupes on, and the key the archive client resolves each epoch to. */
export function hourKey(hour: { date: string; hour: number }): string {
  return `${hour.date} ${String(hour.hour)}`;
}

/** Pure mapping from a raw WMO code to its condition class. Throws on a code
 * the schema would refuse, so an unvalidated code can never read as weather. */
export function classifyWmoCode(code: number): WeatherCondition {
  const condition = WMO_CONDITIONS.get(code);
  if (condition === undefined) {
    throw new Error(`${UNKNOWN_WMO_CODE_MESSAGE} ${String(code)}`);
  }
  return condition;
}
