import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { VisionAdapter } from '../../src/llm/adapter.js';
import type { DaySummary, Run, WeekSummary } from '../../src/schemas.js';
import { compareDataset, evalGolden, formatGoldenReport } from '../../src/eval/golden.js';
import { compareWeather } from '../../src/eval/goldenWeather.js';
import { fullDayHours, makeDay, makeRun, makeWeek, weatherCsvOf, withoutHour } from './fixtures.js';

const secondRun = makeRun({
  startTime: '6:30 PM',
  durationMin: 10,
  merchant: 'Merchant B',
  miles: 2,
  totalCents: 1050,
  tipCents: 0,
  dropoffArea: 'Areaville B',
});

function goldenStore(
  overrides: Partial<{ runs: Run[]; days: DaySummary[]; weeks: WeekSummary[] }> = {},
) {
  return {
    runs: [secondRun, makeRun()],
    days: [makeDay()],
    weeks: [makeWeek()],
    ...overrides,
  };
}

function actualDataset(
  overrides: Partial<{ runs: Run[]; days: DaySummary[]; week: WeekSummary }> = {},
) {
  return {
    runs: [secondRun, makeRun()],
    days: [makeDay()],
    week: makeWeek(),
    ...overrides,
  };
}

// Field counts per entity (comparison denominator): run 8 non-key fields,
// day 9, week 9. Two runs + one day + one week = 16 + 9 + 9 = 34.
const ALL_FIELDS = 34;

// Earnings day 06-03 spans 06-03 from the 6 AM cutoff through 06-04 before it.
const GOLDEN_WEATHER_HOURS = fullDayHours(['2026-06-03', '2026-06-04']);
const GOLDEN_WEATHER_CSV = weatherCsvOf(GOLDEN_WEATHER_HOURS);

describe('compareDataset', () => {
  it('passes with 100% field accuracy when actual equals golden', () => {
    // Act
    const result = compareDataset(goldenStore(), actualDataset());

    // Assert
    expect(result.pass).toBe(true);
    expect(result.fieldsCompared).toBe(ALL_FIELDS);
    expect(result.fieldsMatched).toBe(ALL_FIELDS);
    expect(result.mismatches).toStrictEqual([]);
    expect(result.missing).toStrictEqual([]);
    expect(result.extra).toStrictEqual([]);
  });

  it('tolerates duration_min off by one in either direction (known rounding noise)', () => {
    // Arrange
    const oneLess = actualDataset({ runs: [secondRun, makeRun({ durationMin: 29 })] });
    const oneMore = actualDataset({ runs: [secondRun, makeRun({ durationMin: 31 })] });

    // Act + Assert
    expect(compareDataset(goldenStore(), oneLess).pass).toBe(true);
    expect(compareDataset(goldenStore(), oneMore).pass).toBe(true);
  });

  it('fails duration_min off by two, naming the run and both values', () => {
    // Arrange
    const actual = actualDataset({ runs: [secondRun, makeRun({ durationMin: 28 })] });

    // Act
    const result = compareDataset(goldenStore(), actual);

    // Assert
    expect(result.pass).toBe(false);
    expect(result.fieldsMatched).toBe(ALL_FIELDS - 1);
    expect(result.mismatches).toStrictEqual([
      {
        entity: 'run',
        key: '2026-06-03 7:02 PM Merchant A',
        field: 'duration_min',
        expected: '30',
        actual: '28',
      },
    ]);
  });

  it('reports money mismatches in dollars with two decimals, as the app shows them', () => {
    // Arrange
    const actual = actualDataset({
      runs: [secondRun, makeRun({ totalCents: 1950, tipCents: 450 })],
    });

    // Act
    const result = compareDataset(goldenStore(), actual);

    // Assert
    expect(result.pass).toBe(false);
    expect(result.mismatches).toContainEqual({
      entity: 'run',
      key: '2026-06-03 7:02 PM Merchant A',
      field: 'total',
      expected: '$20.00',
      actual: '$19.50',
    });
    expect(result.mismatches).toContainEqual({
      entity: 'run',
      key: '2026-06-03 7:02 PM Merchant A',
      field: 'tip',
      expected: '$5.00',
      actual: '$4.50',
    });
  });

  it('counts a golden run missing from the output as all its fields unmatched', () => {
    // Arrange - actual lost Merchant A entirely.
    const actual = actualDataset({ runs: [secondRun] });

    // Act
    const result = compareDataset(goldenStore(), actual);

    // Assert
    expect(result.pass).toBe(false);
    expect(result.missing).toStrictEqual(['run 2026-06-03 7:02 PM Merchant A']);
    expect(result.fieldsCompared).toBe(ALL_FIELDS);
    expect(result.fieldsMatched).toBe(ALL_FIELDS - 8);
  });

  it('fails on an extra output run the golden data never had', () => {
    // Arrange
    const extraRun = makeRun({ startTime: '9:59 PM', merchant: 'Phantom' });
    const actual = actualDataset({ runs: [secondRun, makeRun(), extraRun] });

    // Act
    const result = compareDataset(goldenStore(), actual);

    // Assert
    expect(result.pass).toBe(false);
    expect(result.extra).toStrictEqual(['run 2026-06-03 9:59 PM Phantom']);
    expect(result.fieldsCompared).toBe(ALL_FIELDS);
  });

  it('compares day summaries field-by-field under their CSV column names', () => {
    // Arrange
    const actual = actualDataset({ days: [makeDay({ onlineMin: 199, activeMin: 149 })] });

    // Act
    const result = compareDataset(goldenStore(), actual);

    // Assert
    expect(result.pass).toBe(false);
    expect(result.mismatches).toContainEqual({
      entity: 'day',
      key: '2026-06-03',
      field: 'online_min',
      expected: '200',
      actual: '199',
    });
    expect(result.mismatches).toContainEqual({
      entity: 'day',
      key: '2026-06-03',
      field: 'active_min',
      expected: '150',
      actual: '149',
    });
  });

  it('pairs duplicate-key rows one-to-one instead of collapsing them', () => {
    // Arrange - two same-minute, same-merchant $0 cancels: identical keys.
    const cancelTwin = (durationMin: number) =>
      makeRun({
        startTime: '8:00 PM',
        merchant: 'Twin Mart',
        durationMin,
        totalCents: 0,
        tipCents: 0,
        status: 'driver_canceled',
      });
    const golden = goldenStore({ runs: [secondRun, makeRun(), cancelTwin(5), cancelTwin(20)] });
    const bothTwins = actualDataset({
      runs: [secondRun, makeRun(), cancelTwin(5), cancelTwin(20)],
    });
    const oneTwinLost = actualDataset({ runs: [secondRun, makeRun(), cancelTwin(5)] });

    // Act
    const complete = compareDataset(golden, bothTwins);
    const lost = compareDataset(golden, oneTwinLost);

    // Assert - four runs x 8 fields + day 9 + week 9 = 50.
    expect(complete.pass).toBe(true);
    expect(complete.fieldsCompared).toBe(50);
    expect(complete.fieldsMatched).toBe(50);
    expect(lost.pass).toBe(false);
    expect(lost.missing).toStrictEqual(['run 2026-06-03 8:00 PM Twin Mart (#2)']);
    expect(lost.fieldsCompared).toBe(50);
    expect(lost.fieldsMatched).toBe(50 - 8);
  });

  it('compares the week row and treats a different week_start as missing plus extra', () => {
    // Arrange
    const pointsOff = actualDataset({ week: makeWeek({ points: 9 }) });
    const wrongStart = actualDataset({
      week: makeWeek({ weekStart: '2026-06-08', weekEnd: '2026-06-15' }),
    });

    // Act
    const pointsResult = compareDataset(goldenStore(), pointsOff);
    const startResult = compareDataset(goldenStore(), wrongStart);

    // Assert
    expect(pointsResult.mismatches).toContainEqual({
      entity: 'week',
      key: '2026-06-01',
      field: 'points',
      expected: '10',
      actual: '9',
    });
    expect(startResult.missing).toContain('week 2026-06-01');
    expect(startResult.extra).toContain('week 2026-06-08');
  });
});

describe('formatGoldenReport', () => {
  const passInputs = {
    model: 'claude-opus-4-8',
    screenshotCount: 3,
    cacheHits: 2,
    cacheMisses: 1,
    llmCalls: 2,
    clippedRowCount: 0,
    gateOk: true,
    comparison: compareDataset(goldenStore(), actualDataset()),
    weather: compareWeather(actualDataset().runs, actualDataset().days, GOLDEN_WEATHER_HOURS),
  };

  it('prints PASS with the model id, score, and cache statistics', () => {
    // Act
    const report = formatGoldenReport(passInputs);

    // Assert
    expect(report).toContain('claude-opus-4-8');
    expect(report).toContain('100.0%');
    expect(report).toContain(`${String(ALL_FIELDS)}/${String(ALL_FIELDS)}`);
    expect(report).toContain('cache hits 2, misses 1');
    expect(report).toContain('LLM calls 2 (1 retries)');
    expect(report).toMatch(/VERDICT: PASS/);
  });

  it('prints the clipped-rows total so a silent $0 cancel loss leaves a trace', () => {
    const report = formatGoldenReport({ ...passInputs, clippedRowCount: 3 });

    expect(report).toContain('Clipped rows dropped: 3');
  });

  it('prints FAIL with every mismatch, missing, and extra line', () => {
    // Arrange
    const comparison = compareDataset(
      goldenStore(),
      actualDataset({ runs: [makeRun({ durationMin: 28 })] }),
    );

    // Act
    const report = formatGoldenReport({ ...passInputs, comparison });

    // Assert
    expect(report).toMatch(/VERDICT: FAIL/);
    expect(report).toContain('duration_min');
    expect(report).toContain('expected 30');
    expect(report).toContain('Missing from output:');
    expect(report).toContain('run 2026-06-03 6:30 PM Merchant B');
  });

  it('reports a failed reconcile gate even when the comparison passes', () => {
    // Act
    const report = formatGoldenReport({ ...passInputs, gateOk: false });

    // Assert
    expect(report).toMatch(/gate: FAIL/i);
    expect(report).toMatch(/VERDICT: FAIL/);
  });

  it('prints the weather line and fails the verdict on an unjoined run', () => {
    // Arrange - the row closing the 7:02 PM run's hour (06-03 20) is gone.
    const weather = compareWeather(
      actualDataset().runs,
      actualDataset().days,
      withoutHour(GOLDEN_WEATHER_HOURS, '2026-06-03', 20),
    );

    // Act
    const report = formatGoldenReport({ ...passInputs, weather });

    // Assert
    expect(report).toContain('Weather: 47 stored hours; runs joined 1/2');
    expect(report).toContain('run 2026-06-03 7:02 PM Merchant A -> no weather for 2026-06-03 20');
    expect(report).toMatch(/VERDICT: FAIL/);
  });
});

// --- evalGolden orchestration: full pipeline against a temp golden dir ---

const TRIP_LIST_REPLY = JSON.stringify({
  screenType: 'trip_list',
  rangeLabel: '6/3',
  rows: [
    {
      rowKind: 'run',
      dayLabel: 'Wed, Jun 3',
      timeLabel: '7:02 PM',
      durationSec: 1800,
      merchant: 'Merchant A',
      type: 'EATS',
      miles: 5.5,
      totalCents: 2000,
      tipCents: 500,
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Areaville',
    },
    {
      rowKind: 'run',
      timeLabel: '6:30 PM',
      durationSec: 600,
      merchant: 'Merchant B',
      type: 'EATS',
      miles: 2,
      totalCents: 1050,
      tipCents: 0,
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Areaville B',
    },
  ],
});

const DAILY_REPLY = JSON.stringify({
  screenType: 'daily_summary',
  date: '2026-06-03',
  onlineMin: 200,
  activeMin: 150,
  uberTripCount: 2,
  netFareCents: 2550,
  otherEarningsCents: 0,
  tipCents: 500,
  totalCents: 3050,
});

const WEEKLY_REPLY = JSON.stringify({
  screenType: 'weekly_summary',
  weekStart: '2026-06-01',
  weekEnd: '2026-06-08',
  onlineMin: 200,
  activeMin: 150,
  uberTripCount: 2,
  points: 10,
  netFareCents: 2550,
  otherEarningsCents: 0,
  tipCents: 500,
  totalCents: 3050,
});

const GOLDEN_RUNS_CSV =
  'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area\n' +
  '2026-06-03,6:30 PM,Merchant B,EATS,10,2.0,10.5,0.0,0.0,completed,Areaville B\n' +
  '2026-06-03,7:02 PM,Merchant A,EATS,30,5.5,20.0,5.0,0.0,completed,Areaville\n';

const GOLDEN_DAYS_CSV =
  'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n' +
  '2026-06-03,Wed,200,150,2,2,25.5,0.0,5.0,30.5\n';

const GOLDEN_WEEKS_CSV =
  'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points\n' +
  '2026-06-01,2026-06-08,200,150,2,25.5,0.0,5.0,30.5,10\n';

function cannedAdapter(replies: readonly string[]): VisionAdapter {
  let calls = 0;
  return {
    complete: () => {
      const reply = replies[calls];
      calls += 1;
      if (reply === undefined) {
        throw new Error(`canned adapter exhausted after ${String(replies.length)} replies`);
      }
      return Promise.resolve(reply);
    },
  };
}

const IMAGES = [
  { file: 'a-trips.png', mediaType: 'image/png' as const, base64Data: 'trips-bytes' },
  { file: 'b-daily.png', mediaType: 'image/png' as const, base64Data: 'daily-bytes' },
  { file: 'c-weekly.png', mediaType: 'image/png' as const, base64Data: 'weekly-bytes' },
];

async function makeGoldenDir(
  daysCsv = GOLDEN_DAYS_CSV,
  weatherCsv: string | null = GOLDEN_WEATHER_CSV,
): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'uber-agent-golden-'));
  await writeFile(path.join(dir, 'runs.csv'), GOLDEN_RUNS_CSV);
  await writeFile(path.join(dir, 'days.csv'), daysCsv);
  await writeFile(path.join(dir, 'weeks.csv'), GOLDEN_WEEKS_CSV);
  if (weatherCsv !== null) await writeFile(path.join(dir, 'weather.csv'), weatherCsv);
  return dir;
}

async function makeCacheDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'uber-agent-eval-cache-'));
}

describe('evalGolden', () => {
  it('runs the full pipeline and passes against matching golden CSVs', async () => {
    // Arrange
    const dataDir = await makeGoldenDir();
    const cacheDir = await makeCacheDir();
    const adapter = cannedAdapter([TRIP_LIST_REPLY, DAILY_REPLY, WEEKLY_REPLY]);

    // Act
    const result = await evalGolden({
      images: IMAGES,
      dataDir,
      cacheDir,
      adapter,
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(result.pass).toBe(true);
    expect(result.report).toMatch(/VERDICT: PASS/);
    expect(result.report).toContain('claude-opus-4-8');
    expect(result.report).toContain('100.0%');
    expect(result.report).toMatch(/gate: PASS/i);
    expect(result.report).toContain('Clipped rows dropped: 0');
    expect(result.report).toContain(
      'Weather: 48 stored hours; runs joined 2/2 (0 spillover -> next calendar date); days fully covered 1/1',
    );
    expect((await readdir(cacheDir)).length).toBe(3);
  });

  it('counts clipped-row drops across the batch in the eval report', async () => {
    // Arrange - a NOT_IN_FRAME duplicate is dropped pre-validation: the
    // assembled dataset and golden comparison are untouched, only the
    // counter moves. Kills the `total + 0` mutant in evalGolden's reduce.
    const dataDir = await makeGoldenDir();
    const cacheDir = await makeCacheDir();
    const parsed = JSON.parse(TRIP_LIST_REPLY) as { rows: unknown[] };
    const withClip = JSON.stringify({
      ...parsed,
      rows: [
        ...parsed.rows,
        {
          rowKind: 'run',
          timeLabel: '9:41 PM',
          durationSec: 0,
          merchant: 'Duane Reade',
          type: 'EATS',
          miles: 0,
          totalCents: 0,
          tipCents: 0,
          tollCents: 0,
          status: 'driver_canceled',
          dropoffArea: 'NOT_IN_FRAME',
        },
      ],
    });
    const adapter = cannedAdapter([withClip, DAILY_REPLY, WEEKLY_REPLY]);

    // Act
    const result = await evalGolden({
      images: IMAGES,
      dataDir,
      cacheDir,
      adapter,
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(result.pass).toBe(true);
    expect(result.report).toContain('Clipped rows dropped: 1');
  });

  it('serves the second run entirely from cache (no LLM calls)', async () => {
    // Arrange
    const dataDir = await makeGoldenDir();
    const cacheDir = await makeCacheDir();
    await evalGolden({
      images: IMAGES,
      dataDir,
      cacheDir,
      adapter: cannedAdapter([TRIP_LIST_REPLY, DAILY_REPLY, WEEKLY_REPLY]),
      model: 'claude-opus-4-8',
    });

    // Act - an exhausted adapter throws on ANY call, proving pure cache serve.
    const result = await evalGolden({
      images: IMAGES,
      dataDir,
      cacheDir,
      adapter: cannedAdapter([]),
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(result.pass).toBe(true);
    expect(result.report).toContain('cache hits 3, misses 0');
    expect(result.report).toContain('LLM calls 0');
  });

  it('fails with named field mismatches when the pipeline output drifts from golden', async () => {
    // Arrange - golden claims online_min 201; the pipeline will produce 200.
    const dataDir = await makeGoldenDir(
      'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n' +
        '2026-06-03,Wed,201,150,2,2,25.5,0.0,5.0,30.5\n',
    );
    const cacheDir = await makeCacheDir();
    const adapter = cannedAdapter([TRIP_LIST_REPLY, DAILY_REPLY, WEEKLY_REPLY]);

    // Act
    const result = await evalGolden({
      images: IMAGES,
      dataDir,
      cacheDir,
      adapter,
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(result.pass).toBe(false);
    expect(result.report).toMatch(/VERDICT: FAIL/);
    expect(result.report).toContain('online_min');
    expect(result.report).toContain('expected 201');
  });

  it('never writes to the golden data dir (read-only ground truth)', async () => {
    // Arrange
    const dataDir = await makeGoldenDir();
    const cacheDir = await makeCacheDir();
    const readAll = async () => ({
      files: (await readdir(dataDir)).sort(),
      runs: await readFile(path.join(dataDir, 'runs.csv'), 'utf8'),
      days: await readFile(path.join(dataDir, 'days.csv'), 'utf8'),
      weeks: await readFile(path.join(dataDir, 'weeks.csv'), 'utf8'),
      weather: await readFile(path.join(dataDir, 'weather.csv'), 'utf8'),
    });
    const before = await readAll();

    // Act
    await evalGolden({
      images: IMAGES,
      dataDir,
      cacheDir,
      adapter: cannedAdapter([TRIP_LIST_REPLY, DAILY_REPLY, WEEKLY_REPLY]),
      model: 'claude-opus-4-8',
    });

    // Assert - byte-identical files, nothing added, nothing removed.
    expect(await readAll()).toStrictEqual(before);
  });

  it('refuses a cache dir inside the golden data dir', async () => {
    // Arrange
    const dataDir = await makeGoldenDir();

    // Act + Assert - both the data dir itself and a nested path are refused.
    await expect(
      evalGolden({
        images: IMAGES,
        dataDir,
        cacheDir: dataDir,
        adapter: cannedAdapter([]),
        model: 'claude-opus-4-8',
      }),
    ).rejects.toThrow(/read-only/i);
    await expect(
      evalGolden({
        images: IMAGES,
        dataDir,
        cacheDir: path.join(dataDir, 'cache'),
        adapter: cannedAdapter([]),
        model: 'claude-opus-4-8',
      }),
    ).rejects.toThrow(/read-only/i);
  });

  it('refuses a golden dir with no weather.csv by name, before any extraction', async () => {
    // Arrange - runs/days/weeks present, weather absent; the adapter would
    // throw on any call, so refusing first is what keeps this test green.
    const dataDir = await makeGoldenDir(GOLDEN_DAYS_CSV, null);
    const cacheDir = await makeCacheDir();

    // Act + Assert
    await expect(
      evalGolden({
        images: IMAGES,
        dataDir,
        cacheDir,
        adapter: cannedAdapter([]),
        model: 'claude-opus-4-8',
      }),
    ).rejects.toThrow(/no golden weather in .*weather\.csv/);
    expect(await readdir(cacheDir)).toStrictEqual([]);
  });

  it('fails the verdict naming the run whose driven hour the golden weather lacks', async () => {
    // Arrange - every field matches; only the row closing 7-8 PM is missing.
    const dataDir = await makeGoldenDir(
      GOLDEN_DAYS_CSV,
      weatherCsvOf(withoutHour(GOLDEN_WEATHER_HOURS, '2026-06-03', 20)),
    );
    const cacheDir = await makeCacheDir();

    // Act
    const result = await evalGolden({
      images: IMAGES,
      dataDir,
      cacheDir,
      adapter: cannedAdapter([TRIP_LIST_REPLY, DAILY_REPLY, WEEKLY_REPLY]),
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(result.pass).toBe(false);
    expect(result.report).toContain('100.0%');
    expect(result.report).toContain(
      'run 2026-06-03 7:02 PM Merchant A -> no weather for 2026-06-03 20',
    );
    expect(result.report).toContain('day 2026-06-03: 23/24 hours');
    expect(result.report).toMatch(/VERDICT: FAIL/);
  });

  it('refuses an empty golden data dir by name', async () => {
    // Arrange
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-empty-'));
    const cacheDir = await makeCacheDir();

    // Act + Assert
    await expect(
      evalGolden({
        images: IMAGES,
        dataDir,
        cacheDir,
        adapter: cannedAdapter([]),
        model: 'claude-opus-4-8',
      }),
    ).rejects.toThrow(/no golden data/i);
  });
});
