import { beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import {
  buildDataset,
  type Dataset,
  type DatasetSource,
  type DayRow,
  type RunRow,
} from '../../src/agent/dataset.js';
import type { DataStore } from '../../src/store/csv.js';
import { hourKey, type WeatherHour } from '../../src/weather/schema.js';
import {
  fullDayHours,
  makeDay,
  makeHour,
  makeRun,
  makeWeek,
  withoutHour,
} from '../eval/fixtures.js';
import { openRecordDb } from '../recommend/recordFixture.js';

// The read model's row sets (M4 Task 4): every --data dir merged into one
// dataset of run, day, and week rows, each run carrying its derived clock,
// gap, zone, and weather columns. Row keys are the SQL column names, and a
// derived value that is not known is null (SQL NULL) - never a sentinel
// string, never a partial sum. Two dirs may never both claim one earnings
// day, one week, or one weather hour with different readings.

function sourceOf(
  label: string,
  store: Partial<DataStore> = {},
  weather: readonly WeatherHour[] = [],
): DatasetSource {
  return { label, store: { runs: [], days: [], weeks: [], ...store }, weather };
}

function runRowAt(dataset: Dataset, earningsDate: string, startTime: string): RunRow {
  const row = dataset.runs.find(
    (run) => run.earnings_date === earningsDate && run.start_time === startTime,
  );
  if (row === undefined) throw new Error(`no run row at ${earningsDate} ${startTime}`);
  return row;
}

function dayRowOf(dataset: Dataset, date: string): DayRow {
  const row = dataset.days.find((day) => day.date === date);
  if (row === undefined) throw new Error(`no day row for ${date}`);
  return row;
}

/** The message buildDataset refuses the sources with. */
function refusalOf(sources: readonly DatasetSource[]): string {
  try {
    buildDataset(sources);
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error('buildDataset accepted the sources');
}

describe('gap to the next run', () => {
  it('is the next start minus this end within one earnings day, null for the last run', () => {
    // Arrange: one earnings day of four runs plus a single-run day, out of
    // order; the 8:00 PM run was still going when 8:05 PM was accepted
    const source = sourceOf('dir-a', {
      runs: [
        makeRun({ earningsDate: '2026-06-03', startTime: '11:50 PM', durationMin: 20 }),
        makeRun({ earningsDate: '2026-06-02', startTime: '9:00 PM', durationMin: 15 }),
        makeRun({ earningsDate: '2026-06-03', startTime: '7:02 PM', durationMin: 30 }),
        makeRun({ earningsDate: '2026-06-03', startTime: '8:00 PM', durationMin: 10 }),
        makeRun({ earningsDate: '2026-06-03', startTime: '8:05 PM', durationMin: 10 }),
      ],
    });

    // Act
    const dataset = buildDataset([source]);

    // Assert: 7:02 PM + 30 min ends 7:32 PM, 28 min before 8:00 PM; 8:00 PM
    // ends 8:10 PM, 5 min AFTER 8:05 PM started (stacked, so negative); 8:15
    // PM to 11:50 PM is 215 min; 11:50 PM is the day's last run
    expect(runRowAt(dataset, '2026-06-03', '7:02 PM').gap_to_next_min).toBe(28);
    expect(runRowAt(dataset, '2026-06-03', '8:00 PM').gap_to_next_min).toBe(-5);
    expect(runRowAt(dataset, '2026-06-03', '8:05 PM').gap_to_next_min).toBe(215);
    expect(runRowAt(dataset, '2026-06-03', '11:50 PM').gap_to_next_min).toBeNull();
    expect(runRowAt(dataset, '2026-06-02', '9:00 PM').gap_to_next_min).toBeNull();
  });

  it('reaches across midnight to a spillover run filed under the same earnings day', () => {
    // Arrange: the 1:00 AM run happened on Jun 4 but the app files it under
    // the Jun 3 evening, so it follows the 11:50 PM run
    const source = sourceOf('dir-a', {
      runs: [
        makeRun({ earningsDate: '2026-06-03', startTime: '1:00 AM', durationMin: 15 }),
        makeRun({ earningsDate: '2026-06-03', startTime: '11:50 PM', durationMin: 20 }),
      ],
    });

    // Act
    const dataset = buildDataset([source]);

    // Assert: 11:50 PM + 20 min ends 12:10 AM, 50 min before 1:00 AM
    const evening = runRowAt(dataset, '2026-06-03', '11:50 PM');
    const spillover = runRowAt(dataset, '2026-06-03', '1:00 AM');
    expect(evening).toMatchObject({ run_id: 1, gap_to_next_min: 50 });
    expect(spillover).toMatchObject({
      run_id: 2,
      calendar_date: '2026-06-04',
      is_spillover: 1,
      start_minute: 60,
      start_hour: 1,
      gap_to_next_min: null,
    });
  });
});

describe('the dataset of golden/', () => {
  let store: DataStore;
  let hours: readonly WeatherHour[];
  let dataset: Dataset;

  beforeAll(async () => {
    const golden = await loadGoldenSource();
    store = golden.store;
    hours = golden.weather;
    dataset = buildDataset([golden]);
  });

  it('has one row per golden run numbered 1-61 in store order, 6 day rows, and 1 week row', () => {
    expect(dataset.runs).toHaveLength(61);
    expect(dataset.runs.map((run) => run.run_id)).toStrictEqual(
      Array.from({ length: 61 }, (_, index) => index + 1),
    );
    // golden/runs.csv is already in earnings-day then start-time order
    expect(dataset.runs.map((run) => `${run.earnings_date} ${run.start_time}`)).toStrictEqual(
      store.runs.map((run) => `${run.earningsDate} ${run.startTime}`),
    );
    expect(dataset.days).toHaveLength(6);
    expect(dataset.weeks).toHaveLength(1);
  });

  it('dates the Jun 3 12:46 AM run to calendar day Jun 4, 46 minutes past midnight, on a Wednesday earnings day', () => {
    expect(runRowAt(dataset, '2026-06-03', '12:46 AM')).toMatchObject({
      day_of_week: 'Wed',
      calendar_date: '2026-06-04',
      is_spillover: 1,
      start_minute: 46,
      start_hour: 0,
    });
  });

  it('the four Thu Jun 4 runs at 4:24, 4:49, 5:00 and 5:01 AM have calendar_date 2026-06-04 and is_spillover 0, while the 1:16 AM Jun 4 run keeps calendar_date 2026-06-05 and is_spillover 1', () => {
    // The app's day starts at 4 AM (D10): a 4:24 AM run filed under Jun 4
    // happened on the morning of Jun 4, not after the Jun 4 evening.
    for (const startTime of ['4:24 AM', '4:49 AM', '5:00 AM', '5:01 AM']) {
      expect(runRowAt(dataset, '2026-06-04', startTime), startTime).toMatchObject({
        calendar_date: '2026-06-04',
        is_spillover: 0,
      });
    }
    expect(runRowAt(dataset, '2026-06-04', '1:16 AM')).toMatchObject({
      calendar_date: '2026-06-05',
      is_spillover: 1,
    });
  });

  // [earnings date, start, rain class, mm over its driven hours] - the same
  // runs goldenFixture.test.ts pins row by row
  it.each([
    ['2026-06-06', '8:00 PM', 'rain', 1.5],
    ['2026-06-06', '5:52 PM', 'drizzle', 1.5],
  ])('classes the %s %s run as %s with %d mm', (earningsDate, startTime, rainClass, precipMm) => {
    expect(runRowAt(dataset, earningsDate, startTime)).toMatchObject({
      rain_class: rainClass,
      precip_mm: precipMm,
    });
  });

  it('reads the Jun 4 4:24 AM run dry, with the readings of its first closing row (Jun 4 5 AM)', () => {
    // Jun 4 5 AM: 62.2 F, feels 60 F, wind 3 mph (the 6 AM row reads 62.1 / 2.3)
    expect(runRowAt(dataset, '2026-06-04', '4:24 AM')).toMatchObject({
      rain_class: 'dry',
      precip_mm: 0,
      temp_f: 62.2,
      apparent_f: 60,
      wind_mph: 3,
    });
  });

  it('reads a pickup zone out of the address the app prints as merchant on a canceled run', () => {
    // Jun 3 12:47 AM: merchant "Northern Blvd, Woodside, NY, US", a store name nowhere
    expect(runRowAt(dataset, '2026-06-03', '12:47 AM').pickup_zone).toBe('Woodside');
    expect(runRowAt(dataset, '2026-06-02', '4:18 PM').pickup_zone).toBeNull();
  });

  it('leaves zone and zone quality null together on the 10 zone-less dropoffs, never the string "none"', () => {
    const zoneless = dataset.runs.filter((run) => run.dropoff_zone === null);
    const zoned = dataset.runs.filter((run) => run.dropoff_zone !== null);

    expect(zoneless).toHaveLength(10);
    expect(zoneless.every((run) => run.zone_quality === null)).toBe(true);
    expect(zoned).toHaveLength(51);
    expect(zoned.every((run) => run.zone_quality !== null)).toBe(true);
    expect(dataset.runs.map((run) => run.zone_quality)).not.toContain('none');
  });

  it.each([
    ['neighborhood', 33],
    ['borough-wide', 17],
    ['ambiguous', 1],
  ])('labels %s quality on %i golden dropoffs', (quality, count) => {
    expect(dataset.runs.filter((run) => run.zone_quality === quality)).toHaveLength(count);
  });

  it('knows the weather of every golden run and the shift weather of every golden day', () => {
    expect(dataset.runs.filter((run) => run.rain_class === null)).toStrictEqual([]);
    expect(
      dataset.days.filter(
        (day) =>
          day.shift_precip_mm === null ||
          day.shift_rain_hours === null ||
          day.shift_drizzle_hours === null,
      ),
    ).toStrictEqual([]);
  });

  // Derived by hand from golden/weather.csv (and cross-checked with
  // weatherForDay + rainClassOfCode): the shift window of earnings day D is
  // the rows closing clock hours 4 AM D through 3 AM D+1, i.e. rows stamped D
  // hours 5-23 and D+1 hours 0-4.
  // - Jun 6: rain (61) at 20, 21, 22; drizzle (51-55) at 15, 18, 19, 23;
  //   0.2 + 0.5 + 1.0 + 2.1 + 1.5 + 1.5 + 0.2 = 7.0 mm.
  // - Jun 7: drizzle (51) at Jun 7 12, 14, 16, 18 and Jun 8 4; no rain;
  //   0.1 + 0.3 + 0.1 + 0.1 + 0.1 = 0.7 mm.
  it.each([
    ['2026-06-06', 7, 3, 4],
    ['2026-06-07', 0.7, 0, 5],
  ])(
    'sums the %s shift window to %d mm over %i rain hours and %i drizzle hours',
    (date, precipMm, rainHours, drizzleHours) => {
      expect(dayRowOf(dataset, date)).toMatchObject({
        shift_precip_mm: precipMm,
        shift_rain_hours: rainHours,
        shift_drizzle_hours: drizzleHours,
      });
    },
  );

  it('counts Jun 6 dead time as online minus active: 406 - 394 = 12 min', () => {
    expect(dayRowOf(dataset, '2026-06-06')).toMatchObject({
      online_min: 406,
      active_min: 394,
      dead_min: 12,
    });
  });

  it("gives every run the weekday of its earnings day's golden days.csv row", () => {
    const weekdayOf = new Map(store.days.map((day) => [day.date, day.dayOfWeek]));

    for (const run of dataset.runs) {
      expect(run.day_of_week, `${run.earnings_date} ${run.start_time}`).toBe(
        weekdayOf.get(run.earnings_date),
      );
    }
  });

  it('reports the same shift rain hours when a synthetic dir repeats golden weather beside it', () => {
    // Arrange: a second dir with no earnings, only golden's own 216 hours
    const repeat = sourceOf('synthetic', {}, hours);

    // Act
    const merged = buildDataset([{ label: 'golden', store, weather: hours }, repeat]);

    // Assert
    expect(merged.days).toStrictEqual(dataset.days);
    expect(merged.runs).toStrictEqual(dataset.runs);
    expect(merged.weather).toHaveLength(216);
    expect(merged.weather).toStrictEqual(hours);
  });
});

describe('a day landed with no online minutes', () => {
  it('holds NULL minutes, never 0, keeps its pay, and is in no per-hour-online rate', () => {
    const db = openRecordDb({ withoutMinutes: ['2026-04-10', '2026-04-11'] });
    try {
      const rowsOf = (sql: string): readonly unknown[] => {
        const result = db.runQuery(sql);
        if (!result.ok) throw new Error(result.message);
        return result.rows;
      };

      expect(
        rowsOf(
          'SELECT date, online_min, active_min, dead_min, total_cents > 0 AS paid FROM days WHERE online_min IS NULL ORDER BY date',
        ),
      ).toStrictEqual([
        { date: '2026-04-10', online_min: null, active_min: null, dead_min: null, paid: 1 },
        { date: '2026-04-11', online_min: null, active_min: null, dead_min: null, paid: 1 },
      ]);
      expect(rowsOf('SELECT COUNT(*) AS n_days FROM day_rates')).toStrictEqual([{ n_days: 11 }]);
      expect(
        rowsOf("SELECT online_min, active_min FROM weeks WHERE week_start = '2026-04-06'"),
      ).toStrictEqual([{ online_min: null, active_min: null }]);
      // Their trips are whole: an hour on a trip needs no online minutes.
      expect(
        rowsOf("SELECT COUNT(*) > 0 AS has_trips FROM trips WHERE earnings_date = '2026-04-11'"),
      ).toStrictEqual([{ has_trips: 1 }]);
    } finally {
      db.close();
    }
  });
});

describe('weather that is not fully known', () => {
  // Jun 3 and Jun 4 stored in full, 48 rows
  const twoDays = fullDayHours(['2026-06-03', '2026-06-04']);

  it('leaves every weather column null on a run missing any driven hour, never a partial sum', () => {
    // Arrange: 7:30-8:30 PM drives in two clock hours, closed by the 8 PM and
    // 9 PM rows; the 9 PM row is gone
    const run = makeRun({ earningsDate: '2026-06-03', startTime: '7:30 PM', durationMin: 60 });
    const source = sourceOf('dir-a', { runs: [run] }, withoutHour(twoDays, '2026-06-03', 21));

    // Act
    const row = runRowAt(buildDataset([source]), '2026-06-03', '7:30 PM');

    // Assert
    expect(row).toMatchObject({
      precip_mm: null,
      rain_class: null,
      temp_f: null,
      apparent_f: null,
      wind_mph: null,
    });
  });

  it('leaves the shift columns null on a day missing one of its 24 shift rows, while a full day still sums', () => {
    // Arrange: Jun 3's shift window closes with the Jun 4 4 AM row; drop it.
    // Jun 2's window (Jun 2 5 AM .. Jun 3 4 AM) needs Jun 2 rows, which are
    // not stored either - so use Jun 3 as the broken day and Jun 4 as the
    // full one by storing Jun 5 too.
    const threeDays = fullDayHours(['2026-06-03', '2026-06-04', '2026-06-05']);
    const source = sourceOf(
      'dir-a',
      {
        days: [
          makeDay({ date: '2026-06-03', dayOfWeek: 'Wed' }),
          makeDay({ date: '2026-06-04', dayOfWeek: 'Thu' }),
        ],
      },
      withoutHour(threeDays, '2026-06-04', 4),
    );

    // Act
    const dataset = buildDataset([source]);

    // Assert
    expect(dayRowOf(dataset, '2026-06-03')).toMatchObject({
      shift_precip_mm: null,
      shift_rain_hours: null,
      shift_drizzle_hours: null,
    });
    expect(dayRowOf(dataset, '2026-06-04')).toMatchObject({
      shift_precip_mm: 0,
      shift_rain_hours: 0,
      shift_drizzle_hours: 0,
    });
  });
});

describe('weather hours across dirs', () => {
  it('loads the same hour with identical values in two dirs once', () => {
    const hour = makeHour('2026-06-03', 18);

    const dataset = buildDataset([sourceOf('dir-a', {}, [hour]), sourceOf('dir-b', {}, [hour])]);

    expect(dataset.weather).toStrictEqual([hour]);
  });

  it('refuses the same hour with a conflicting value, naming the date and hour and both dirs', () => {
    const message = refusalOf([
      sourceOf('dir-a', {}, [makeHour('2026-06-03', 18, { tempF: 70 })]),
      sourceOf('dir-b', {}, [makeHour('2026-06-03', 18, { tempF: 71 })]),
    ]);

    expect(message).toContain(hourKey({ date: '2026-06-03', hour: 18 }));
    expect(message).toContain('dir-a');
    expect(message).toContain('dir-b');
    expect(message).toContain('tempF 70 vs 71');
  });
});

describe('earnings days and weeks across dirs', () => {
  it.each([
    [
      'a run in each',
      { runs: [makeRun({ earningsDate: '2026-06-03', startTime: '7:02 PM' })] },
      { runs: [makeRun({ earningsDate: '2026-06-03', startTime: '9:15 PM' })] },
    ],
    [
      'a day row in each',
      { days: [makeDay({ date: '2026-06-03' })] },
      { days: [makeDay({ date: '2026-06-03' })] },
    ],
    [
      'a run in one and a day row in the other',
      { runs: [makeRun({ earningsDate: '2026-06-03' })] },
      { days: [makeDay({ date: '2026-06-03' })] },
    ],
  ])(
    'refuses an earnings date present in two dirs (%s), naming the date and both dirs',
    (_case, storeA, storeB) => {
      const message = refusalOf([sourceOf('dir-a', storeA), sourceOf('dir-b', storeB)]);

      expect(message).toContain('2026-06-03');
      expect(message).toContain('dir-a');
      expect(message).toContain('dir-b');
    },
  );

  it('refuses the same dir given twice: a source is its position, not its label', () => {
    const store = { runs: [makeRun({ earningsDate: '2026-06-03' })] };

    const message = refusalOf([sourceOf('same-dir', store), sourceOf('same-dir', store)]);

    expect(message).toContain('2026-06-03');
    expect(message).toContain('same-dir');
  });

  it('refuses a week_start present in two dirs, naming the week_start and both dirs', () => {
    const message = refusalOf([
      sourceOf('dir-a', { weeks: [makeWeek({ weekStart: '2026-06-01' })] }),
      sourceOf('dir-b', { weeks: [makeWeek({ weekStart: '2026-06-01' })] }),
    ]);

    expect(message).toContain('2026-06-01');
    expect(message).toContain('dir-a');
    expect(message).toContain('dir-b');
  });
});
