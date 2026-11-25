import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDollarsToCents } from '../../src/money.js';
import {
  DaySummarySchema,
  RunSchema,
  WeekSummarySchema,
  type DaySummary,
  type Run,
  type WeekSummary,
} from '../../src/schemas.js';
import {
  loadDataStore,
  mergeDataset,
  saveDataStore,
  serializeDays,
  serializeRuns,
  serializeWeeks,
  type DataStore,
} from '../../src/store/csv.js';

// Builders mirror the store CSV column order, so each fixture reads like its
// CSV row. Parsing through the zod schemas catches fixture transcription
// mistakes at Arrange time (same convention as the reconcile suite).
function run(
  earningsDate: string,
  startTime: string,
  merchant: string,
  type: string,
  durationMin: number,
  miles: number,
  total: string,
  tip: string,
  toll: string,
  status: Run['status'],
  dropoffArea: string,
): Run {
  return RunSchema.parse({
    earningsDate,
    startTime,
    merchant,
    type,
    durationMin,
    miles,
    totalCents: parseDollarsToCents(total),
    tipCents: parseDollarsToCents(tip),
    tollCents: parseDollarsToCents(toll),
    status,
    dropoffArea,
  });
}

/** A run carrying the D6 web-capture fields (run uuid, trips in the run),
 * re-parsed so the optional fields are validated too. */
function webRun(base: Run, runUuid: string, tripsInRun: number): Run {
  return RunSchema.parse({ ...base, runUuid, tripsInRun });
}

function day(
  date: string,
  dayOfWeek: DaySummary['dayOfWeek'],
  onlineMin: number,
  activeMin: number,
  uberTripCount: number,
  completedRuns: number,
  netFare: string,
  otherEarnings: string,
  tip: string,
  total: string,
): DaySummary {
  return DaySummarySchema.parse({
    date,
    dayOfWeek,
    onlineMin,
    activeMin,
    uberTripCount,
    completedRuns,
    netFareCents: parseDollarsToCents(netFare),
    otherEarningsCents: parseDollarsToCents(otherEarnings),
    tipCents: parseDollarsToCents(tip),
    totalCents: parseDollarsToCents(total),
  });
}

function week(
  weekStart: string,
  weekEnd: string,
  onlineMin: number,
  activeMin: number,
  uberTripCount: number,
  points: number,
  netFare: string,
  otherEarnings: string,
  tip: string,
  total: string,
): WeekSummary {
  return WeekSummarySchema.parse({
    weekStart,
    weekEnd,
    onlineMin,
    activeMin,
    uberTripCount,
    points,
    netFareCents: parseDollarsToCents(netFare),
    otherEarningsCents: parseDollarsToCents(otherEarnings),
    tipCents: parseDollarsToCents(tip),
    totalCents: parseDollarsToCents(total),
  });
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'uber-agent-store-'));
}

const REPO_GOLDEN_DIR = path.resolve('golden');

// The pre-D6 runs.csv header (golden/ still carries it) and the current one.
const LEGACY_RUNS_HEADER =
  'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area';
const RUNS_HEADER = `${LEGACY_RUNS_HEADER},run_uuid,trips_in_run`;

describe('serializeRuns', () => {
  it('renders the 13-column header and two empty trailing cells for runs without web fields', () => {
    // Arrange - two real golden-week rows incl. a $0 driver-canceled run.
    const runs = [
      run(
        '2026-06-02',
        '4:18 PM',
        'Chick-fil-A',
        'EATS',
        37,
        4.34,
        '18.01',
        '0.0',
        '0.0',
        'completed',
        'South Richmond Hill',
      ),
      run(
        '2026-06-02',
        '8:16 PM',
        'AutoZone (Atlantic Ave)',
        'EATS',
        0,
        0,
        '0.0',
        '0.0',
        '0.0',
        'driver_canceled',
        'Unknown',
      ),
    ];

    // Act
    const csv = serializeRuns(runs);

    // Assert
    expect(csv).toBe(
      'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area,run_uuid,trips_in_run\n' +
        '2026-06-02,4:18 PM,Chick-fil-A,EATS,37,4.34,18.01,0.0,0.0,completed,South Richmond Hill,,\n' +
        '2026-06-02,8:16 PM,AutoZone (Atlantic Ave),EATS,0,0.0,0.0,0.0,0.0,driver_canceled,Unknown,,\n',
    );
  });

  it('quotes fields containing commas or quotes RFC-4180 style', () => {
    // Arrange - dropoff areas from live Grok output carry commas; quotes must double.
    const runs = [
      run(
        '2026-06-07',
        '7:02 PM',
        'Joe\'s "Best" Pizza',
        'EATS',
        30,
        5.5,
        '20.0',
        '5.0',
        '0.0',
        'completed',
        'Loring Ave, Brooklyn, NY, US',
      ),
    ];

    // Act
    const csv = serializeRuns(runs);

    // Assert
    expect(csv).toBe(
      'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area,run_uuid,trips_in_run\n' +
        '2026-06-07,7:02 PM,"Joe\'s ""Best"" Pizza",EATS,30,5.5,20.0,5.0,0.0,completed,"Loring Ave, Brooklyn, NY, US",,\n',
    );
  });

  it('writes the run uuid and trip count of a web-captured run in the trailing columns', () => {
    // Arrange - synthetic two-leg run and a $0 unfulfilled run (0 trips).
    const runs = [
      webRun(
        run(
          '2026-06-04',
          '6:41 PM',
          'Taco Spot (12-34 Example Ave)',
          'EATS Delivery',
          62,
          6.12,
          '22.4',
          '3.25',
          '0.0',
          'completed',
          'Sample St, Queens, NY, US',
        ),
        '1b2c3d4e-2222-4333-8444-555566667777',
        2,
      ),
      webRun(
        run(
          '2026-06-04',
          '7:30 PM',
          'Taco Spot (12-34 Example Ave)',
          'EATS Delivery',
          0,
          0,
          '0.0',
          '0.0',
          '0.0',
          'unfulfilled',
          'Sample St, Queens, NY, US',
        ),
        '2c3d4e5f-3333-4444-8555-666677778888',
        0,
      ),
    ];

    // Act
    const csv = serializeRuns(runs);

    // Assert
    expect(csv).toBe(
      `${RUNS_HEADER}\n` +
        '2026-06-04,6:41 PM,Taco Spot (12-34 Example Ave),EATS Delivery,62,6.12,22.4,3.25,0.0,completed,"Sample St, Queens, NY, US",1b2c3d4e-2222-4333-8444-555566667777,2\n' +
        '2026-06-04,7:30 PM,Taco Spot (12-34 Example Ave),EATS Delivery,0,0.0,0.0,0.0,0.0,unfulfilled,"Sample St, Queens, NY, US",2c3d4e5f-3333-4444-8555-666677778888,0\n',
    );
  });
});

describe('serializeDays', () => {
  it('renders trailing-trimmed dollar decimals exactly like the golden days.csv', () => {
    // Arrange - the real Jun 3 row: 166.10 must print as 166.1, 0 as 0.0.
    const days = [day('2026-06-03', 'Wed', 295, 273, 9, 7, '99.67', '28.87', '37.56', '166.1')];

    // Act
    const csv = serializeDays(days);

    // Assert
    expect(csv).toBe(
      'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n' +
        '2026-06-03,Wed,295,273,9,7,99.67,28.87,37.56,166.1\n',
    );
  });
});

describe('serializeWeeks', () => {
  it('renders the golden weeks.csv row with points last', () => {
    // Arrange - the real verified week row.
    const weeks = [
      week('2026-06-01', '2026-06-08', 2419, 2234, 69, 214, '946.6', '35.23', '169.05', '1150.88'),
    ];

    // Act
    const csv = serializeWeeks(weeks);

    // Assert
    expect(csv).toBe(
      'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points\n' +
        '2026-06-01,2026-06-08,2419,2234,69,946.6,35.23,169.05,1150.88,214\n',
    );
  });
});

describe('round-trip against the committed golden CSVs', () => {
  it('load + serialize reproduces golden/runs.csv widened to 13 columns with empty web cells', async () => {
    // Arrange - golden/ keeps the legacy 11-column header; re-serializing must
    // only append the two D6 columns, left empty on every row.
    const original = await readFile(path.join(REPO_GOLDEN_DIR, 'runs.csv'), 'utf8');
    const [header = '', ...rows] = original.trimEnd().split('\n');
    const widened = [`${header},run_uuid,trips_in_run`, ...rows.map((row) => `${row},,`)].join(
      '\n',
    );

    // Act
    const store = await loadDataStore(REPO_GOLDEN_DIR);

    // Assert
    expect(header).toBe(LEGACY_RUNS_HEADER);
    expect(serializeRuns(store.runs)).toBe(`${widened}\n`);
  });

  it('loads every legacy golden run with no run uuid and no trip count', async () => {
    // Act
    const store = await loadDataStore(REPO_GOLDEN_DIR);

    // Assert
    expect(store.runs.length).toBeGreaterThan(0);
    expect(store.runs.filter((loaded) => loaded.runUuid !== undefined)).toStrictEqual([]);
    expect(store.runs.filter((loaded) => loaded.tripsInRun !== undefined)).toStrictEqual([]);
  });

  it('load + serialize reproduces golden/days.csv byte-for-byte', async () => {
    const store = await loadDataStore(REPO_GOLDEN_DIR);
    const original = await readFile(path.join(REPO_GOLDEN_DIR, 'days.csv'), 'utf8');
    expect(serializeDays(store.days)).toBe(original);
  });

  it('load + serialize reproduces golden/weeks.csv byte-for-byte', async () => {
    const store = await loadDataStore(REPO_GOLDEN_DIR);
    const original = await readFile(path.join(REPO_GOLDEN_DIR, 'weeks.csv'), 'utf8');
    expect(serializeWeeks(store.weeks)).toBe(original);
  });
});

describe('loadDataStore', () => {
  it('returns an empty store when the data dir has no CSVs yet', async () => {
    // Arrange
    const dir = await tempDir();

    // Act
    const store = await loadDataStore(dir);

    // Assert
    expect(store).toStrictEqual({ runs: [], days: [], weeks: [] });
  });

  it('rejects a malformed row naming the file and line', async () => {
    // Arrange - status "flying" is not a RunStatus; row sits on line 2.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'runs.csv'),
      'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area\n' +
        '2026-06-02,4:18 PM,Chick-fil-A,EATS,37,4.34,18.01,0.0,0.0,flying,South Richmond Hill\n',
    );

    // Act + Assert
    await expect(loadDataStore(dir)).rejects.toThrow(/runs\.csv:2/);
  });

  it('loads a 13-column file: empty web cells read as absent, filled ones as the uuid and the whole count', async () => {
    // Arrange - line 2 a legacy-style row with empty cells, line 3 a web row.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'runs.csv'),
      `${RUNS_HEADER}\n` +
        '2026-06-02,4:18 PM,Chick-fil-A,EATS,37,4.34,18.01,0.0,0.0,completed,South Richmond Hill,,\n' +
        '2026-06-04,6:41 PM,Taco Spot (12-34 Example Ave),EATS Delivery,62,6.12,22.4,3.25,0.0,completed,"Sample St, Queens, NY, US",1b2c3d4e-2222-4333-8444-555566667777,2\n',
    );

    // Act
    const store = await loadDataStore(dir);

    // Assert
    expect(store.runs.map((loaded) => [loaded.runUuid, loaded.tripsInRun])).toStrictEqual([
      [undefined, undefined],
      ['1b2c3d4e-2222-4333-8444-555566667777', 2],
    ]);
    expect(store.runs[0]).toStrictEqual(
      run(
        '2026-06-02',
        '4:18 PM',
        'Chick-fil-A',
        'EATS',
        37,
        4.34,
        '18.01',
        '0.0',
        '0.0',
        'completed',
        'South Richmond Hill',
      ),
    );
  });

  it.each([['2.5'], ['-1']])(
    'rejects a trips_in_run of %s naming the file, line, and column',
    async (tripsInRun) => {
      // Arrange - the bad count sits on line 3, after a valid line 2.
      const dir = await tempDir();
      await writeFile(
        path.join(dir, 'runs.csv'),
        `${RUNS_HEADER}\n` +
          '2026-06-02,4:18 PM,Chick-fil-A,EATS,37,4.34,18.01,0.0,0.0,completed,South Richmond Hill,,\n' +
          `2026-06-04,6:41 PM,Taco Spot (12-34 Example Ave),EATS Delivery,62,6.12,22.4,3.25,0.0,completed,Sample St,1b2c3d4e-2222-4333-8444-555566667777,${tripsInRun}\n`,
      );

      // Act + Assert
      await expect(loadDataStore(dir)).rejects.toThrow(/runs\.csv:3: .*trips_in_run/);
    },
  );

  it('rejects an unterminated quoted field naming the file', async () => {
    // Arrange - a lone opening quote never closes.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'runs.csv'),
      'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area\n' +
        '2026-06-02,4:18 PM,"Broken,EATS,37,4.34,18.01,0.0,0.0,completed,Somewhere\n',
    );

    // Act + Assert
    await expect(loadDataStore(dir)).rejects.toThrow(/runs\.csv.*unterminated/);
  });

  it('rejects a row with the wrong field count naming the file and line', async () => {
    // Arrange - line 2 carries 3 fields instead of 10.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'days.csv'),
      'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n' +
        '2026-06-02,Tue,190\n',
    );

    // Act + Assert
    await expect(loadDataStore(dir)).rejects.toThrow(/days\.csv:2: expected 10 fields, got 3/);
  });

  it('rejects a file whose header does not match the golden format', async () => {
    // Arrange
    const dir = await tempDir();
    await writeFile(path.join(dir, 'weeks.csv'), 'totally,wrong,header\n');

    // Act + Assert
    await expect(loadDataStore(dir)).rejects.toThrow(/weeks\.csv:1: unexpected header/);
  });

  it('round-trips a newline inside a quoted field through save and load', async () => {
    // Arrange - RFC-4180 quoted fields may span lines.
    const dir = await tempDir();
    const store: DataStore = {
      runs: [
        run(
          '2026-06-02',
          '4:18 PM',
          'Chick-fil-A',
          'EATS',
          37,
          4.34,
          '18.01',
          '0.0',
          '0.0',
          'completed',
          'Line One\nLine Two',
        ),
      ],
      days: [],
      weeks: [],
    };

    // Act
    await saveDataStore(dir, store);
    const loaded = await loadDataStore(dir);

    // Assert
    expect(loaded.runs).toStrictEqual(store.runs);
  });

  it('round-trips quoted fields through save and load', async () => {
    // Arrange
    const dir = await tempDir();
    const store: DataStore = {
      runs: [
        run(
          '2026-06-07',
          '7:02 PM',
          'Joe\'s "Best" Pizza',
          'EATS',
          30,
          5.5,
          '20.0',
          '5.0',
          '0.0',
          'completed',
          'Loring Ave, Brooklyn, NY, US',
        ),
      ],
      days: [day('2026-06-07', 'Sun', 100, 50, 1, 1, '15.0', '0.0', '5.0', '20.0')],
      weeks: [week('2026-06-01', '2026-06-08', 100, 50, 1, 5, '15.0', '0.0', '5.0', '20.0')],
    };

    // Act
    await saveDataStore(dir, store);
    const loaded = await loadDataStore(dir);

    // Assert
    expect(loaded).toStrictEqual(store);
  });

  it('keeps the last row of a hand-edited file missing its trailing newline', async () => {
    // Arrange - editors like VS Code save without a final \n by default; the
    // file's last row is a money row that must not silently vanish (I9a).
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'runs.csv'),
      'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area\n' +
        '2026-06-02,4:18 PM,Chick-fil-A,EATS,37,4.34,18.01,0.0,0.0,completed,South Richmond Hill',
    );

    // Act
    const store = await loadDataStore(dir);

    // Assert
    expect(store.runs).toStrictEqual([
      run(
        '2026-06-02',
        '4:18 PM',
        'Chick-fil-A',
        'EATS',
        37,
        4.34,
        '18.01',
        '0.0',
        '0.0',
        'completed',
        'South Richmond Hill',
      ),
    ]);
  });

  const DAYS_HEADER_LINE =
    'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n';
  const WEEKS_HEADER_LINE =
    'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points\n';

  it('reads empty online_min and active_min as unknown, never 0, and writes them back empty', async () => {
    // Arrange - a day and a week landed from the website with no minutes typed.
    const dir = await tempDir();
    const days = `${DAYS_HEADER_LINE}2026-06-02,Tue,,,4,3,56.42,0.0,11.91,68.33\n`;
    const weeks = `${WEEKS_HEADER_LINE}2026-06-01,2026-06-08,,,4,56.42,0.0,11.91,68.33,0\n`;
    await writeFile(path.join(dir, 'days.csv'), days);
    await writeFile(path.join(dir, 'weeks.csv'), weeks);

    // Act
    const store = await loadDataStore(dir);

    // Assert
    expect(store.days[0]).toMatchObject({ onlineMin: null, activeMin: null, totalCents: 6833 });
    expect(store.weeks[0]).toMatchObject({ onlineMin: null, activeMin: null });
    expect(serializeDays(store.days)).toBe(days);
    expect(serializeWeeks(store.weeks)).toBe(weeks);
  });

  it('rejects one of the two minutes empty without the other, naming the file and line', async () => {
    // Arrange - Number('') === 0, so a blanked field must never read as 0 (I9b).
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'days.csv'),
      `${DAYS_HEADER_LINE}2026-06-02,Tue,,165,4,3,56.42,0.0,11.91,68.33\n`,
    );

    // Act + Assert
    await expect(loadDataStore(dir)).rejects.toThrow(
      /days\.csv:2: .*online and active minutes are known together or not at all/,
    );
  });

  it('rejects an empty miles field naming the file and line instead of reading 0', async () => {
    // Arrange - same silent-zero hazard through the parseMilesNumber arm (I9b).
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'runs.csv'),
      'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area\n' +
        '2026-06-02,4:18 PM,Chick-fil-A,EATS,37,,18.01,0.0,0.0,completed,South Richmond Hill\n',
    );

    // Act + Assert
    await expect(loadDataStore(dir)).rejects.toThrow(
      /runs\.csv:2: miles is not a non-negative number: ""/,
    );
  });

  it('rethrows an unreadable file instead of presenting it as an empty store', async () => {
    // Arrange - chmod 000: only ENOENT means "fresh store"; EACCES must abort,
    // or a later merge would republish a store missing every untouched day (I9c).
    const dir = await tempDir();
    const file = path.join(dir, 'runs.csv');
    await writeFile(
      file,
      'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area\n',
    );
    await chmod(file, 0o000);

    // Act + Assert (restore perms so temp cleanup never trips on the file)
    try {
      await expect(loadDataStore(dir)).rejects.toThrow(/EACCES|permission denied/);
    } finally {
      await chmod(file, 0o600);
    }
  });
});

describe('mergeDataset', () => {
  const existingJun2First = run(
    '2026-06-02',
    '4:18 PM',
    'Chick-fil-A',
    'EATS',
    37,
    4.34,
    '18.01',
    '0.0',
    '0.0',
    'completed',
    'South Richmond Hill',
  );
  const existingJun2Second = run(
    '2026-06-02',
    '7:13 PM',
    "DICK'S Sporting Goods",
    'Shop&pay',
    73,
    11.71,
    '28.27',
    '6.46',
    '0.0',
    'completed',
    'Brooklyn',
  );
  const existingJun3Stale = run(
    '2026-06-03',
    '5:00 PM',
    'Stale Merchant',
    'EATS',
    10,
    1,
    '9.0',
    '0.0',
    '0.0',
    'completed',
    'Old Area',
  );
  const dayJun2 = day('2026-06-02', 'Tue', 190, 165, 4, 3, '56.42', '0.0', '11.91', '68.33');
  const dayJun3Stale = day('2026-06-03', 'Wed', 100, 90, 1, 1, '9.0', '0.0', '0.0', '9.0');
  const weekGolden = week(
    '2026-06-01',
    '2026-06-08',
    2419,
    2234,
    69,
    214,
    '946.6',
    '35.23',
    '169.05',
    '1150.88',
  );

  it('replaces every row of the ingested days and keeps other days untouched', () => {
    // Arrange - the incoming batch re-ingests Jun 3 with different rows.
    const existing: DataStore = {
      runs: [existingJun2First, existingJun2Second, existingJun3Stale],
      days: [dayJun2, dayJun3Stale],
      weeks: [weekGolden],
    };
    const freshJun3 = run(
      '2026-06-03',
      '6:41 PM',
      'Fresh Merchant',
      'EATS',
      20,
      3.2,
      '12.5',
      '2.5',
      '0.0',
      'completed',
      'New Area',
    );
    const freshDayJun3 = day('2026-06-03', 'Wed', 120, 100, 1, 1, '10.0', '0.0', '2.5', '12.5');

    // Act
    const merged = mergeDataset(existing, {
      runs: [freshJun3],
      days: [freshDayJun3],
      week: weekGolden,
    });

    // Assert - Jun 2 intact, stale Jun 3 gone, fresh Jun 3 in, sorted by date.
    expect(merged.runs).toStrictEqual([existingJun2First, existingJun2Second, freshJun3]);
    expect(merged.days).toStrictEqual([dayJun2, freshDayJun3]);
  });

  it('sorts replaced runs spillover-aware within a day', () => {
    // Arrange - a 1:30 AM spillover run belongs AFTER the 11:26 PM run.
    const spillover = run(
      '2026-06-03',
      '1:30 AM',
      'Night Owl',
      'EATS',
      25,
      6.1,
      '14.0',
      '3.0',
      '0.0',
      'completed',
      'Late Area',
    );
    const evening = run(
      '2026-06-03',
      '11:26 PM',
      'Evening Spot',
      'EATS',
      30,
      7.04,
      '16.21',
      '4.19',
      '0.0',
      'completed',
      'Brooklyn',
    );
    const dayJun3 = day('2026-06-03', 'Wed', 200, 150, 2, 2, '23.02', '0.0', '7.19', '30.21');

    // Act - incoming arrives spillover-first; the store must re-order.
    const merged = mergeDataset(
      { runs: [], days: [], weeks: [] },
      { runs: [spillover, evening], days: [dayJun3], week: weekGolden },
    );

    // Assert
    expect(merged.runs).toStrictEqual([evening, spillover]);
  });

  it('replaces the week row sharing week_start and keeps other weeks sorted', () => {
    // Arrange
    const laterWeek = week(
      '2026-06-08',
      '2026-06-15',
      1000,
      900,
      30,
      90,
      '400.0',
      '0.0',
      '80.0',
      '480.0',
    );
    const updatedGolden = week(
      '2026-06-01',
      '2026-06-08',
      2419,
      2234,
      69,
      214,
      '946.6',
      '35.23',
      '169.05',
      '1150.88',
    );

    // Act
    const merged = mergeDataset(
      { runs: [], days: [], weeks: [laterWeek] },
      { runs: [], days: [], week: updatedGolden },
    );

    // Assert - incoming week slots in before the existing later week.
    expect(merged.weeks).toStrictEqual([updatedGolden, laterWeek]);
  });

  it('does not mutate its inputs', () => {
    // Arrange
    const existing: DataStore = {
      runs: [existingJun3Stale],
      days: [dayJun3Stale],
      weeks: [weekGolden],
    };
    const incoming = {
      runs: [existingJun2First],
      days: [dayJun2],
      week: weekGolden,
    };
    const existingSnapshot = structuredClone(existing);
    const incomingSnapshot = structuredClone(incoming);

    // Act
    mergeDataset(existing, incoming);

    // Assert
    expect(existing).toStrictEqual(existingSnapshot);
    expect(incoming).toStrictEqual(incomingSnapshot);
  });
});

describe('mergeDataset + saveDataStore on the 13-column shape', () => {
  it('round-trips a store holding legacy and web-captured runs byte-for-byte', async () => {
    // Arrange - stored: a legacy Jun 2 run (empty web cells) and a web Jun 3
    // run; incoming: a web Jun 4 batch (one completed run, one unfulfilled).
    const dir = await tempDir();
    const storedText =
      `${RUNS_HEADER}\n` +
      '2026-06-02,4:18 PM,Chick-fil-A,EATS,37,4.34,18.01,0.0,0.0,completed,South Richmond Hill,,\n' +
      '2026-06-03,5:00 PM,Taco Spot (12-34 Example Ave),Courier,20,3.2,12.5,2.5,0.0,completed,"Sample St, Queens, NY, US",0a1b2c3d-1111-4222-8333-444455556666,1\n';
    await writeFile(path.join(dir, 'runs.csv'), storedText);
    const existing = await loadDataStore(dir);
    const incomingRuns = [
      webRun(
        run(
          '2026-06-04',
          '7:30 PM',
          'Taco Spot (12-34 Example Ave)',
          'EATS Delivery',
          0,
          0,
          '0.0',
          '0.0',
          '0.0',
          'unfulfilled',
          'Sample St, Queens, NY, US',
        ),
        '2c3d4e5f-3333-4444-8555-666677778888',
        0,
      ),
      webRun(
        run(
          '2026-06-04',
          '6:41 PM',
          'Taco Spot (12-34 Example Ave)',
          'EATS Delivery',
          62,
          6.12,
          '22.4',
          '3.25',
          '0.0',
          'completed',
          'Sample St, Queens, NY, US',
        ),
        '1b2c3d4e-2222-4333-8444-555566667777',
        2,
      ),
    ];
    const incomingWeek = week(
      '2026-06-01',
      '2026-06-08',
      300,
      200,
      4,
      9,
      '43.26',
      '0.0',
      '9.65',
      '52.91',
    );

    // Act
    const merged = mergeDataset(existing, {
      runs: incomingRuns,
      days: [],
      week: incomingWeek,
    });
    await saveDataStore(dir, merged);
    const savedText = await readFile(path.join(dir, 'runs.csv'), 'utf8');
    const reloaded = await loadDataStore(dir);

    // Assert
    expect(savedText).toBe(
      storedText +
        '2026-06-04,6:41 PM,Taco Spot (12-34 Example Ave),EATS Delivery,62,6.12,22.4,3.25,0.0,completed,"Sample St, Queens, NY, US",1b2c3d4e-2222-4333-8444-555566667777,2\n' +
        '2026-06-04,7:30 PM,Taco Spot (12-34 Example Ave),EATS Delivery,0,0.0,0.0,0.0,0.0,unfulfilled,"Sample St, Queens, NY, US",2c3d4e5f-3333-4444-8555-666677778888,0\n',
    );
    expect(reloaded.runs).toStrictEqual(merged.runs);
  });
});

describe('saveDataStore', () => {
  it('writes all three CSVs and leaves no temp files behind', async () => {
    // Arrange
    const dir = await tempDir();
    const store: DataStore = {
      runs: [
        run(
          '2026-06-02',
          '4:18 PM',
          'Chick-fil-A',
          'EATS',
          37,
          4.34,
          '18.01',
          '0.0',
          '0.0',
          'completed',
          'South Richmond Hill',
        ),
      ],
      days: [day('2026-06-02', 'Tue', 190, 165, 4, 3, '56.42', '0.0', '11.91', '68.33')],
      weeks: [
        week(
          '2026-06-01',
          '2026-06-08',
          2419,
          2234,
          69,
          214,
          '946.6',
          '35.23',
          '169.05',
          '1150.88',
        ),
      ],
    };

    // Act
    await saveDataStore(dir, store);

    // Assert
    const files = (await readdir(dir)).sort();
    expect(files).toStrictEqual(['days.csv', 'runs.csv', 'weeks.csv']);
    expect(await readFile(path.join(dir, 'runs.csv'), 'utf8')).toBe(serializeRuns(store.runs));
    expect(await readFile(path.join(dir, 'days.csv'), 'utf8')).toBe(serializeDays(store.days));
    expect(await readFile(path.join(dir, 'weeks.csv'), 'utf8')).toBe(serializeWeeks(store.weeks));
  });

  it('creates a missing data dir on first save', async () => {
    // Arrange - the --data flag may point at a directory that does not exist.
    const dir = path.join(await tempDir(), 'nested', 'data');
    const store: DataStore = { runs: [], days: [], weeks: [] };

    // Act
    await saveDataStore(dir, store);

    // Assert
    expect(await readFile(path.join(dir, 'runs.csv'), 'utf8')).toBe(serializeRuns([]));
  });

  it('cleans up staged temp files when publishing fails', async () => {
    // Arrange - days.csv exists as a DIRECTORY, so its rename must fail.
    const dir = await tempDir();
    await mkdir(path.join(dir, 'days.csv'));
    const store: DataStore = { runs: [], days: [], weeks: [] };

    // Act + Assert - the save fails loudly and leaves no .tmp residue behind.
    await expect(saveDataStore(dir, store)).rejects.toThrow();
    const leftover = (await readdir(dir)).filter((name) => name.endsWith('.tmp'));
    expect(leftover).toStrictEqual([]);
  });

  it('replaces existing files completely', async () => {
    // Arrange - pre-existing garbage must not survive the save.
    const dir = await tempDir();
    await writeFile(path.join(dir, 'runs.csv'), 'GARBAGE');
    const store: DataStore = {
      runs: [],
      days: [],
      weeks: [
        week(
          '2026-06-01',
          '2026-06-08',
          2419,
          2234,
          69,
          214,
          '946.6',
          '35.23',
          '169.05',
          '1150.88',
        ),
      ],
    };

    // Act
    await saveDataStore(dir, store);

    // Assert
    expect(await readFile(path.join(dir, 'runs.csv'), 'utf8')).toBe(serializeRuns([]));
  });
});
