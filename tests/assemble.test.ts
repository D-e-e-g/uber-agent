import { describe, expect, it } from 'vitest';
import { parseDollarsToCents } from '../src/money.js';
import {
  ScreenshotExtractionSchema,
  type RunStatus,
  type ScreenshotExtraction,
  type TripListRow,
} from '../src/schemas.js';
import {
  assemble,
  AssemblyError,
  sourceExtractions,
  type SourcedExtraction,
} from '../src/pipeline/assemble.js';

// Builders mirror the per-image extraction shapes (schemas.ts). Parsing through
// ScreenshotExtractionSchema catches fixture transcription mistakes at Arrange
// time, the same way the reconcile suite parses its CSV-shaped builders.

/** Pair fixtures with synthetic capture files, index-aligned like the CLI. */
function sourced(extractions: readonly ScreenshotExtraction[]): SourcedExtraction[] {
  return extractions.map((extraction, index) => ({
    file: `IMG_${String(9001 + index)}.PNG`,
    extraction,
  }));
}

function runRow(
  dayLabel: string,
  timeLabel: string,
  durationSec: number,
  merchant: string,
  type: string,
  miles: number,
  total: string,
  tip: string,
  status: RunStatus,
  dropoffArea: string,
  toll = '0.00',
): TripListRow {
  return {
    rowKind: 'run',
    dayLabel,
    timeLabel,
    durationSec,
    merchant,
    type,
    miles,
    totalCents: parseDollarsToCents(total),
    tipCents: parseDollarsToCents(tip),
    tollCents: parseDollarsToCents(toll),
    status,
    dropoffArea,
  };
}

function otherRow(dayLabel: string, timeLabel: string, label: string, amount: string): TripListRow {
  return {
    rowKind: 'other_earnings',
    dayLabel,
    timeLabel,
    label,
    amountCents: parseDollarsToCents(amount),
  };
}

function tripList(
  rows: readonly TripListRow[],
  rangeLabel?: string,
  clippedRowCount?: number,
): ScreenshotExtraction {
  return ScreenshotExtractionSchema.parse({
    screenType: 'trip_list',
    rangeLabel,
    rows,
    clippedRowCount,
  });
}

function dailyShot(
  date: string,
  onlineMin: number,
  activeMin: number,
  uberTripCount: number,
  netFare: string,
  otherEarnings: string,
  tip: string,
  total: string,
  points?: number,
): ScreenshotExtraction {
  return ScreenshotExtractionSchema.parse({
    screenType: 'daily_summary',
    date,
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

function weeklyShot(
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
): ScreenshotExtraction {
  return ScreenshotExtractionSchema.parse({
    screenType: 'weekly_summary',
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

// Golden-week anchors (golden/*.csv, week 2026-06-01 → 2026-06-08).
const goldenWeekly = weeklyShot(
  '2026-06-01',
  '2026-06-08',
  2419,
  2234,
  69,
  214,
  '946.60',
  '35.23',
  '169.05',
  '1150.88',
);
const wedDaily = dailyShot('2026-06-03', 295, 273, 9, '99.67', '28.87', '37.56', '166.10', 43);

// Real golden Wednesday rows; 3450 sec = 57:30 on screen (rounds up to 58).
const wedIdealFoodBasket = runRow(
  'Wed, Jun 3',
  '8:22 PM',
  3450,
  'Ideal Food Basket',
  'Shop&pay',
  9.54,
  '23.29',
  '7.54',
  'completed',
  'Glendale',
);
const wedChickFilA = runRow(
  'Wed, Jun 3',
  '4:56 PM',
  1104,
  'Chick-fil-A',
  'EATS',
  3.2,
  '12.50',
  '2.00',
  'completed',
  'Ridgewood',
);
const wedDriverCancel = runRow(
  'Wed, Jun 3',
  '6:10 PM',
  312,
  'CVS',
  'Shop&pay',
  1.1,
  '0.00',
  '0.00',
  'driver_canceled',
  'Unknown',
);

describe('assemble - toll pass-through', () => {
  // The trip list renders a toll as the row's own "$X.XX Toll" line
  // (pixel-proven: IMG_4292); the reimbursement is already inside the row
  // total. Assembly must carry the extracted value, never re-zero it.
  it('carries a run row toll into the assembled run instead of zeroing it', () => {
    const tollRun = runRow(
      'Wed, Jun 3',
      '9:15 PM',
      2570,
      'Astoria Blvd, New York, NY, US',
      'Courier',
      4.78,
      '11.93',
      '0.00',
      'completed',
      'Lexington Ave, New York, NY, US',
      '7.46',
    );

    const result = assemble(sourced([goldenWeekly, wedDaily, tripList([tollRun])]));

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]?.tollCents).toBe(746);
  });
});

describe('assemble - day-binning and dating', () => {
  it('bins rows by earnings-day label and takes the year from the weekly summary', () => {
    const result = assemble(
      sourced([goldenWeekly, wedDaily, tripList([wedIdealFoodBasket, wedChickFilA])]),
    );

    expect(result.runs.map((run) => run.earningsDate)).toEqual(['2026-06-03', '2026-06-03']);
    expect(result.week).toEqual({
      weekStart: '2026-06-01',
      weekEnd: '2026-06-08',
      onlineMin: 2419,
      activeMin: 2234,
      uberTripCount: 69,
      points: 214,
      netFareCents: 94660,
      otherEarningsCents: 3523,
      tipCents: 16905,
      totalCents: 115088,
    });
  });

  it('dates a New Year week on both sides of the year boundary', () => {
    const newYearWeekly = weeklyShot(
      '2026-12-28',
      '2027-01-04',
      100,
      90,
      5,
      10,
      '100.00',
      '0.00',
      '20.00',
      '120.00',
    );
    const decRow = runRow(
      'Thu, Dec 31',
      '8:00 PM',
      1200,
      'Gopuff',
      'EATS',
      2.0,
      '15.00',
      '3.00',
      'completed',
      'Maspeth',
    );
    const janRow = runRow(
      'Fri, Jan 1',
      '7:15 PM',
      900,
      'Target',
      'Shop&pay',
      4.1,
      '22.00',
      '5.00',
      'completed',
      'Astoria',
    );

    const result = assemble(sourced([newYearWeekly, tripList([decRow, janRow])]));

    expect(result.runs.map((run) => run.earningsDate)).toEqual(['2026-12-31', '2027-01-01']);
  });
});

describe('assemble - ordering', () => {
  it('sorts a day chronologically and rounds duration seconds to the nearest minute', () => {
    const result = assemble(sourced([goldenWeekly, tripList([wedIdealFoodBasket, wedChickFilA])]));

    expect(result.runs.map((run) => run.startTime)).toEqual(['4:56 PM', '8:22 PM']);
    expect(result.runs.map((run) => run.durationMin)).toEqual([18, 58]);
    // The trip list carries no toll figure; toll stays informational-only.
    expect(result.runs.map((run) => run.tollCents)).toEqual([0, 0]);
  });

  it('sorts post-midnight spillover after the evening rows of the same earnings day', () => {
    const thuEvening = runRow(
      'Thu, Jun 4',
      '7:38 PM',
      1800,
      'Petco',
      'Shop&pay',
      5.0,
      '18.00',
      '4.00',
      'completed',
      'Forest Hills',
    );
    const thuSpillover = runRow(
      'Thu, Jun 4',
      '1:16 AM',
      1500,
      'Gopuff',
      'EATS',
      2.4,
      '11.00',
      '2.50',
      'completed',
      'Rego Park',
    );

    const result = assemble(sourced([goldenWeekly, tripList([thuSpillover, thuEvening])]));

    expect(result.runs.map((run) => run.startTime)).toEqual(['7:38 PM', '1:16 AM']);
    expect(result.runs.map((run) => run.earningsDate)).toEqual(['2026-06-04', '2026-06-04']);
  });
});

describe('assemble - dedupe across capture windows', () => {
  it('merges an identical row captured in two overlapping windows', () => {
    const windowA = tripList([wedIdealFoodBasket, wedChickFilA]);
    const windowB = tripList([wedChickFilA, wedDriverCancel]);

    const result = assemble(sourced([goldenWeekly, windowA, windowB]));

    expect(result.runs).toHaveLength(3);
    expect(result.runs.filter((run) => run.merchant === 'Chick-fil-A')).toHaveLength(1);
    expect(result.warnings).toEqual([]);
  });

  it('fails loudly when two captures disagree about one row, never guessing', () => {
    const conflicting = { ...wedIdealFoodBasket, tipCents: parseDollarsToCents('8.54') };

    expect(() =>
      assemble(sourced([goldenWeekly, tripList([wedIdealFoodBasket]), tripList([conflicting])])),
    ).toThrow(AssemblyError);
    expect(() =>
      assemble(sourced([goldenWeekly, tripList([wedIdealFoodBasket]), tripList([conflicting])])),
    ).toThrow(
      'two captures disagree about the row "8:22 PM Ideal Food Basket" (day: "Wed, Jun 3"): ' +
        'tip: $7.54 vs $8.54 - re-shoot that stretch',
    );
  });

  it('names every differing field and omits the day hint when no header was witnessed', () => {
    const { dayLabel: _seenDay, ...headless } = wedIdealFoodBasket;
    const conflicting = {
      ...headless,
      dropoffArea: 'Ridgewood',
      tipCents: parseDollarsToCents('8.54'),
    };

    expect(() =>
      assemble(sourced([goldenWeekly, tripList([headless]), tripList([conflicting])])),
    ).toThrow(
      'two captures disagree about the row "8:22 PM Ideal Food Basket": ' +
        'tip: $7.54 vs $8.54; dropoffArea: "Glendale" vs "Ridgewood" - re-shoot that stretch',
    );
  });

  it('dedupes other-earnings line items and dates them like runs', () => {
    const guarantee = otherRow('Wed, Jun 3', '5:20 PM', 'Earnings Guarantee', '28.87');
    const windowA = tripList([wedChickFilA, guarantee]);
    const windowB = tripList([guarantee, wedIdealFoodBasket]);

    const result = assemble(sourced([goldenWeekly, windowA, windowB]));

    expect(result.otherEarnings).toEqual([
      { date: '2026-06-03', timeLabel: '5:20 PM', label: 'Earnings Guarantee', amountCents: 2887 },
    ]);
    // The shared line item is overlap evidence: the two windows chain together.
    expect(result.warnings).toEqual([]);
  });
});

describe('assemble - within-frame identical rows refuse', () => {
  // A frame can never render one physical row twice, so two identical rows in
  // ONE capture are two real trips (the same-minute, same-merchant $0
  // double-cancel). Twins are deliberately unsupported (driver decision
  // 2026-08-18): refuse by name instead of silently collapsing them into one
  // run, and show the witnessed day header(s) so a cross-day pair is
  // recognizable from the message alone.

  it('refuses by name when one frame shows two pixel-identical rows', () => {
    const frame = tripList([wedIdealFoodBasket, wedDriverCancel, wedDriverCancel]);

    expect(() => assemble(sourced([goldenWeekly, frame]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, frame]))).toThrow(
      'one capture shows two identical rows "6:10 PM CVS" (day: "Wed, Jun 3") - ' +
        'twin same-minute rows are unsupported; verify the capture (IMG_9002.PNG)',
    );
  });

  it('shows both day headers when the twin pair spans a day boundary', () => {
    const thuTwin = runRow(
      'Thu, Jun 4',
      '6:10 PM',
      312,
      'CVS',
      'Shop&pay',
      1.1,
      '0.00',
      '0.00',
      'driver_canceled',
      'Unknown',
    );
    const frame = tripList([thuTwin, wedDriverCancel]);

    expect(() => assemble(sourced([goldenWeekly, frame]))).toThrow(
      'one capture shows two identical rows "6:10 PM CVS" (day: "Thu, Jun 4" vs "Wed, Jun 3") - ' +
        'twin same-minute rows are unsupported; verify the capture (IMG_9002.PNG)',
    );
  });

  it('names the differing fields when the same-identity pair is not pixel-identical', () => {
    const nearTwin = { ...wedDriverCancel, durationSec: 350 };
    const frame = tripList([wedDriverCancel, nearTwin]);

    expect(() => assemble(sourced([goldenWeekly, frame]))).toThrow(
      'one capture shows two rows with the same identity "6:10 PM CVS" (day: "Wed, Jun 3"): ' +
        'durationSec: 312 vs 350 - twin same-minute rows are unsupported; ' +
        'verify the capture (IMG_9002.PNG)',
    );
  });
});

describe('assemble - clipped rows', () => {
  it('warns per image with clipped rows, naming the file and count', () => {
    // Window two (IMG_9002.PNG) had 2 rows dropped as NOT_IN_FRAME at
    // extraction time; window three is clean and must raise nothing.
    const result = assemble(
      sourced([
        goldenWeekly,
        tripList([wedChickFilA, wedIdealFoodBasket], undefined, 2),
        tripList([wedChickFilA, wedIdealFoodBasket]),
      ]),
    );

    const clipWarnings = result.warnings.filter((w) => w.kind === 'clipped_rows_dropped');
    expect(clipWarnings).toHaveLength(1);
    expect(clipWarnings[0]?.message).toContain('IMG_9002.PNG');
    expect(clipWarnings[0]?.message).toContain('2 clipped row(s)');
  });

  it('raises no clipped-rows warning when every frame was fully visible', () => {
    const result = assemble(
      sourced([goldenWeekly, tripList([wedChickFilA, wedIdealFoodBasket])]),
    );

    expect(result.warnings.filter((w) => w.kind === 'clipped_rows_dropped')).toHaveLength(0);
  });
});

describe('assemble - scroll gaps', () => {
  it('raises a suspected scroll gap when two windows of one day share no row', () => {
    const result = assemble(
      sourced([goldenWeekly, tripList([wedChickFilA]), tripList([wedIdealFoodBasket])]),
    );

    expect(result.runs).toHaveLength(2);
    expect(result.warnings).toEqual([
      {
        kind: 'suspected_scroll_gap',
        date: '2026-06-03',
        message: expect.stringContaining('2026-06-03') as string,
      },
    ]);
  });

  it('names the gap boundary rows so the driver knows where to re-shoot', () => {
    const result = assemble(
      sourced([goldenWeekly, tripList([wedChickFilA]), tripList([wedIdealFoodBasket])]),
    );

    expect(result.warnings).toEqual([
      {
        kind: 'suspected_scroll_gap',
        date: '2026-06-03',
        message:
          '2026-06-03: 2 groups of capture windows cover this day without overlapping rows - ' +
          'no coverage between 4:56 PM (Chick-fil-A) and 8:22 PM (Ideal Food Basket); ' +
          're-shoot a bridging window',
      },
    ]);
  });

  it('names every boundary when three islands leave two gaps, using labels for other earnings', () => {
    const guarantee = otherRow('Wed, Jun 3', '5:20 PM', 'Earnings Guarantee', '28.87');

    const result = assemble(
      sourced([
        goldenWeekly,
        tripList([wedChickFilA]),
        tripList([guarantee]),
        tripList([wedIdealFoodBasket]),
      ]),
    );

    expect(result.warnings).toHaveLength(1);
    const message = result.warnings[0]?.message ?? '';
    expect(message).toContain('3 groups of capture windows');
    expect(message).toContain(
      'no coverage between 4:56 PM (Chick-fil-A) and 5:20 PM (Earnings Guarantee), ' +
        'or between 5:20 PM (Earnings Guarantee) and 8:22 PM (Ideal Food Basket); ' +
        're-shoot a bridging window',
    );
  });

  it('uses the last row of a multi-row island as the gap boundary, not its first', () => {
    const result = assemble(
      sourced([
        goldenWeekly,
        tripList([wedChickFilA, wedDriverCancel]),
        tripList([wedIdealFoodBasket]),
      ]),
    );

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.message).toContain(
      'between 6:10 PM (CVS) and 8:22 PM (Ideal Food Basket)',
    );
  });

  it('orders gap boundaries spillover-aware: the evening row precedes the post-midnight row', () => {
    const thuEvening = runRow(
      'Thu, Jun 4',
      '7:38 PM',
      1800,
      'Petco',
      'Shop&pay',
      5.0,
      '18.00',
      '4.00',
      'completed',
      'Forest Hills',
    );
    const thuSpillover = runRow(
      'Thu, Jun 4',
      '1:16 AM',
      900,
      'Taco Bell',
      'EATS',
      2.4,
      '9.75',
      '1.50',
      'completed',
      'Ridgewood',
    );

    const result = assemble(
      sourced([goldenWeekly, tripList([thuEvening]), tripList([thuSpillover])]),
    );

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.message).toContain(
      'between 7:38 PM (Petco) and 1:16 AM (Taco Bell)',
    );
  });

  it('raises no gap warning when windows chain through shared rows', () => {
    const windowA = tripList([wedChickFilA, wedDriverCancel]);
    const windowB = tripList([wedDriverCancel, wedIdealFoodBasket]);
    const thuEvening = runRow(
      'Thu, Jun 4',
      '7:38 PM',
      1800,
      'Petco',
      'Shop&pay',
      5.0,
      '18.00',
      '4.00',
      'completed',
      'Forest Hills',
    );
    const windowC = tripList([wedIdealFoodBasket, thuEvening]);

    const result = assemble(sourced([goldenWeekly, windowA, windowB, windowC]));

    expect(result.warnings).toEqual([]);
  });
});

describe('assemble - day summaries', () => {
  it('builds each day with its weekday derived and completed runs counted from rows', () => {
    const result = assemble(
      sourced([
        goldenWeekly,
        wedDaily,
        tripList([wedIdealFoodBasket, wedChickFilA, wedDriverCancel]),
      ]),
    );

    expect(result.days).toEqual([
      {
        date: '2026-06-03',
        dayOfWeek: 'Wed',
        onlineMin: 295,
        activeMin: 273,
        uberTripCount: 9,
        completedRuns: 2,
        netFareCents: 9967,
        otherEarningsCents: 2887,
        tipCents: 3756,
        totalCents: 16610,
      },
    ]);
  });

  it('merges duplicate identical daily summaries', () => {
    const result = assemble(sourced([goldenWeekly, wedDaily, wedDaily]));

    expect(result.days).toHaveLength(1);
  });

  it('fails loudly on conflicting daily summaries for the same date', () => {
    const conflicting = dailyShot('2026-06-03', 296, 273, 9, '99.67', '28.87', '37.56', '166.10');

    expect(() => assemble(sourced([goldenWeekly, wedDaily, conflicting]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, wedDaily, conflicting]))).toThrow(/2026-06-03/);
  });

  it('refuses a daily summary dated outside the week, naming the capture file', () => {
    // Review I2: a stray daily from another week (all-zero, so no checksum
    // moves) must refuse at assembly instead of flowing on toward the store.
    const strayDaily = dailyShot('2026-07-30', 0, 0, 0, '0.00', '0.00', '0.00', '0.00');

    const call = () => assemble(sourced([goldenWeekly, wedDaily, strayDaily]));

    expect(call).toThrow(AssemblyError);
    expect(call).toThrow(/IMG_9003\.PNG/);
    expect(call).toThrow(/2026-07-30/);
    expect(call).toThrow(/outside the week 2026-06-01 to 2026-06-08/);
  });

  it('accepts daily summaries dated exactly on weekStart and weekEnd (inclusive bounds)', () => {
    const startDaily = dailyShot('2026-06-01', 0, 0, 0, '0.00', '0.00', '0.00', '0.00');
    const endDaily = dailyShot('2026-06-08', 0, 0, 0, '0.00', '0.00', '0.00', '0.00');

    const result = assemble(sourced([goldenWeekly, startDaily, endDaily]));

    expect(result.days.map((day) => day.date)).toEqual(['2026-06-01', '2026-06-08']);
  });

  it('keeps a paid customer cancel in the runs but out of the completed count', () => {
    // Golden Friday's real case: "Customer canceled" pays a fee - money that
    // must reach the day's run totals without counting as a delivery.
    const paidCancel = runRow(
      'Wed, Jun 3',
      '7:05 PM',
      240,
      'Chipotle',
      'EATS',
      0.8,
      '5.00',
      '0.00',
      'customer_canceled_paid',
      'Middle Village',
    );

    const result = assemble(
      sourced([goldenWeekly, wedDaily, tripList([wedChickFilA, paidCancel])]),
    );

    expect(result.runs.find((run) => run.merchant === 'Chipotle')).toMatchObject({
      status: 'customer_canceled_paid',
      totalCents: 500,
    });
    expect(result.days[0]?.completedRuns).toBe(1);
  });

  it('merges duplicate identical weekly summaries', () => {
    const result = assemble(sourced([goldenWeekly, goldenWeekly, wedDaily]));

    expect(result.week.weekStart).toBe('2026-06-01');
  });

  it('fails loudly on conflicting weekly summaries', () => {
    const conflicting = weeklyShot(
      '2026-06-01',
      '2026-06-08',
      2420,
      2234,
      69,
      214,
      '946.60',
      '35.23',
      '169.05',
      '1150.88',
    );

    expect(() => assemble(sourced([goldenWeekly, conflicting]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, conflicting]))).toThrow(/weekly/i);
  });
});

describe('assemble - hard errors on undatable batches', () => {
  it('rejects a batch with no weekly summary - rows cannot be dated', () => {
    expect(() => assemble(sourced([wedDaily, tripList([wedIdealFoodBasket])]))).toThrow(
      AssemblyError,
    );
    expect(() => assemble(sourced([wedDaily, tripList([wedIdealFoodBasket])]))).toThrow(
      /weekly summary/i,
    );
  });

  it('rejects a day label whose weekday contradicts the resolved date', () => {
    // 2026-06-03 is a Wednesday; a "Fri" label on Jun 3 is a misread.
    const misread = runRow(
      'Fri, Jun 3',
      '4:56 PM',
      1104,
      'Chick-fil-A',
      'EATS',
      3.2,
      '12.50',
      '2.00',
      'completed',
      'Ridgewood',
    );

    expect(() => assemble(sourced([goldenWeekly, tripList([misread])]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, tripList([misread])]))).toThrow(/Fri, Jun 3/);
  });

  it('rejects a day label naming a month outside the week window', () => {
    const stray = runRow(
      'Sat, May 30',
      '4:56 PM',
      1104,
      'Chick-fil-A',
      'EATS',
      3.2,
      '12.50',
      '2.00',
      'completed',
      'Ridgewood',
    );

    expect(() => assemble(sourced([goldenWeekly, tripList([stray])]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, tripList([stray])]))).toThrow(/May 30/);
  });

  it('rejects a malformed day label', () => {
    const malformed = { ...wedChickFilA, dayLabel: 'June 3' };

    expect(() => assemble(sourced([goldenWeekly, tripList([malformed])]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, tripList([malformed])]))).toThrow(/day label/i);
  });

  it('rejects a day label naming an impossible calendar date', () => {
    // Jun 31 does not exist. JS Date would roll it over to Jul 1 - a Wednesday,
    // so the label's weekday "matches" and must not slip past the guard.
    const impossible = runRow(
      'Wed, Jun 31',
      '4:56 PM',
      1104,
      'Chick-fil-A',
      'EATS',
      3.2,
      '12.50',
      '2.00',
      'completed',
      'Ridgewood',
    );

    expect(() => assemble(sourced([goldenWeekly, tripList([impossible])]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, tripList([impossible])]))).toThrow(/Jun 31/);
  });

  it('rejects a day label resolving outside the week window', () => {
    // 2026-06-10 IS a Wednesday, but the batch's week only covers Jun 1-8.
    const outOfWeek = runRow(
      'Wed, Jun 10',
      '4:56 PM',
      1104,
      'Chick-fil-A',
      'EATS',
      3.2,
      '12.50',
      '2.00',
      'completed',
      'Ridgewood',
    );

    expect(() => assemble(sourced([goldenWeekly, tripList([outOfWeek])]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, tripList([outOfWeek])]))).toThrow(/Jun 10/);
  });
});

// Headerless-frame builder: the model saw no day header above this row, so the
// row carries NO dayLabel at all (the fix legalizes the model's honest reply).
// Pixel fields must exactly match the labeled twin for union-merge to apply.
function unlabeledRun(
  timeLabel: string,
  durationSec: number,
  merchant: string,
  type: string,
  miles: number,
  total: string,
  tip: string,
  status: RunStatus,
  dropoffArea: string,
  toll = '0.00',
): TripListRow {
  return {
    rowKind: 'run',
    timeLabel,
    durationSec,
    merchant,
    type,
    miles,
    totalCents: parseDollarsToCents(total),
    tipCents: parseDollarsToCents(tip),
    tollCents: parseDollarsToCents(toll),
    status,
    dropoffArea,
  };
}

// The real golden Saturday chain (screenshot sweep 2026-07-17): the header
// "Sat, Jun 6" is in-frame only in Image (6); Images (2) and (14) are
// headerless and resolve purely through shared-row stitching.
const satMikado = runRow(
  'Sat, Jun 6',
  '8:54 PM',
  2100,
  'Mikado',
  'EATS',
  4.2,
  '70.00',
  '15.00',
  'completed',
  'Forest Hills',
);
const satDannys = runRow(
  'Sat, Jun 6',
  '8:00 PM',
  1695,
  "Danny's",
  'EATS',
  3.1,
  '30.02',
  '8.00',
  'completed',
  'Glendale',
);
const dannysUnlabeled = unlabeledRun(
  '8:00 PM',
  1695,
  "Danny's",
  'EATS',
  3.1,
  '30.02',
  '8.00',
  'completed',
  'Glendale',
);
const supThaiUnlabeled = unlabeledRun(
  '6:43 PM',
  1500,
  'Sup Thai',
  'EATS',
  2.7,
  '59.07',
  '20.00',
  'completed',
  'Ridgewood',
);
const wingstopUnlabeled = unlabeledRun(
  '5:52 PM',
  1200,
  'Wingstop',
  'EATS',
  2.0,
  '17.35',
  '4.00',
  'completed',
  'Maspeth',
);
const sunHomeFrite = runRow(
  'Sun, Jun 7',
  '8:29 PM',
  1800,
  'Home Frite',
  'EATS',
  3.5,
  '39.07',
  '10.00',
  'completed',
  'Astoria',
);
const sunNaruto = runRow(
  'Sun, Jun 7',
  '7:02 PM',
  1400,
  'Naruto Ramen',
  'EATS',
  2.9,
  '25.06',
  '6.00',
  'completed',
  'Rego Park',
);
const narutoUnlabeled = unlabeledRun(
  '7:02 PM',
  1400,
  'Naruto Ramen',
  'EATS',
  2.9,
  '25.06',
  '6.00',
  'completed',
  'Rego Park',
);

describe('assemble - headerless windows: stitching + propagation', () => {
  it('dates a headerless window through the witnessed Saturday chain (Image 6→2→14 shape)', () => {
    const window6 = tripList([satMikado, satDannys]);
    const window2 = tripList([dannysUnlabeled, supThaiUnlabeled]);
    const window14 = tripList([supThaiUnlabeled, wingstopUnlabeled]);

    const result = assemble(sourced([goldenWeekly, window6, window2, window14]));

    expect(result.runs).toHaveLength(4);
    expect(result.runs.map((run) => run.earningsDate)).toEqual([
      '2026-06-06',
      '2026-06-06',
      '2026-06-06',
      '2026-06-06',
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('merges a labeled and an unlabeled capture of the same row, keeping the witnessed day', () => {
    const result = assemble(
      sourced([goldenWeekly, tripList([satDannys]), tripList([dannysUnlabeled])]),
    );

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]?.earningsDate).toBe('2026-06-06');
  });

  it('refuses two windows whose witnessed labels disagree about one row', () => {
    // The pinned-header trap shape: same pixel row, two different witnessed days.
    const sunDannys = runRow(
      'Sun, Jun 7',
      '8:00 PM',
      1695,
      "Danny's",
      'EATS',
      3.1,
      '30.02',
      '8.00',
      'completed',
      'Glendale',
    );

    expect(() =>
      assemble(sourced([goldenWeekly, tripList([satDannys]), tripList([sunDannys])])),
    ).toThrow(AssemblyError);
    expect(() =>
      assemble(sourced([goldenWeekly, tripList([satDannys]), tripList([sunDannys])])),
    ).toThrow(/disagree/);
  });

  it('refuses an unwitnessed stretch, naming its bounding rows', () => {
    // Both windows are headerless and no witnessed header reaches them.
    const window2 = tripList([dannysUnlabeled, supThaiUnlabeled]);
    const window14 = tripList([supThaiUnlabeled, wingstopUnlabeled]);

    expect(() => assemble(sourced([goldenWeekly, window2, window14]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, window2, window14]))).toThrow(/unwitnessed/);
    expect(() => assemble(sourced([goldenWeekly, window2, window14]))).toThrow(
      /5:52 PM \(Wingstop\)/,
    );
  });

  it('dates rows above an in-frame header to their own day, never inheriting the header below', () => {
    // Boundary-in-frame shape: Naruto (Sunday's section tail) sits ABOVE the
    // "Sat, Jun 6" header; its own day is witnessed only in the Sunday window.
    const windowSun = tripList([sunHomeFrite, sunNaruto]);
    const windowBoundary = tripList([narutoUnlabeled, satMikado, satDannys]);

    const result = assemble(sourced([goldenWeekly, windowSun, windowBoundary]));

    expect(result.runs.map((run) => run.earningsDate)).toEqual([
      '2026-06-06',
      '2026-06-06',
      '2026-06-07',
      '2026-06-07',
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('refuses a row above an in-frame header when no window witnesses its day', () => {
    const windowBoundary = tripList([narutoUnlabeled, satMikado, satDannys]);

    expect(() => assemble(sourced([goldenWeekly, windowBoundary]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, windowBoundary]))).toThrow(/unwitnessed/);
    expect(() => assemble(sourced([goldenWeekly, windowBoundary]))).toThrow(/7:02 PM/);
  });

  it('refuses two different witnessed days joined into one continuous stretch', () => {
    // Defensive path: a headerless row bridged to a Sat witness in one window
    // and a Sun witness in another. One of the captures must be a misread
    // (a header between them would have labeled the lower row) - refuse.
    const bridgeUnlabeled = unlabeledRun(
      '7:30 PM',
      1300,
      'Shake Shack',
      'EATS',
      2.2,
      '21.40',
      '5.00',
      'completed',
      'Middle Village',
    );
    const sunRaisingCanes = runRow(
      'Sun, Jun 7',
      '6:19 PM',
      1100,
      "Raising Cane's",
      'EATS',
      1.8,
      '9.52',
      '2.00',
      'completed',
      'Glendale',
    );
    const windowSat = tripList([satDannys, bridgeUnlabeled]);
    const windowSun = tripList([sunRaisingCanes, bridgeUnlabeled]);

    expect(() => assemble(sourced([goldenWeekly, windowSat, windowSun]))).toThrow(AssemblyError);
    expect(() => assemble(sourced([goldenWeekly, windowSat, windowSun]))).toThrow(/disagree/);
    expect(() => assemble(sourced([goldenWeekly, windowSat, windowSun]))).toThrow(
      /2026-06-06 and 2026-06-07/,
    );
  });
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

describe('assemble - immutability', () => {
  it('reads deeply frozen inputs without mutating them', () => {
    // Freeze every object down to the row level: any in-place mutation inside
    // assemble would throw a TypeError in strict mode.
    const batch = deepFreeze(
      sourced([goldenWeekly, wedDaily, tripList([wedIdealFoodBasket, wedChickFilA])]),
    );

    expect(() => assemble(batch)).not.toThrow();
  });
});

// Explicit file names (not the sourced() counter) so each assertion reads
// which capture is which.
function src(file: string, extraction: ScreenshotExtraction): SourcedExtraction {
  return { file, extraction };
}

describe('assemble - errors name the offending capture files', () => {
  it('names both capture files when weekly summaries conflict', () => {
    const conflicting = weeklyShot(
      '2026-06-01',
      '2026-06-08',
      2420,
      2234,
      69,
      214,
      '946.60',
      '35.23',
      '169.05',
      '1150.88',
    );
    const call = () =>
      assemble([src('IMG_4001.PNG', goldenWeekly), src('IMG_4002.PNG', conflicting)]);

    expect(call).toThrow(AssemblyError);
    expect(call).toThrow(/IMG_4001\.PNG vs IMG_4002\.PNG/);
  });

  it('wraps an invalid weekly extraction in AssemblyError naming the capture file, not a bare ZodError', () => {
    // Review I3: a poisoned cache entry written before the extraction schema
    // gained the week-order refinement bypasses weeklyShot's parse. Assembly
    // must refuse with capture context, not leak a raw ZodError.
    const reversedWeekly: ScreenshotExtraction = {
      screenType: 'weekly_summary',
      weekStart: '2026-06-08',
      weekEnd: '2026-06-01',
      onlineMin: 2419,
      activeMin: 2234,
      uberTripCount: 69,
      points: 214,
      netFareCents: 94660,
      otherEarningsCents: 3523,
      tipCents: 16905,
      totalCents: 115088,
    };

    const call = () => assemble([src('IMG_4001.PNG', reversedWeekly)]);

    expect(call).toThrow(AssemblyError);
    expect(call).toThrow(/IMG_4001\.PNG/);
  });

  it('names the offending field in the wrapped validation reason', () => {
    // Two fields can fail with identically-worded issues; the reason must say
    // WHICH field (review LOW: path-prefixed issue messages).
    const impossibleWeekly: ScreenshotExtraction = {
      screenType: 'weekly_summary',
      weekStart: '2026-02-31',
      weekEnd: '2026-06-08',
      onlineMin: 2419,
      activeMin: 2234,
      uberTripCount: 69,
      points: 214,
      netFareCents: 94660,
      otherEarningsCents: 3523,
      tipCents: 16905,
      totalCents: 115088,
    };

    const call = () => assemble([src('IMG_4001.PNG', impossibleWeekly)]);

    expect(call).toThrow(AssemblyError);
    expect(call).toThrow(/weekStart: not a real calendar date/);
  });

  it('names both capture files when daily summaries conflict', () => {
    const conflicting = dailyShot('2026-06-03', 296, 273, 9, '99.67', '28.87', '37.56', '166.10');
    const call = () =>
      assemble([
        src('IMG_4001.PNG', goldenWeekly),
        src('IMG_4002.PNG', wedDaily),
        src('IMG_4003.PNG', conflicting),
      ]);

    expect(call).toThrow(/IMG_4002\.PNG vs IMG_4003\.PNG/);
  });

  it('names both capture files when two captures disagree about a row', () => {
    const conflicting = { ...wedIdealFoodBasket, tipCents: parseDollarsToCents('8.54') };
    const call = () =>
      assemble([
        src('IMG_4001.PNG', goldenWeekly),
        src('IMG_4002.PNG', tripList([wedIdealFoodBasket])),
        src('IMG_4003.PNG', tripList([conflicting])),
      ]);

    expect(call).toThrow(/IMG_4002\.PNG vs IMG_4003\.PNG/);
  });

  it('names the witnessing files when two windows disagree about a row day', () => {
    // The pinned-header trap shape: same pixel row, two witnessed days.
    const sunDannys = runRow(
      'Sun, Jun 7',
      '8:00 PM',
      1695,
      "Danny's",
      'EATS',
      3.1,
      '30.02',
      '8.00',
      'completed',
      'Glendale',
    );
    const call = () =>
      assemble([
        src('IMG_4001.PNG', goldenWeekly),
        src('IMG_4002.PNG', tripList([satDannys])),
        src('IMG_4003.PNG', tripList([sunDannys])),
      ]);

    expect(call).toThrow(/IMG_4002\.PNG vs IMG_4003\.PNG/);
  });

  it('names the covering capture files for an unwitnessed stretch', () => {
    const call = () =>
      assemble([
        src('IMG_4001.PNG', goldenWeekly),
        src('IMG_4002.PNG', tripList([dannysUnlabeled, supThaiUnlabeled])),
        src('IMG_4003.PNG', tripList([supThaiUnlabeled, wingstopUnlabeled])),
      ]);

    expect(call).toThrow(/unwitnessed/);
    expect(call).toThrow(/captured in IMG_4002\.PNG, IMG_4003\.PNG/);
  });

  it('names the witnessing file of each day when witnessed headers disagree in one stretch', () => {
    const bridgeUnlabeled = unlabeledRun(
      '7:30 PM',
      1300,
      'Shake Shack',
      'EATS',
      2.2,
      '21.40',
      '5.00',
      'completed',
      'Middle Village',
    );
    const sunRaisingCanes = runRow(
      'Sun, Jun 7',
      '6:19 PM',
      1100,
      "Raising Cane's",
      'EATS',
      1.8,
      '9.52',
      '2.00',
      'completed',
      'Glendale',
    );
    const call = () =>
      assemble([
        src('IMG_4001.PNG', goldenWeekly),
        src('IMG_4002.PNG', tripList([satDannys, bridgeUnlabeled])),
        src('IMG_4003.PNG', tripList([sunRaisingCanes, bridgeUnlabeled])),
      ]);

    expect(call).toThrow(/2026-06-06 and 2026-06-07/);
    expect(call).toThrow(/IMG_4002\.PNG vs IMG_4003\.PNG/);
  });

  it('names the witnessing file when a day label is a misread', () => {
    // 2026-06-03 is a Wednesday; a "Fri" label on Jun 3 is a misread.
    const misread = runRow(
      'Fri, Jun 3',
      '4:56 PM',
      1104,
      'Chick-fil-A',
      'EATS',
      3.2,
      '12.50',
      '2.00',
      'completed',
      'Ridgewood',
    );
    const call = () =>
      assemble([src('IMG_4001.PNG', goldenWeekly), src('IMG_4002.PNG', tripList([misread]))]);

    expect(call).toThrow(/weekday mismatch/);
    expect(call).toThrow(/witnessed in IMG_4002\.PNG/);
  });

  it('attributes an adopted day label to the adopting window, never the headerless one', () => {
    // Normal capture order: the headerless frame arrives first, the labeled
    // twin later - the label is ADOPTED onto the merged row. A disagreement
    // must blame the two witnessing windows, not the headerless frame.
    const sunDannys = runRow(
      'Sun, Jun 7',
      '8:00 PM',
      1695,
      "Danny's",
      'EATS',
      3.1,
      '30.02',
      '8.00',
      'completed',
      'Glendale',
    );
    const call = () =>
      assemble([
        src('IMG_4001.PNG', goldenWeekly),
        src('IMG_4002.PNG', tripList([dannysUnlabeled])),
        src('IMG_4003.PNG', tripList([satDannys])),
        src('IMG_4004.PNG', tripList([sunDannys])),
      ]);

    expect(call).toThrow(AssemblyError);
    expect(call).toThrow(/IMG_4003\.PNG vs IMG_4004\.PNG/);
    expect(call).not.toThrow(/IMG_4002\.PNG/);
  });

  it('attributes a misread day label to its witnessing window after adoption', () => {
    const misread = runRow(
      'Fri, Jun 3',
      '4:56 PM',
      1104,
      'Chick-fil-A',
      'EATS',
      3.2,
      '12.50',
      '2.00',
      'completed',
      'Ridgewood',
    );
    const { dayLabel: _label, ...headless } = misread;
    const call = () =>
      assemble([
        src('IMG_4001.PNG', goldenWeekly),
        src('IMG_4002.PNG', tripList([headless])),
        src('IMG_4003.PNG', tripList([misread])),
      ]);

    expect(call).toThrow(/weekday mismatch/);
    expect(call).toThrow(/witnessed in IMG_4003\.PNG/);
  });
});

describe('sourceExtractions', () => {
  it('refuses a capture/extraction count mismatch, naming both counts', () => {
    expect(() => sourceExtractions([{ file: 'IMG_4001.PNG' }], [])).toThrow(AssemblyError);
    expect(() => sourceExtractions([{ file: 'IMG_4001.PNG' }], [])).toThrow(
      /1 images but 0 extractions/,
    );
  });
});
