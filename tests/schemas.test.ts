import { describe, expect, it } from 'vitest';
import {
  DaySummarySchema,
  RunSchema,
  ScreenshotExtractionSchema,
  WeekSummarySchema,
} from '../src/schemas.js';

// Fixtures are real rows from the verified golden week (golden/*.csv, Jun 1-8 2026).
const goldenRun = {
  earningsDate: '2026-06-02',
  startTime: '4:18 PM',
  merchant: 'Chick-fil-A',
  type: 'EATS',
  durationMin: 37,
  miles: 4.34,
  totalCents: 1801,
  tipCents: 0,
  tollCents: 0,
  status: 'completed',
  dropoffArea: 'South Richmond Hill',
};

const goldenDay = {
  date: '2026-06-03',
  dayOfWeek: 'Wed',
  onlineMin: 295,
  activeMin: 273,
  uberTripCount: 9,
  completedRuns: 7,
  netFareCents: 9967,
  otherEarningsCents: 2887,
  tipCents: 3756,
  totalCents: 16610,
};

const goldenWeek = {
  weekStart: '2026-06-01',
  weekEnd: '2026-06-08',
  onlineMin: 2419,
  activeMin: 2234,
  uberTripCount: 69,
  netFareCents: 94660,
  otherEarningsCents: 3523,
  tipCents: 16905,
  totalCents: 115088,
  points: 214,
};

describe('RunSchema', () => {
  it('accepts a golden completed run', () => {
    const result = RunSchema.safeParse(goldenRun);
    expect(result.success).toBe(true);
  });

  it('accepts a $0 driver-canceled run', () => {
    const cancel = {
      ...goldenRun,
      merchant: 'Unknown (Metropolitan Ave Bklyn)',
      durationMin: 0,
      miles: 0,
      totalCents: 0,
      status: 'driver_canceled',
      dropoffArea: 'Unknown',
    };
    expect(RunSchema.safeParse(cancel).success).toBe(true);
  });

  it('accepts a paid customer cancellation', () => {
    const paidCancel = { ...goldenRun, totalCents: 500, status: 'customer_canceled_paid' };
    expect(RunSchema.safeParse(paidCancel).success).toBe(true);
  });

  it("accepts a driver-canceled run carrying the app's cancellation fee", () => {
    // Real row, week 2026-08-24 (IMG_4924): "$4.00 · Shop and pay · You
    // canceled" at Walgreens. The app pays a fee on some driver cancels;
    // refusing it made the extraction retry loop zero the fee and the day
    // stopped summing by exactly $4.00.
    const paidDriverCancel = {
      ...goldenRun,
      merchant: 'Walgreens (12704 Guy R Brewer Blvd)',
      type: 'Shop and pay',
      durationMin: 0,
      miles: 0,
      totalCents: 400,
      status: 'driver_canceled',
      dropoffArea: 'Guy R Brewer Blvd, Jamaica, NY, US',
    };
    expect(RunSchema.safeParse(paidDriverCancel).success).toBe(true);
  });

  it('rejects a canceled run that carries a tip - cancels are never tipped', () => {
    const tippedDriverCancel = {
      ...goldenRun,
      totalCents: 400,
      tipCents: 100,
      status: 'driver_canceled',
    };
    const tippedCustomerCancel = {
      ...goldenRun,
      totalCents: 500,
      tipCents: 100,
      status: 'customer_canceled_paid',
    };
    expect(RunSchema.safeParse(tippedDriverCancel).success).toBe(false);
    expect(RunSchema.safeParse(tippedCustomerCancel).success).toBe(false);
  });

  it('accepts an unfulfilled run - listed at $0, 0 minutes, 0 miles, with a real dropoff', () => {
    // Arrange - synthetic: the web feed's UNFULFILLED row, a run never delivered.
    const unfulfilled = {
      ...goldenRun,
      merchant: 'Taco Spot (12-34 Example Ave)',
      durationMin: 0,
      miles: 0,
      totalCents: 0,
      tipCents: 0,
      status: 'unfulfilled',
      dropoffArea: 'Sample St, Queens, NY, US',
    };

    // Act
    const result = RunSchema.safeParse(unfulfilled);

    // Assert
    expect(result.success).toBe(true);
  });

  it('refuses an unfulfilled run carrying a tip - a run never delivered is never tipped', () => {
    // Arrange - total covers the tip, so only the cancel-tip rule can refuse it.
    const tippedUnfulfilled = {
      ...goldenRun,
      durationMin: 0,
      miles: 0,
      totalCents: 100,
      tipCents: 100,
      status: 'unfulfilled',
    };

    // Act
    const result = RunSchema.safeParse(tippedUnfulfilled);

    // Assert
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toStrictEqual([
      'canceled runs carry no tip',
    ]);
  });

  it('carries the optional web run uuid and trip count through when present', () => {
    // Arrange - synthetic uuid; a two-leg run.
    const webRun = {
      ...goldenRun,
      runUuid: '1b2c3d4e-2222-4333-8444-555566667777',
      tripsInRun: 2,
    };

    // Act
    const parsed = RunSchema.parse(webRun);

    // Assert
    expect(parsed.runUuid).toBe('1b2c3d4e-2222-4333-8444-555566667777');
    expect(parsed.tripsInRun).toBe(2);
  });

  it('refuses a run uuid without a trip count, and the reverse - the web fields come together', () => {
    // Act
    const uuidOnly = RunSchema.safeParse({
      ...goldenRun,
      runUuid: '1b2c3d4e-2222-4333-8444-555566667777',
    });
    const countOnly = RunSchema.safeParse({ ...goldenRun, tripsInRun: 1 });

    // Assert
    expect(uuidOnly.success).toBe(false);
    expect(countOnly.success).toBe(false);
  });

  it.each([
    ['an empty run uuid', { runUuid: '' }],
    ['a fractional trip count', { tripsInRun: 2.5 }],
    ['a negative trip count', { tripsInRun: -1 }],
  ])('refuses %s when the web fields are present', (_label, override) => {
    // Act
    const result = RunSchema.safeParse({
      ...goldenRun,
      runUuid: '1b2c3d4e-2222-4333-8444-555566667777',
      tripsInRun: 1,
      ...override,
    });

    // Assert
    expect(result.success).toBe(false);
  });

  it('rejects tip greater than total', () => {
    const bad = { ...goldenRun, tipCents: goldenRun.totalCents + 1 };
    expect(RunSchema.safeParse(bad).success).toBe(false);
  });

  it('accepts the golden toll run - the toll rides inside the total', () => {
    // The real Fri Jun 5 toll run: $11.93 total = $4.47 pay + $7.46 toll payback.
    const tollRun = { ...goldenRun, totalCents: 1193, tollCents: 746 };
    expect(RunSchema.safeParse(tollRun).success).toBe(true);
  });

  it('rejects a toll greater than the run total', () => {
    const bad = { ...goldenRun, tollCents: goldenRun.totalCents + 1 };
    expect(RunSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects tip plus toll exceeding the total, even when each fits alone', () => {
    // Both components live inside the total; independent checks miss the sum.
    const bad = { ...goldenRun, totalCents: 1000, tipCents: 800, tollCents: 900 };
    expect(RunSchema.safeParse(bad).success).toBe(false);
  });

  it('accepts a website row whose toll is larger than its pay: the site pays a toll back beside the pay, not inside it', () => {
    // The site's card: "Your earnings" $18.40, then "Refunds: Toll" $27.15,
    // then "Trip balance" $45.55.
    const webRow = { ...goldenRun, runUuid: '3d4e5f6a-0000-4000-8000-000000000001', tripsInRun: 1 };
    const tollBesidePay = { ...webRow, totalCents: 1840, tollCents: 2715 };
    const withTip = { ...webRow, totalCents: 1000, tipCents: 800, tollCents: 900 };

    expect(RunSchema.safeParse(tollBesidePay).success).toBe(true);
    expect(RunSchema.safeParse(withTip).success).toBe(true);
    expect(RunSchema.safeParse({ ...withTip, tipCents: 1001 }).success).toBe(false);
  });

  it.each([
    ['US-style date', { earningsDate: '06/02/2026' }],
    ['24h clock time', { startTime: '16:18' }],
    ['lowercase meridiem', { startTime: '4:18 pm' }],
    ['trailing junk after clock time', { startTime: '4:18 PM EST' }],
    ['leading junk before clock time', { startTime: 'ETA 4:18 PM' }],
    ['unknown status', { status: 'canceled' }],
    ['fractional cents', { totalCents: 18.01 }],
    ['negative cents', { tipCents: -1 }],
    ['empty merchant', { merchant: '' }],
  ])('rejects %s', (_label, override) => {
    expect(RunSchema.safeParse({ ...goldenRun, ...override }).success).toBe(false);
  });
});

describe('DaySummarySchema', () => {
  it('accepts a golden day summary', () => {
    expect(DaySummarySchema.safeParse(goldenDay).success).toBe(true);
  });

  it('rejects a breakdown that does not sum to the total', () => {
    const bad = { ...goldenDay, totalCents: goldenDay.totalCents + 1 };
    expect(DaySummarySchema.safeParse(bad).success).toBe(false);
  });

  it('rejects active minutes exceeding online minutes', () => {
    const bad = { ...goldenDay, activeMin: goldenDay.onlineMin + 1 };
    expect(DaySummarySchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a spelled-out day of week', () => {
    const bad = { ...goldenDay, dayOfWeek: 'Wednesday' };
    expect(DaySummarySchema.safeParse(bad).success).toBe(false);
  });
});

describe('WeekSummarySchema', () => {
  it('accepts the golden week summary', () => {
    expect(WeekSummarySchema.safeParse(goldenWeek).success).toBe(true);
  });

  it('rejects a breakdown that does not sum to the total', () => {
    const bad = { ...goldenWeek, netFareCents: goldenWeek.netFareCents + 1 };
    expect(WeekSummarySchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a week that ends before it starts', () => {
    const bad = { ...goldenWeek, weekStart: '2026-06-09' };
    expect(WeekSummarySchema.safeParse(bad).success).toBe(false);
  });
});

describe('ScreenshotExtractionSchema', () => {
  const runRow = {
    rowKind: 'run',
    dayLabel: 'Fri, Jun 5',
    timeLabel: '10:42 PM',
    merchant: 'Gopuff',
    type: 'EATS',
    durationSec: 19 * 60 + 53,
    miles: 3.2,
    totalCents: 1234,
    tipCents: 200,
    tollCents: 0,
    status: 'completed',
    dropoffArea: 'Brooklyn',
  };

  const otherEarningsRow = {
    rowKind: 'other_earnings',
    dayLabel: 'Fri, Jun 5',
    timeLabel: '10:19 AM',
    label: 'Earnings Guarantee',
    amountCents: 636,
  };

  it('accepts a trip-list extraction with run and other-earnings rows', () => {
    const extraction = {
      screenType: 'trip_list',
      rangeLabel: '6/6-6/7',
      rows: [runRow, otherEarningsRow],
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(true);
  });

  it("accepts an extracted driver-canceled row that shows the app's cancellation fee", () => {
    // The surface that actually bit (week 2026-08-24, IMG_4924): the retry
    // loop validates extraction rows, so a paid "You canceled" row must pass
    // HERE or the model gets told to zero it.
    const paidDriverCancel = {
      ...runRow,
      timeLabel: '7:30 PM',
      merchant: 'Walgreens (12704 Guy R Brewer Blvd)',
      type: 'Shop and pay',
      durationSec: 0,
      miles: 0,
      totalCents: 400,
      tipCents: 0,
      status: 'driver_canceled',
      dropoffArea: 'Guy R Brewer Blvd, Jamaica, NY, US',
    };
    const extraction = {
      screenType: 'trip_list',
      rangeLabel: '8/24 - 8/30',
      rows: [paidDriverCancel],
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(true);
  });

  it('defaults clippedRowCount to 0 when absent - pre-I5 cache entries stay valid', () => {
    // The paid extraction cache stores validated trip lists written before
    // clip accounting existed; a required field would invalidate all 64.
    const extraction = {
      screenType: 'trip_list',
      rows: [runRow],
    };
    const result = ScreenshotExtractionSchema.parse(extraction);
    if (result.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(result.clippedRowCount).toBe(0);
  });

  it('rejects a negative or fractional clippedRowCount', () => {
    expect(
      ScreenshotExtractionSchema.safeParse({
        screenType: 'trip_list',
        rows: [runRow],
        clippedRowCount: -1,
      }).success,
    ).toBe(false);
    expect(
      ScreenshotExtractionSchema.safeParse({
        screenType: 'trip_list',
        rows: [runRow],
        clippedRowCount: 1.5,
      }).success,
    ).toBe(false);
  });

  it('carries tollCents through a run row - the toll line is data, not decoration', () => {
    const extraction = {
      screenType: 'trip_list',
      rows: [{ ...runRow, tollCents: 746 }],
    };
    const result = ScreenshotExtractionSchema.safeParse(extraction);
    expect(result.success).toBe(true);
    if (!result.success || result.data.screenType !== 'trip_list') {
      throw new Error('expected a parsed trip_list');
    }
    const row = result.data.rows[0];
    if (row?.rowKind !== 'run') throw new Error('expected a run row');
    expect(row.tollCents).toBe(746);
  });

  it('rejects a run row without tollCents - a no-toll row must state 0 explicitly', () => {
    const { tollCents: _omitted, ...missingToll } = { ...runRow, tollCents: 0 };
    const extraction = { screenType: 'trip_list', rows: [missingToll] };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });

  it('rejects an extraction toll greater than the row total', () => {
    const extraction = {
      screenType: 'trip_list',
      rows: [{ ...runRow, tollCents: runRow.totalCents + 1 }],
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });

  it('rejects an extraction row whose tip plus toll exceeds the total', () => {
    const extraction = {
      screenType: 'trip_list',
      rows: [{ ...runRow, totalCents: 1000, tipCents: 800, tollCents: 900 }],
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });

  it('accepts a daily summary extraction (golden Friday)', () => {
    const extraction = {
      screenType: 'daily_summary',
      date: '2026-06-05',
      onlineMin: 419,
      activeMin: 367,
      uberTripCount: 9,
      netFareCents: 13061,
      otherEarningsCents: 636,
      tipCents: 1690,
      totalCents: 15387,
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(true);
  });

  it('accepts a weekly summary extraction (golden week)', () => {
    const extraction = { ...goldenWeek, screenType: 'weekly_summary' };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(true);
  });

  it('rejects a weekly extraction whose week ends before it starts - parity with the storage schema', () => {
    // Review I3: this refinement existed only on the storage WeekSummarySchema,
    // so a swapped-dates misread passed extraction validation, skipped the
    // retry loop, and was written to the paid cache as good.
    const reversed = {
      ...goldenWeek,
      screenType: 'weekly_summary',
      weekStart: '2026-06-08',
      weekEnd: '2026-06-01',
    };
    expect(ScreenshotExtractionSchema.safeParse(reversed).success).toBe(false);
  });

  it('rejects a weekly extraction whose weekStart equals weekEnd', () => {
    const collapsed = {
      ...goldenWeek,
      screenType: 'weekly_summary',
      weekEnd: goldenWeek.weekStart,
    };
    expect(ScreenshotExtractionSchema.safeParse(collapsed).success).toBe(false);
  });

  it('rejects an unknown screen type', () => {
    expect(ScreenshotExtractionSchema.safeParse({ screenType: 'map_view' }).success).toBe(false);
  });

  it('rejects a trip-list row with an empty day-section label', () => {
    const extraction = { screenType: 'trip_list', rows: [{ ...runRow, dayLabel: '' }] };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });

  it('accepts a run row with dayLabel omitted - no header visible in-frame', () => {
    const { dayLabel: _omitted, ...unlabeled } = runRow;
    const extraction = { screenType: 'trip_list', rows: [unlabeled] };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(true);
  });

  it('accepts an other-earnings row with dayLabel omitted', () => {
    const { dayLabel: _omitted, ...unlabeled } = otherEarningsRow;
    const extraction = { screenType: 'trip_list', rows: [unlabeled] };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(true);
  });

  it('rejects a daily summary whose breakdown does not sum to the total', () => {
    const extraction = {
      screenType: 'daily_summary',
      date: '2026-06-05',
      onlineMin: 419,
      activeMin: 367,
      uberTripCount: 9,
      netFareCents: 13061,
      otherEarningsCents: 636,
      tipCents: 1690,
      totalCents: 15388,
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });
});

describe('isoDate real-calendar guard', () => {
  it('rejects impossible calendar dates that JS Date would roll over', () => {
    // Review I4 probe: '2026-02-31' was ACCEPTED; Date rolls it to Mar 3,
    // handing downstream weekday checks a plausible-looking date.
    const impossible = [
      '2026-02-31',
      '2026-06-31',
      '2026-02-29',
      '2026-13-05',
      '2026-00-15',
      '2026-01-00',
    ];
    for (const date of impossible) {
      expect(DaySummarySchema.safeParse({ ...goldenDay, date }).success).toBe(false);
    }
  });

  it('guards every date field built on the shared primitive, not just day summaries', () => {
    expect(RunSchema.safeParse({ ...goldenRun, earningsDate: '2026-02-31' }).success).toBe(false);
    expect(WeekSummarySchema.safeParse({ ...goldenWeek, weekEnd: '2026-06-31' }).success).toBe(
      false,
    );
    expect(
      ScreenshotExtractionSchema.safeParse({
        ...goldenDay,
        screenType: 'daily_summary',
        date: '2026-02-30',
      }).success,
    ).toBe(false);
    expect(
      ScreenshotExtractionSchema.safeParse({
        ...goldenWeek,
        screenType: 'weekly_summary',
        weekStart: '2026-02-30',
      }).success,
    ).toBe(false);
  });

  it('still accepts the real leap day', () => {
    const leapDay = { ...goldenDay, date: '2024-02-29', dayOfWeek: 'Thu' };
    expect(DaySummarySchema.safeParse(leapDay).success).toBe(true);
  });
});

describe('NOT_IN_FRAME sentinel guard', () => {
  // Belt to the extraction filter's suspenders: rows carrying the sentinel are
  // dropped before validation ever runs, so a sentinel REACHING validation
  // means the filter regressed - the schema must fail loudly rather than let
  // it leak into golden data. "Unknown" is not the sentinel and stays legal.
  const sentinelRow = {
    rowKind: 'run',
    timeLabel: '8:16 PM',
    merchant: 'AutoZone Store',
    type: 'EATS',
    durationSec: 0,
    miles: 0,
    totalCents: 0,
    tipCents: 0,
    tollCents: 0,
    status: 'driver_canceled',
    dropoffArea: 'NOT_IN_FRAME',
  };

  it('rejects a validated row whose text field is the bare sentinel', () => {
    const extraction = { screenType: 'trip_list', rows: [sentinelRow] };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });

  it('rejects a text field that merely contains the sentinel', () => {
    const extraction = {
      screenType: 'trip_list',
      rows: [{ ...sentinelRow, dropoffArea: 'Atlantic NOT_IN_FRAME Ave' }],
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });

  it('still accepts "Unknown" - the app\'s own cancel-dropoff rendering', () => {
    const extraction = {
      screenType: 'trip_list',
      rows: [{ ...sentinelRow, dropoffArea: 'Unknown' }],
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(true);
  });

  it('rejects the sentinel leaking into tollCents - the guard covers the toll field', () => {
    const extraction = {
      screenType: 'trip_list',
      rows: [{ ...sentinelRow, dropoffArea: 'Unknown', tollCents: 'NOT_IN_FRAME' }],
    };
    expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
  });

  it('rejects sentinel case/format variants the model might write', () => {
    // A mangled sentinel (any casing/spacing) must refuse loudly, never
    // read as a real street or merchant.
    for (const variant of ['not in frame', 'Not_In_Frame', 'NOT-IN-FRAME', 'NotInFrame']) {
      const extraction = {
        screenType: 'trip_list',
        rows: [{ ...sentinelRow, dropoffArea: variant }],
      };
      expect(ScreenshotExtractionSchema.safeParse(extraction).success).toBe(false);
    }
  });
});
