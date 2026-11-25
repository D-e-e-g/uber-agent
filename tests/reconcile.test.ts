import { describe, expect, it } from 'vitest';
import { parseDollarsToCents } from '../src/money.js';
import {
  DaySummarySchema,
  RunSchema,
  WeekSummarySchema,
  type DaySummary,
  type Run,
  type WeekSummary,
} from '../src/schemas.js';
import {
  reconcile,
  reconcileDay,
  reconcileWeek,
  type ReconcileCheckId,
  type ReconcileFailure,
} from '../src/pipeline/reconcile.js';

// Builders mirror the store CSV column order, so each fixture reads like its CSV row.
// Parsing through the zod schemas catches fixture transcription mistakes at Arrange time.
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
  netFare: string,
  otherEarnings: string,
  tip: string,
  total: string,
  points: number,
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

// golden/runs.csv, earnings-day 2026-06-03 (Wed): 7 completed + 4 driver-cancels,
// plus a $28.87 Earnings Guarantee that lives on the day summary, not in a row.
const wednesdayRuns: readonly Run[] = [
  run(
    '2026-06-03',
    '8:22 PM',
    'Ideal Food Basket',
    'Shop&pay',
    58,
    9.54,
    '23.29',
    '7.54',
    '0.0',
    'completed',
    'Glendale',
  ),
  run(
    '2026-06-03',
    '9:20 PM',
    "Chili's Grill & Bar",
    'EATS',
    43,
    7.98,
    '29.03',
    '3.22',
    '0.0',
    'completed',
    'Brooklyn',
  ),
  run(
    '2026-06-03',
    '10:47 PM',
    'CVS (Queens Blvd)',
    'Shop&pay',
    38,
    6.74,
    '30.45',
    '14.18',
    '0.0',
    'completed',
    'Brooklyn',
  ),
  run(
    '2026-06-03',
    '11:22 PM',
    'Unknown (Metropolitan Ave Bklyn)',
    'EATS',
    0,
    0,
    '0.0',
    '0.0',
    '0.0',
    'driver_canceled',
    'Unknown',
  ),
  run(
    '2026-06-03',
    '11:23 PM',
    'Unknown (Metropolitan Ave Bklyn)',
    'EATS',
    0,
    0,
    '0.0',
    '0.0',
    '0.0',
    'driver_canceled',
    'Unknown',
  ),
  run(
    '2026-06-03',
    '11:29 PM',
    'Milk Bar - Williamsburg',
    'EATS',
    36,
    1.44,
    '9.28',
    '0.0',
    '0.0',
    'completed',
    'Brooklyn',
  ),
  run(
    '2026-06-03',
    '11:55 PM',
    'KOHARU Sushi & Ramen',
    'EATS',
    40,
    6.86,
    '26.08',
    '10.73',
    '0.0',
    'completed',
    'Astoria',
  ),
  run(
    '2026-06-03',
    '12:46 AM',
    'New Texas Fried Chicken',
    'EATS',
    38,
    5.49,
    '9.05',
    '0.0',
    '0.0',
    'completed',
    'Astoria',
  ),
  run(
    '2026-06-03',
    '12:47 AM',
    'Unknown (Northern Blvd Woodside)',
    'EATS',
    0,
    0,
    '0.0',
    '0.0',
    '0.0',
    'driver_canceled',
    'Unknown',
  ),
  run(
    '2026-06-03',
    '1:22 AM',
    'Unknown (31st St Astoria)',
    'EATS',
    0,
    0,
    '0.0',
    '0.0',
    '0.0',
    'driver_canceled',
    'Unknown',
  ),
  run(
    '2026-06-03',
    '1:27 AM',
    'Papa Johns (Woodside)',
    'EATS',
    20,
    3.49,
    '10.05',
    '1.89',
    '0.0',
    'completed',
    'Long Island City',
  ),
];

// golden/runs.csv, earnings-day 2026-06-05 (Fri): 9 completed + 1 paid customer
// cancel + 2 driver-cancels; the 12:17-3:17 AM rows are post-midnight spillover.
const fridayRuns: readonly Run[] = [
  run(
    '2026-06-05',
    '8:02 PM',
    'Pacsun (Elmhurst)',
    'Shop&pay',
    77,
    15.21,
    '17.67',
    '0.0',
    '0.0',
    'completed',
    'Whitestone',
  ),
  run(
    '2026-06-05',
    '9:19 PM',
    'Target (College Point)',
    'Shop&pay',
    49,
    8.75,
    '12.18',
    '0.0',
    '0.0',
    'completed',
    'Astoria',
  ),
  run(
    '2026-06-05',
    '9:59 PM',
    'Target (22-11 31st St)',
    'Shop&pay',
    0,
    0,
    '0.0',
    '0.0',
    '0.0',
    'driver_canceled',
    'Unknown',
  ),
  run(
    '2026-06-05',
    '10:21 PM',
    'Courier (Astoria→Lexington)',
    'Courier',
    43,
    6.15,
    '14.51',
    '2.58',
    '7.46',
    'completed',
    'Manhattan',
  ),
  run(
    '2026-06-05',
    '12:17 AM',
    'Habiba Food Truck',
    'EATS',
    24,
    3.43,
    '12.04',
    '0.0',
    '0.0',
    'completed',
    'Woodside',
  ),
  run(
    '2026-06-05',
    '12:46 AM',
    'CVS (Queens Blvd)',
    'Shop&pay',
    51,
    5.27,
    '19.08',
    '0.0',
    '0.0',
    'completed',
    'Brooklyn',
  ),
  run(
    '2026-06-05',
    '1:20 AM',
    '42 Hotel',
    'Courier Saver',
    0,
    0,
    '5.0',
    '0.0',
    '0.0',
    'customer_canceled_paid',
    'Brooklyn',
  ),
  run(
    '2026-06-05',
    '1:21 AM',
    'Rosas Pizza',
    'EATS',
    50,
    8.04,
    '16.92',
    '5.0',
    '0.0',
    'completed',
    'Maspeth',
  ),
  run(
    '2026-06-05',
    '2:11 AM',
    "McDonald's (Maspeth)",
    'EATS',
    24,
    2.68,
    '6.66',
    '0.0',
    '0.0',
    'completed',
    'Woodside',
  ),
  run(
    '2026-06-05',
    '2:28 AM',
    'DiWine (Steinway St)',
    'EATS',
    0,
    0,
    '0.0',
    '0.0',
    '0.0',
    'driver_canceled',
    'Unknown',
  ),
  run(
    '2026-06-05',
    '2:37 AM',
    'Gopuff (Astoria)',
    'EATS',
    27,
    3.52,
    '12.37',
    '5.0',
    '0.0',
    'completed',
    'Astoria',
  ),
  run(
    '2026-06-05',
    '3:17 AM',
    'Gopuff (Tapscott St)',
    'EATS',
    36,
    18.98,
    '31.08',
    '4.32',
    '0.0',
    'completed',
    'Brooklyn',
  ),
];

// golden/days.csv - all six worked days of the golden week.
const tuesday = day('2026-06-02', 'Tue', 190, 165, 4, 3, '56.42', '0.0', '11.91', '68.33');
const wednesday = day('2026-06-03', 'Wed', 295, 273, 9, 7, '99.67', '28.87', '37.56', '166.1');
const thursday = day('2026-06-04', 'Thu', 449, 409, 15, 10, '134.85', '0.0', '36.75', '171.6');
const friday = day('2026-06-05', 'Fri', 419, 367, 9, 9, '130.61', '6.36', '16.9', '153.87');
const saturday = day('2026-06-06', 'Sat', 406, 394, 12, 7, '260.13', '0.0', '23.95', '284.08');
const sunday = day('2026-06-07', 'Sun', 657, 625, 20, 12, '264.92', '0.0', '41.98', '306.9');
const goldenDays: readonly DaySummary[] = [tuesday, wednesday, thursday, friday, saturday, sunday];

// golden/weeks.csv - the verified $1,150.88 week (online/active drift 3 and 1 min under Σ(days)).
const goldenWeek = week(
  '2026-06-01',
  '2026-06-08',
  2419,
  2234,
  69,
  '946.6',
  '35.23',
  '169.05',
  '1150.88',
  214,
);

// Synthetic week covering only Wed + Fri: every field is the exact two-day sum.
const wedFriWeek = week(
  '2026-06-03',
  '2026-06-06',
  714,
  640,
  18,
  '230.28',
  '35.23',
  '54.46',
  '319.97',
  0,
);

function byCheck(
  failures: readonly ReconcileFailure[],
  check: ReconcileCheckId,
): ReconcileFailure | undefined {
  return failures.find((failure) => failure.check === check);
}

describe('reconcileDay', () => {
  it('passes the golden Wednesday, including its $28.87 other-earnings top-up', () => {
    expect(reconcileDay(wednesdayRuns, wednesday)).toEqual([]);
  });

  it('passes the golden Friday, counting the paid customer cancel as money but not as a completed run', () => {
    expect(reconcileDay(fridayRuns, friday)).toEqual([]);
  });

  it('reports day_total and day_net_fare, in exact cents, when a run total is misread', () => {
    // Arrange: Ideal Food Basket $23.29 misread as $24.29 (+100 cents).
    const corrupted = wednesdayRuns.map((row) =>
      row.merchant === 'Ideal Food Basket'
        ? RunSchema.parse({ ...row, totalCents: parseDollarsToCents('24.29') })
        : row,
    );

    // Act
    const failures = reconcileDay(corrupted, wednesday);

    // Assert: the report names the day, the check, and expected vs actual in cents.
    const total = byCheck(failures, 'day_total');
    expect(total).toMatchObject({
      scope: '2026-06-03',
      unit: 'cents',
      expected: 16610,
      actual: 16710,
    });
    expect(total?.message).toContain('2026-06-03');
    expect(total?.message).toContain('166.1');
    expect(byCheck(failures, 'day_net_fare')).toMatchObject({ expected: 9967, actual: 10067 });
    expect(byCheck(failures, 'day_tips')).toBeUndefined();
  });

  it('reports day_tips and day_net_fare when a tip is misread', () => {
    // Arrange: the $7.54 tip misread as $8.04; the run total stays right.
    const corrupted = wednesdayRuns.map((row) =>
      row.merchant === 'Ideal Food Basket'
        ? RunSchema.parse({ ...row, tipCents: parseDollarsToCents('8.04') })
        : row,
    );

    const failures = reconcileDay(corrupted, wednesday);

    expect(byCheck(failures, 'day_tips')).toMatchObject({ expected: 3756, actual: 3806 });
    expect(byCheck(failures, 'day_net_fare')).toMatchObject({ expected: 9967, actual: 9917 });
    expect(byCheck(failures, 'day_total')).toBeUndefined();
  });

  it('cannot see a missing $0 driver-cancel row - the documented reconciliation blind spot', () => {
    const missingCancel = wednesdayRuns.filter((row) => row.startTime !== '11:22 PM');
    expect(reconcileDay(missingCancel, wednesday)).toEqual([]);
  });

  it('reports day_total and day_net_fare when a completed run is missing', () => {
    // Milk Bar carried $9.28 and no tip, so the tip check alone stays quiet.
    const missingRun = wednesdayRuns.filter((row) => row.merchant !== 'Milk Bar - Williamsburg');

    const failures = reconcileDay(missingRun, wednesday);

    expect(byCheck(failures, 'day_total')).toMatchObject({ expected: 16610, actual: 15682 });
    expect(byCheck(failures, 'day_net_fare')).toMatchObject({ expected: 9967, actual: 9039 });
    expect(byCheck(failures, 'day_tips')).toBeUndefined();
  });

  it('reports trip_count_delta when the Uber trip count is below the completed-run count', () => {
    // A run misbinned into this day (or a misread counter) makes the delta negative.
    const misread = DaySummarySchema.parse({ ...wednesday, uberTripCount: 6 });

    const failures = reconcileDay(wednesdayRuns, misread);

    expect(byCheck(failures, 'trip_count_delta')).toMatchObject({
      scope: '2026-06-03',
      unit: 'count',
      expected: 7,
      actual: 6,
    });
  });
});

describe('reconcileWeek', () => {
  it('passes the golden week, tolerating the 3- and 1-minute rounding drifts', () => {
    expect(reconcileWeek(goldenDays, goldenWeek)).toEqual([]);
  });

  it('refuses a week that states minutes while a day of it has none: the sum would be short', () => {
    const [first, ...rest] = goldenDays;
    if (first === undefined) throw new Error('the golden week has days');
    const days = [{ ...first, onlineMin: null, activeMin: null }, ...rest];

    const failures = reconcileWeek(days, goldenWeek);

    expect(failures.map((failure) => failure.check)).toStrictEqual([
      'week_online_min',
      'week_active_min',
    ]);
    expect(failures[0]?.message).toContain(
      `the week states online minutes but ${first.date} has none`,
    );
  });

  it('reports week_online_min when minute drift exceeds ±(days/2)', () => {
    // Σ(day online) = 2416; a drift of 3 is allowed for 6 days, 4 is not.
    const drifted = WeekSummarySchema.parse({ ...goldenWeek, onlineMin: 2420 });

    const failures = reconcileWeek(goldenDays, drifted);

    expect(byCheck(failures, 'week_online_min')).toMatchObject({
      unit: 'minutes',
      expected: 2420,
      actual: 2416,
    });
    expect(byCheck(failures, 'week_active_min')).toBeUndefined();
  });

  it('reports week money mismatches down to one cent', () => {
    // Tip and total both +1¢ keeps the schema's breakdown invariant intact.
    const offByOne = WeekSummarySchema.parse({
      ...goldenWeek,
      tipCents: goldenWeek.tipCents + 1,
      totalCents: goldenWeek.totalCents + 1,
    });

    const failures = reconcileWeek(goldenDays, offByOne);

    expect(byCheck(failures, 'week_tips')).toMatchObject({
      unit: 'cents',
      expected: 16906,
      actual: 16905,
    });
    expect(byCheck(failures, 'week_total')).toMatchObject({ expected: 115089, actual: 115088 });
    expect(byCheck(failures, 'week_net_fare')).toBeUndefined();
  });

  it('reports week_trip_count on any mismatch', () => {
    const misread = WeekSummarySchema.parse({ ...goldenWeek, uberTripCount: 70 });

    const failures = reconcileWeek(goldenDays, misread);

    expect(byCheck(failures, 'week_trip_count')).toMatchObject({
      unit: 'count',
      expected: 70,
      actual: 69,
    });
  });
});

describe('reconcile', () => {
  it('passes a Wed+Fri slice against a week summary built from those two days', () => {
    const report = reconcile([...wednesdayRuns, ...fridayRuns], [wednesday, friday], wedFriWeek);

    expect(report).toEqual({ ok: true, failures: [] });
  });

  it('refuses a run whose earnings date has no captured day summary', () => {
    const stray = run(
      '2026-06-09',
      '1:00 PM',
      'Gopuff (Astoria)',
      'EATS',
      20,
      2,
      '10.0',
      '0.0',
      '0.0',
      'completed',
      'Astoria',
    );

    const report = reconcile(
      [...wednesdayRuns, ...fridayRuns, stray],
      [wednesday, friday],
      wedFriWeek,
    );

    expect(report.ok).toBe(false);
    expect(byCheck(report.failures, 'unmatched_day')).toMatchObject({
      scope: '2026-06-09',
      unit: 'count',
      actual: 1,
    });
  });

  it('fails a day summary that has no runs at all instead of skipping it', () => {
    const tueOnlyWeek = week(
      '2026-06-02',
      '2026-06-03',
      190,
      165,
      4,
      '56.42',
      '0.0',
      '11.91',
      '68.33',
      0,
    );

    const report = reconcile([], [tuesday], tueOnlyWeek);

    expect(report.ok).toBe(false);
    expect(byCheck(report.failures, 'day_total')).toMatchObject({
      scope: '2026-06-02',
      expected: 6833,
      actual: 0,
    });
    expect(byCheck(report.failures, 'day_tips')).toBeDefined();
    expect(byCheck(report.failures, 'day_net_fare')).toBeDefined();
  });

  it('aggregates failures across multiple bad days', () => {
    const inflate = (row: Run): Run =>
      RunSchema.parse({ ...row, totalCents: row.totalCents + 100 });
    const badWednesday = wednesdayRuns.map((row, index) => (index === 0 ? inflate(row) : row));
    const badFriday = fridayRuns.map((row, index) => (index === 0 ? inflate(row) : row));

    const report = reconcile([...badWednesday, ...badFriday], [wednesday, friday], wedFriWeek);

    const scopes = report.failures.map((failure) => failure.scope);
    expect(report.ok).toBe(false);
    expect(scopes).toContain('2026-06-03');
    expect(scopes).toContain('2026-06-05');
  });

  it('reports day_outside_week for an all-zero day dated outside the week', () => {
    // Review I2 probe: an all-zero stray day moves no money checksum and
    // WIDENS the minute-drift allowance (±days/2), so the gate said ok:true.
    const strayZeroDay = day('2026-07-30', 'Thu', 0, 0, 0, 0, '0.0', '0.0', '0.0', '0.0');

    const report = reconcile(
      [...wednesdayRuns, ...fridayRuns],
      [wednesday, friday, strayZeroDay],
      wedFriWeek,
    );

    expect(report.ok).toBe(false);
    expect(byCheck(report.failures, 'day_outside_week')).toMatchObject({
      scope: '2026-07-30',
      unit: 'count',
      expected: 0,
      actual: 1,
    });
    expect(byCheck(report.failures, 'day_outside_week')?.message).toMatch(
      /outside the week 2026-06-03 to 2026-06-06/,
    );
  });

  it('reports day_outside_week for a day dated before the week, not just after', () => {
    // Mutation audit: every prior stray-day fixture was dated AFTER the week,
    // leaving the date < weekStart half of the fence unexercised.
    const strayEarly = day('2026-05-15', 'Fri', 0, 0, 0, 0, '0.0', '0.0', '0.0', '0.0');

    const report = reconcile([], [wednesday, friday, strayEarly], wedFriWeek);

    expect(byCheck(report.failures, 'day_outside_week')).toMatchObject({ scope: '2026-05-15' });
  });

  it('lists day_outside_week and unmatched_day failures in date order', () => {
    const strayLate = day('2026-07-30', 'Thu', 0, 0, 0, 0, '0.0', '0.0', '0.0', '0.0');
    const strayEarly = day('2026-05-15', 'Fri', 0, 0, 0, 0, '0.0', '0.0', '0.0', '0.0');
    const orphan = (date: string) =>
      run(
        date,
        '1:00 PM',
        'Gopuff (Astoria)',
        'EATS',
        20,
        2,
        '10.0',
        '0.0',
        '0.0',
        'completed',
        'Astoria',
      );

    const report = reconcile(
      [...wednesdayRuns, ...fridayRuns, orphan('2026-06-07'), orphan('2026-06-04')],
      [wednesday, friday, strayLate, strayEarly],
      wedFriWeek,
    );

    const scopesOf = (check: ReconcileCheckId) =>
      report.failures.filter((failure) => failure.check === check).map((failure) => failure.scope);
    expect(scopesOf('day_outside_week')).toEqual(['2026-05-15', '2026-07-30']);
    expect(scopesOf('unmatched_day')).toEqual(['2026-06-04', '2026-06-07']);
  });

  it('names all four week money check ids and the week scope when every field mismatches', () => {
    const inflated = week(
      '2026-06-03',
      '2026-06-06',
      800,
      700,
      25,
      '231.28',
      '36.23',
      '55.46',
      '322.97',
      0,
    );

    const report = reconcile([...wednesdayRuns, ...fridayRuns], [wednesday, friday], inflated);

    const weekChecks = ['week_net_fare', 'week_other_earnings', 'week_tips', 'week_total'] as const;
    for (const check of weekChecks) {
      expect(byCheck(report.failures, check)).toBeDefined();
    }
    expect(byCheck(report.failures, 'week_total')?.scope).toBe('week 2026-06-03 to 2026-06-06');
  });

  it('gives every failure a message that names its scope', () => {
    // The driver reads refusal messages directly - a blank or scope-less
    // message would make a failing gate undebuggable.
    const strayZero = day('2026-07-30', 'Thu', 0, 0, 0, 0, '0.0', '0.0', '0.0', '0.0');
    const orphan = run(
      '2026-06-09',
      '1:00 PM',
      'Gopuff (Astoria)',
      'EATS',
      20,
      2,
      '10.0',
      '0.0',
      '0.0',
      'completed',
      'Astoria',
    );
    const inflate = (row: Run): Run =>
      RunSchema.parse({ ...row, totalCents: row.totalCents + 100 });
    const badWednesday = wednesdayRuns.map((row, index) => (index === 0 ? inflate(row) : row));
    const offWeek = week(
      '2026-06-03',
      '2026-06-06',
      800,
      700,
      25,
      '231.28',
      '36.23',
      '55.46',
      '322.97',
      0,
    );

    const report = reconcile(
      [...badWednesday, ...fridayRuns, orphan],
      [wednesday, friday, strayZero],
      offWeek,
    );

    const checksSeen = new Set(report.failures.map((failure) => failure.check));
    expect(checksSeen).toEqual(
      new Set([
        'day_outside_week',
        'unmatched_day',
        'day_total',
        'day_net_fare',
        'week_net_fare',
        'week_other_earnings',
        'week_tips',
        'week_total',
        'week_trip_count',
        'week_online_min',
        'week_active_min',
      ]),
    );
    for (const failure of report.failures) {
      expect(failure.message).toContain(failure.scope);
      expect(failure.message.length).toBeGreaterThan(failure.scope.length);
    }
  });

  it('does not flag day summaries on the inclusive week boundaries as outside', () => {
    const boundaryWeek = week(
      '2026-06-02',
      '2026-06-05',
      714,
      640,
      18,
      '230.28',
      '35.23',
      '54.46',
      '319.97',
      0,
    );

    const report = reconcile([], [tuesday, wednesday, friday], boundaryWeek);

    expect(byCheck(report.failures, 'day_outside_week')).toBeUndefined();
  });
});
