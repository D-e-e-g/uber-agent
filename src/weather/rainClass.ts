import { classifyWmoCode, type WeatherCondition, type WeatherHour } from './schema.js';

// Sorts weather hours by what the driver's rain questions need ("does rain
// pay?"): whether anything fell, and whether to believe it.
//
// Vocabulary
// - rain class: dry / drizzle / snow / rain, read from an hour's WMO code
//   family - never from its mm. A run's summed mm cannot tell the two apart
//   (1.5 mm of drizzle over two hours vs one 1.5 mm rain hour), and a
//   per-hour floor in the gap the stored weeks happen to leave (drizzle up
//   to 1.0 mm, rain from 1.5 mm) would be a guess. The code family is the
//   archive's own cut.
// - drizzle: codes 51-57. Model output only: the archive is a reanalysis, and
//   stations have measured some of its drizzle hours dry. Reported apart from
//   rain, never counted as rain.
// - rain: liquid rain the model is confident in - rain, freezing rain, rain
//   showers, and thunderstorms.
// - snow: every snow code, kept out of rain and out of dry. Unvetted: no
//   snow hour is stored yet, so light snow has had no station comparison of
//   the kind that exposed drizzle.
// - wettest class: the class of a span of hours (a run's driven hours, a
//   shift) is its highest-ranked hour: one rain hour makes a rain run.

export type RainClass = 'dry' | 'drizzle' | 'snow' | 'rain';

const RAIN_CLASS_OF_CONDITION: Readonly<Record<WeatherCondition, RainClass>> = {
  clear: 'dry',
  cloudy: 'dry',
  fog: 'dry',
  drizzle: 'drizzle',
  rain: 'rain',
  storm: 'rain',
  snow: 'snow',
};

/** Driest to wettest. Liquid rain outranks snow, so a mixed run reads as rain. */
const RAIN_CLASSES_BY_WETNESS: readonly RainClass[] = ['dry', 'drizzle', 'snow', 'rain'];

/** The rain class of one WMO code. Throws on a code the schema would refuse. */
export function rainClassOfCode(wmoCode: number): RainClass {
  return RAIN_CLASS_OF_CONDITION[classifyWmoCode(wmoCode)];
}

/** The wettest class among a span of weather hours, or null for no hours -
 * no weather is not dry weather. */
export function wettestRainClass(hours: readonly WeatherHour[]): RainClass | null {
  if (hours.length === 0) return null;
  return hours
    .map((hour) => rainClassOfCode(hour.wmoCode))
    .reduce((wettest, rainClass) => (isWetterThan(rainClass, wettest) ? rainClass : wettest));
}

function isWetterThan(a: RainClass, b: RainClass): boolean {
  return RAIN_CLASSES_BY_WETNESS.indexOf(a) > RAIN_CLASSES_BY_WETNESS.indexOf(b);
}
