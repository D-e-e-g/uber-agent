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
/** Every golden run with a clock time before the 4 AM day start: 12:05-3:17 AM
 * on earnings days Jun 3, 4, and 5 (checked by hand in golden/runs.csv). */
const GOLDEN_SPILLOVER_RUN_COUNT = 15;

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

function rowsOf(run: Run): string[] | undefined {
  return weatherForRun(run, index)?.hours.map((row) => `${row.date} ${String(row.hour)}`);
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

  // [earnings date, start, golden duration (min), calendar date, the rows
  // closing every clock hour the run drove in].
  it.each([
    ['2026-06-03', '12:46 AM', 38, '2026-06-04', ['2026-06-04 1', '2026-06-04 2']],
    ['2026-06-04', '1:16 AM', 4, '2026-06-05', ['2026-06-05 2']],
    ['2026-06-05', '3:17 AM', 36, '2026-06-06', ['2026-06-06 4']],
  ])(
    'dates the %s %s (%i min) spillover run to calendar day %s, weathered by rows %j',
    (earningsDate, startTime, durationMin, calendarDate, closingRows) => {
      const run = goldenRun(earningsDate, startTime);

      expect(run.durationMin).toBe(durationMin);
      expect(calendarDateOf(run)).toBe(calendarDate);
      expect(rowsOf(run)).toStrictEqual(closingRows);
    },
  );

  // The app's day starts at 4 AM: these Jun 4 runs drove the morning of Jun 4.
  it.each([
    ['2026-06-04', '4:24 AM', 40, ['2026-06-04 5', '2026-06-04 6']],
    ['2026-06-04', '4:49 AM', 0, ['2026-06-04 5']],
    ['2026-06-04', '5:00 AM', 0, ['2026-06-04 6']],
    ['2026-06-04', '5:01 AM', 38, ['2026-06-04 6']],
  ])(
    'keeps the %s %s (%i min) early-morning run on its own date, weathered by rows %j',
    (earningsDate, startTime, durationMin, closingRows) => {
      const run = goldenRun(earningsDate, startTime);

      expect(run.durationMin).toBe(durationMin);
      expect(isSpilloverRun(run)).toBe(false);
      expect(calendarDateOf(run)).toBe(earningsDate);
      expect(rowsOf(run)).toStrictEqual(closingRows);
    },
  );

  it('keeps a late-morning run on its own earnings date', () => {
    const run = goldenRun('2026-06-07', '11:28 AM');

    expect(calendarDateOf(run)).toBe('2026-06-07');
    expect(rowsOf(run)).toStrictEqual(['2026-06-07 12', '2026-06-07 13', '2026-06-07 14']);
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

  it('reads the 4:24 AM Jun 4 run against Jun 4 5 and 6 AM: dry, clear', () => {
    const weather = weatherForRun(goldenRun('2026-06-04', '4:24 AM'), index);

    expect(weather?.hours.map((row) => row.tempF)).toStrictEqual([62.2, 62.1]);
    expect(weather?.hours.map((row) => classifyWmoCode(row.wmoCode))).toStrictEqual([
      'clear',
      'clear',
    ]);
    expect(weather?.precipMm).toBe(0);
  });
});

// Open-Meteo stamps an hour's rain at the hour's END (row H = H-1:00..H:00), so
// a run is weathered by the rows closing the hours it drove in. Each of these
// real golden runs is one the start-hour row told the opposite story about.
describe('rain over the hours a golden run drove', () => {
  it('Jun 7 6:19 PM (23 min) drove after the drizzle stopped: 6-7 PM was dry, whatever fell 5-6 PM', () => {
    const run = goldenRun('2026-06-07', '6:19 PM');
    const weather = weatherForRun(run, index);

    expect(rowsOf(run)).toStrictEqual(['2026-06-07 19']);
    expect(weather?.precipMm).toBe(0);
    expect(classifyWmoCode(weather?.hours[0]?.wmoCode ?? -1)).toBe('clear');
  });

  it('Jun 6 5:52 PM (49 min) drove into the drizzle: 0.5 + 1.0 mm over 5-7 PM, though 4-5 PM was dry', () => {
    const run = goldenRun('2026-06-06', '5:52 PM');
    const weather = weatherForRun(run, index);

    expect(rowsOf(run)).toStrictEqual(['2026-06-06 18', '2026-06-06 19']);
    expect(weather?.precipMm).toBe(1.5);
  });

  it("Jun 6 8:00 PM (18 min) starts on the hour: the 8-9 PM rain, 1.5 mm, not 7-8 PM's 2.1", () => {
    const run = goldenRun('2026-06-06', '8:00 PM');
    const weather = weatherForRun(run, index);

    expect(rowsOf(run)).toStrictEqual(['2026-06-06 21']);
    expect(weather?.precipMm).toBe(1.5);
  });

  it('Jun 7 11:28 AM (133 min) drove three hours and gets all their precipitation (drizzle): 0.1 + 0 + 0.3 mm', () => {
    expect(weatherForRun(goldenRun('2026-06-07', '11:28 AM'), index)?.precipMm).toBe(0.4);
  });
});
