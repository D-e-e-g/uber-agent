import { beforeAll, describe, expect, it } from 'vitest';
import { GOLDEN_DATA_DIR } from '../../src/config.js';
import { compareWeather } from '../../src/eval/goldenWeather.js';
import type { DaySummary, Run } from '../../src/schemas.js';
import { loadDataStore } from '../../src/store/csv.js';
import { loadWeather } from '../../src/store/weather.js';
import {
  calendarDateOf,
  indexWeatherHours,
  isSpilloverRun,
  weatherForRun,
  type WeatherIndex,
} from '../../src/weather/join.js';
import {
  classifyWmoCode,
  HOURS_PER_DAY,
  hourKey,
  type WeatherHour,
} from '../../src/weather/schema.js';

// The committed golden weather fixture against the committed golden runs -
// the M3 exit test's ground truth, pinned row by row. Keyless and offline:
// both sides are files in git. The fixture is a pinned snapshot: if it is
// regenerated and a spot value moves, either the archive revised its
// reanalysis (Open-Meteo replaces preliminary months with final data, by
// tenths) or the fetch/join drifted - check which before touching a pin.

const GOLDEN_DATES = [
  '2026-06-01',
  '2026-06-02',
  '2026-06-03',
  '2026-06-04',
  '2026-06-05',
  '2026-06-06',
  '2026-06-07',
  '2026-06-08',
  '2026-06-09',
];
const GOLDEN_RUN_COUNT = 61;
const GOLDEN_DAY_COUNT = 6;
/** Every golden run with a clock time before the 6 AM cutoff: 12:05-5:01 AM
 * on earnings days Jun 3, 4, and 5 (checked by hand in golden/runs.csv). */
const GOLDEN_SPILLOVER_RUN_COUNT = 19;

let runs: readonly Run[];
let days: readonly DaySummary[];
let hours: readonly WeatherHour[];
let index: WeatherIndex;

beforeAll(async () => {
  const store = await loadDataStore(GOLDEN_DATA_DIR);
  runs = store.runs;
  days = store.days;
  hours = await loadWeather(GOLDEN_DATA_DIR);
  index = indexWeatherHours(hours);
});

function goldenRun(earningsDate: string, startTime: string): Run {
  const run = runs.find((row) => row.earningsDate === earningsDate && row.startTime === startTime);
  if (run === undefined) throw new Error(`no golden run at ${earningsDate} ${startTime}`);
  return run;
}

describe('golden/weather.csv', () => {
  it('covers the golden week plus the spillover day, 24 hours each', () => {
    expect(hours).toHaveLength(GOLDEN_DATES.length * HOURS_PER_DAY);
    for (const date of GOLDEN_DATES) {
      expect(hours.filter((hour) => hour.date === date)).toHaveLength(HOURS_PER_DAY);
    }
  });

  it('joins every golden run and covers every golden earnings day in full', () => {
    // Act
    const weather = compareWeather(runs, days, hours);

    // Assert
    expect(weather.pass).toBe(true);
    expect(weather.runsJoined).toBe(GOLDEN_RUN_COUNT);
    expect(weather.runsTotal).toBe(GOLDEN_RUN_COUNT);
    expect(weather.spilloverCount).toBe(GOLDEN_SPILLOVER_RUN_COUNT);
    expect(weather.daysCovered).toBe(GOLDEN_DAY_COUNT);
  });

  it.each([
    ['2026-06-03', '12:46 AM', '2026-06-04', 0],
    ['2026-06-04', '1:16 AM', '2026-06-05', 1],
    ['2026-06-04', '4:24 AM', '2026-06-05', 4],
    ['2026-06-04', '4:49 AM', '2026-06-05', 4],
    ['2026-06-04', '5:00 AM', '2026-06-05', 5],
    ['2026-06-04', '5:01 AM', '2026-06-05', 5],
    ['2026-06-05', '3:17 AM', '2026-06-06', 3],
  ])(
    'dates the %s %s spillover run to calendar day %s hour %i',
    (earningsDate, startTime, calendarDate, hour) => {
      const run = goldenRun(earningsDate, startTime);

      expect(calendarDateOf(run)).toBe(calendarDate);
      expect(weatherForRun(run, index)).toMatchObject({ date: calendarDate, hour });
    },
  );

  it('keeps a late-morning run on its own earnings date', () => {
    const run = goldenRun('2026-06-07', '11:28 AM');

    expect(calendarDateOf(run)).toBe('2026-06-07');
    expect(weatherForRun(run, index)).toMatchObject({ date: '2026-06-07', hour: 11 });
  });

  it('spills exactly the pre-cutoff runs of Jun 3-5 and nothing else', () => {
    const spillover = runs.filter(isSpilloverRun);

    expect(spillover).toHaveLength(GOLDEN_SPILLOVER_RUN_COUNT);
    expect(new Set(spillover.map((run) => run.earningsDate))).toStrictEqual(
      new Set(['2026-06-03', '2026-06-04', '2026-06-05']),
    );
  });

  it.each([
    ['2026-06-01', 0, { tempF: 66.1, apparentF: 64, precipMm: 0, windMph: 2.6, wmoCode: 3 }],
    ['2026-06-05', 4, { tempF: 64.4, apparentF: 65.7, precipMm: 0, windMph: 1.7, wmoCode: 2 }],
    ['2026-06-06', 20, { tempF: 75.6, apparentF: 79, precipMm: 2.1, windMph: 6.2, wmoCode: 61 }],
    ['2026-06-09', 23, { tempF: 72.6, apparentF: 71.9, precipMm: 0, windMph: 5.9, wmoCode: 0 }],
  ])('stores %s hour %i as fetched from the archive', (date, hour, values) => {
    expect(index.get(hourKey({ date, hour }))).toStrictEqual({ date, hour, ...values });
  });

  it('reads the 4:24 AM Jun 4 run against Jun 5 4 AM: 64.4 F, partly cloudy', () => {
    const weather = weatherForRun(goldenRun('2026-06-04', '4:24 AM'), index);

    expect(weather?.tempF).toBe(64.4);
    expect(classifyWmoCode(weather?.wmoCode ?? -1)).toBe('cloudy');
  });
});
