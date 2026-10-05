import { beforeAll, describe, expect, it } from 'vitest';
import { GOLDEN_DATA_DIR } from '../../src/config.js';
import type { Run } from '../../src/schemas.js';
import { loadDataStore } from '../../src/store/csv.js';
import { loadWeather } from '../../src/store/weather.js';
import { indexWeatherHours, weatherForRun, type WeatherIndex } from '../../src/weather/join.js';
import { rainClassOfCode, wettestRainClass } from '../../src/weather/rainClass.js';
import { hourKey, type WeatherHour } from '../../src/weather/schema.js';

describe('rainClassOfCode', () => {
  // Every code the archive can emit: the complete rule, not a sample.
  it.each([
    [0, 'dry'], // clear
    [1, 'dry'],
    [2, 'dry'], // cloudy
    [3, 'dry'],
    [45, 'dry'], // fog
    [48, 'dry'],
    [51, 'drizzle'],
    [53, 'drizzle'],
    [55, 'drizzle'],
    [56, 'drizzle'], // freezing drizzle
    [57, 'drizzle'],
    [61, 'rain'],
    [63, 'rain'],
    [65, 'rain'],
    [66, 'rain'], // freezing rain
    [67, 'rain'],
    [71, 'snow'],
    [73, 'snow'],
    [75, 'snow'],
    [77, 'snow'], // snow grains
    [80, 'rain'], // rain showers
    [81, 'rain'],
    [82, 'rain'],
    [85, 'snow'], // snow showers
    [86, 'snow'],
    [95, 'rain'], // thunderstorm
    [96, 'rain'],
    [99, 'rain'],
  ])('reads WMO code %s as %s', (code, rainClass) => {
    expect(rainClassOfCode(code)).toBe(rainClass);
  });

  it('throws on a code outside the known set, naming the code', () => {
    expect(() => rainClassOfCode(42)).toThrow(/unknown WMO weather code 42/);
  });
});

describe('wettestRainClass', () => {
  const hourOf = (wmoCode: number): WeatherHour => ({
    date: '2026-01-01',
    hour: 0,
    tempF: 40,
    apparentF: 40,
    precipMm: 0,
    windMph: 0,
    wmoCode,
  });

  it('is dry only when every hour is dry', () => {
    expect(wettestRainClass([hourOf(0), hourOf(3)])).toBe('dry');
  });

  it('lets one drizzle hour outrank dry hours', () => {
    expect(wettestRainClass([hourOf(0), hourOf(51), hourOf(2)])).toBe('drizzle');
  });

  it('lets one rain hour outrank drizzle hours, whatever the order', () => {
    expect(wettestRainClass([hourOf(61), hourOf(55)])).toBe('rain');
    expect(wettestRainClass([hourOf(55), hourOf(61)])).toBe('rain');
  });

  it('ranks snow above drizzle and below rain', () => {
    expect(wettestRainClass([hourOf(53), hourOf(73)])).toBe('snow');
    expect(wettestRainClass([hourOf(73), hourOf(63)])).toBe('rain');
  });

  it('has no class for no hours', () => {
    expect(wettestRainClass([])).toBeNull();
  });
});

// The committed golden week's own drizzle and rain hours (WMO counts in
// golden/weather.csv: 51 x10, 53 x1, 55 x1, 61 x3), pinned by hand.
describe('rain class over the golden week', () => {
  let runs: readonly Run[];
  let index: WeatherIndex;

  beforeAll(async () => {
    runs = (await loadDataStore(GOLDEN_DATA_DIR)).runs;
    index = indexWeatherHours(await loadWeather(GOLDEN_DATA_DIR));
  });

  function goldenHour(date: string, hour: number): WeatherHour {
    const row = index.get(hourKey({ date, hour }));
    if (row === undefined) throw new Error(`no golden weather at ${date} ${String(hour)}`);
    return row;
  }

  function classOfGoldenRun(earningsDate: string, startTime: string): string | null {
    const run = runs.find(
      (row) => row.earningsDate === earningsDate && row.startTime === startTime,
    );
    if (run === undefined) throw new Error(`no golden run at ${earningsDate} ${startTime}`);
    const weather = weatherForRun(run, index);
    return weather === null ? null : wettestRainClass(weather.hours);
  }

  it.each([
    [15, 51, 0.2],
    [18, 53, 0.5],
    [19, 55, 1],
  ])('reads Jun 6 hour %i (code %i, %f mm) as drizzle', (hour, wmoCode, precipMm) => {
    const row = goldenHour('2026-06-06', hour);

    expect(row).toMatchObject({ wmoCode, precipMm });
    expect(rainClassOfCode(row.wmoCode)).toBe('drizzle');
  });

  it.each([
    [20, 2.1],
    [21, 1.5],
    [22, 1.5],
  ])('reads Jun 6 hour %i (code 61, %f mm) as rain', (hour, precipMm) => {
    const row = goldenHour('2026-06-06', hour);

    expect(row).toMatchObject({ wmoCode: 61, precipMm });
    expect(rainClassOfCode(row.wmoCode)).toBe('rain');
  });

  it('separates 1.0 mm of drizzle (Jun 6 hour 19) from 1.5 mm of rain (hour 21) by code, where a mm floor between them would be a guess', () => {
    expect(rainClassOfCode(goldenHour('2026-06-06', 19).wmoCode)).toBe('drizzle');
    expect(rainClassOfCode(goldenHour('2026-06-06', 21).wmoCode)).toBe('rain');
  });

  it('counts the week as 12 drizzle hours and 3 rain hours', async () => {
    const classes = (await loadWeather(GOLDEN_DATA_DIR)).map((row) => rainClassOfCode(row.wmoCode));

    expect(classes.filter((rainClass) => rainClass === 'drizzle')).toHaveLength(12);
    expect(classes.filter((rainClass) => rainClass === 'rain')).toHaveLength(3);
    expect(classes.filter((rainClass) => rainClass === 'dry')).toHaveLength(201);
  });

  it('reads the Jun 6 5:52 PM run as drizzle: 1.5 mm over its two hours, none of it coded rain', () => {
    expect(classOfGoldenRun('2026-06-06', '5:52 PM')).toBe('drizzle');
  });

  it('reads the Jun 6 6:43 PM run as rain: it drove from the drizzle hour into the first rain hour', () => {
    expect(classOfGoldenRun('2026-06-06', '6:43 PM')).toBe('rain');
  });

  it('reads the Jun 6 8:00 PM run as rain and the Jun 7 6:19 PM run as dry', () => {
    expect(classOfGoldenRun('2026-06-06', '8:00 PM')).toBe('rain');
    expect(classOfGoldenRun('2026-06-07', '6:19 PM')).toBe('dry');
  });
});
