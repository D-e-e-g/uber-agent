import { describe, expect, it } from 'vitest';
import { reconcile } from '../../src/pipeline/reconcile.js';
import { RunSchema, type DaySummary } from '../../src/schemas.js';
import type { NormalizedOtherEarning, NormalizedRun } from '../../src/web/normalize.js';
import {
  StatementError,
  deriveWeek,
  normalizeStatementLine,
  parseStatementLines,
  type DeriveWeekInput,
  type StatementMoney,
} from '../../src/web/statement.js';

// Every fixture is SYNTHETIC. The statement lines mimic the text layer of the
// weekly statement PDF (one string per visual row, label and value joined by
// one space) and carry the golden week's public totals; the runs and other
// earnings are invented rows in the normalizer's output shape, parsed through
// RunSchema so a fixture that drifts from the store shape fails at Arrange.

/** The StatementError `act` throws; fails the test if anything else happens. */
function refusalOf(act: () => unknown): StatementError {
  try {
    act();
  } catch (error) {
    if (error instanceof StatementError) return error;
    throw error;
  }
  throw new Error('expected a StatementError, but nothing was refused');
}

// --- Part A: the statement's money lines ---

const SUMMARY_PAGE = [
  'Weekly Statement',
  'Jun 1, 2026 4:00 AM - Jun 8, 2026 4:00 AM',
  'Weekly Summary',
  'Your earnings $1,150.88',
  'Refunds & Expenses $9.99',
  'Payouts $1,234.56',
] as const;

const BREAKDOWN_PAGE = [
  'Breakdown of Your earnings',
  'Fare $946.60',
  'Fare $20.00',
  'Base $926.60',
  'Cancellation $5.00',
  'Other earnings $35.23',
  'Earnings guarantee $35.23',
  'Tip $169.05',
  'Your earnings $1,150.88',
] as const;

const EXPENSES_PAGE = [
  'Breakdown of Refunds & Expenses',
  'Refunds $12.00',
  'Toll $12.00',
  'Expenses -$9.99',
  'Toll -$9.99',
] as const;

const STATEMENT_LINES: readonly string[] = [...SUMMARY_PAGE, ...BREAKDOWN_PAGE, ...EXPENSES_PAGE];

const GOLDEN_WEEK_MONEY: StatementMoney = {
  netFareCents: 94660,
  otherEarningsCents: 3523,
  tipCents: 16905,
  totalCents: 115088,
};

/** A week with a paid Quest: the statement prints it as its own group,
 * Promotion, between Fare and Other earnings. */
const QUEST_WEEK_BREAKDOWN: readonly string[] = [
  'Breakdown of Your earnings',
  'Fare $700.00',
  'Fare $90.00',
  'Base $610.00',
  'Promotion $15.00',
  'Quest $15.00',
  'Other earnings $20.00',
  'Earnings guarantee $20.00',
  'Tip $140.00',
  'Your earnings $875.00',
];

/** The statement with every line printing `from` printing `to` instead. */
function replacing(from: string, to: string): string[] {
  return STATEMENT_LINES.map((line) => (line === from ? to : line));
}

/** The statement with every line of this exact label removed. */
function withoutLabel(label: string): string[] {
  return STATEMENT_LINES.filter((line) => !line.startsWith(`${label} $`));
}

describe('normalizeStatementLine', () => {
  it.each([
    [
      'maps the NUL pdfjs renders for the clock colon back to ":"',
      'Jun 1, 2026 4\u000000 AM - Jun 8, 2026 4\u000000 AM',
      'Jun 1, 2026 4:00 AM - Jun 8, 2026 4:00 AM',
    ],
    [
      'collapses runs of whitespace to one space',
      'Your   earnings \t $1,150.88',
      'Your earnings $1,150.88',
    ],
    ['trims the edges', '  Tip $169.05  ', 'Tip $169.05'],
    ['leaves a clean line alone', 'Fare $946.60', 'Fare $946.60'],
  ])('%s', (_rule, line, expected) => {
    // Act
    const normalized = normalizeStatementLine(line);

    // Assert
    expect(normalized).toBe(expected);
  });
});

describe('parseStatementLines', () => {
  it('reads the four breakdown anchors: the first Fare, Other earnings, Tip, Your earnings', () => {
    // Act
    const money = parseStatementLines(STATEMENT_LINES);

    // Assert
    expect(money).toStrictEqual(GOLDEN_WEEK_MONEY);
  });

  it('reads a week with no Other earnings line as $0.00 of other earnings, its parts still summed against Your earnings', () => {
    // Arrange - as the statement of a week with fares and tips alone prints.
    const lines = [
      'Breakdown of Your earnings',
      'Fare $486.66',
      'Fare $24.08',
      'Base $462.58',
      'Tip $106.16',
      'Your earnings $592.82',
    ];

    // Act
    const money = parseStatementLines(lines);
    const refusal = refusalOf(() =>
      parseStatementLines(lines.map((line) => (line === 'Tip $106.16' ? 'Tip $100.00' : line))),
    );

    // Assert
    expect(money).toStrictEqual({
      netFareCents: 48666,
      otherEarningsCents: 0,
      tipCents: 10616,
      totalCents: 59282,
    });
    expect(refusal.message).toBe(
      'statement breakdown does not sum: Fare $486.66 + Tip $100.00 = $586.66, but Your earnings is $592.82',
    );
  });

  it('normalizes each line before matching it', () => {
    // Arrange
    const messy = STATEMENT_LINES.map((line) =>
      line === 'Tip $169.05' ? 'Tip\t$169.05' : line.replace('Your earnings', 'Your  earnings'),
    );

    // Act
    const money = parseStatementLines(messy);

    // Assert
    expect(money).toStrictEqual(GOLDEN_WEEK_MONEY);
  });

  it('reads an amount with a thousands separator', () => {
    // Arrange
    const lines = [
      'Fare $1,000.00',
      'Other earnings $0.00',
      'Tip $234.56',
      'Your earnings $1,234.56',
    ];

    // Act
    const money = parseStatementLines(lines);

    // Assert
    expect(money).toStrictEqual({
      netFareCents: 100000,
      otherEarningsCents: 0,
      tipCents: 23456,
      totalCents: 123456,
    });
  });

  it('adds a Promotion group (a paid Quest) to other earnings: Fare + Promotion + Other earnings + Tip = Your earnings', () => {
    // Act
    const money = parseStatementLines(QUEST_WEEK_BREAKDOWN);

    // Assert - the store's other earnings is every pay that is neither fare nor tip.
    expect(money).toStrictEqual({
      netFareCents: 70000,
      otherEarningsCents: 3500,
      tipCents: 14000,
      totalCents: 87500,
    });
  });

  it('names the Promotion beside the other parts when a Quest week does not sum', () => {
    // Arrange
    const lines = QUEST_WEEK_BREAKDOWN.map((line) =>
      line === 'Your earnings $875.00' ? 'Your earnings $875.01' : line,
    );

    // Act
    const refusal = refusalOf(() => parseStatementLines(lines));

    // Assert - each figure as the statement prints it, never the folded sum.
    expect(refusal.message).toContain('Promotion $15.00');
    expect(refusal.message).toContain('Other earnings $20.00');
    expect(refusal.message).toContain('875.01');
  });

  it('refuses a negative Promotion', () => {
    // Arrange
    const lines = QUEST_WEEK_BREAKDOWN.map((line) =>
      line === 'Promotion $15.00' ? 'Promotion -$15.00' : line,
    );

    // Act
    const refusal = refusalOf(() => parseStatementLines(lines));

    // Assert
    expect(refusal.message).toContain('Promotion');
    expect(refusal.message).toMatch(/negative/i);
  });

  it('refuses a Promotion row that holds two amounts', () => {
    // Arrange
    const lines = QUEST_WEEK_BREAKDOWN.map((line) =>
      line === 'Promotion $15.00' ? 'Promotion $15.00 Other earnings $20.00' : line,
    );

    // Act
    const refusal = refusalOf(() => parseStatementLines(lines));

    // Assert
    expect(refusal.message).toContain('two amounts');
  });

  it('refuses parts that do not sum to Your earnings, naming all four figures', () => {
    // Arrange - both Your earnings lines agree with each other, a cent off the parts.
    const lines = replacing('Your earnings $1,150.88', 'Your earnings $1,150.89');

    // Act
    const refusal = refusalOf(() => parseStatementLines(lines));

    // Assert
    expect(refusal.name).toBe('StatementError');
    expect(refusal.message).toContain('946.60');
    expect(refusal.message).toContain('35.23');
    expect(refusal.message).toContain('169.05');
    expect(refusal.message).toMatch(/1,?150\.89/);
  });

  it('refuses a statement that lost the "Other earnings" line it should have: the parts no longer sum', () => {
    // Act - Uber prints no such line in a week with none, so its absence is
    // not refused by name; the $35.23 it carried here is still missed.
    const refusal = refusalOf(() => parseStatementLines(withoutLabel('Other earnings')));

    // Assert
    expect(refusal.name).toBe('StatementError');
    expect(refusal.message).toContain(
      'statement breakdown does not sum: Fare $946.60 + Tip $169.05',
    );
  });

  it('reads a week with no tips: Uber prints no Tip line, and Fare + Other earnings = Your earnings', () => {
    // Arrange
    const lines = [
      'Your earnings $150.50',
      'Breakdown of Your earnings',
      'Fare $140.25',
      'Base $140.25',
      'Other earnings $10.25',
      'Earnings guarantee $10.25',
      'Your earnings $150.50',
    ];

    // Act
    const money = parseStatementLines(lines);

    // Assert
    expect(money).toStrictEqual({
      netFareCents: 14025,
      otherEarningsCents: 1025,
      tipCents: 0,
      totalCents: 15050,
    });
  });

  it('refuses a statement whose Tip line went unread: the parts no longer sum to Your earnings', () => {
    // Act - the $169.05 the line carried is missed, never assumed to be $0.
    const refusal = refusalOf(() => parseStatementLines(withoutLabel('Tip')));

    // Assert
    expect(refusal.name).toBe('StatementError');
    expect(refusal.message).toContain(
      'statement breakdown does not sum: Fare $946.60 + Other earnings $35.23 = $981.83, ' +
        'but Your earnings is $1150.88',
    );
  });

  it.each([['Fare'], ['Your earnings']])(
    'refuses a statement with no "%s" line, naming the missing label - never assumes $0',
    (label) => {
      // Act
      const refusal = refusalOf(() => parseStatementLines(withoutLabel(label)));

      // Assert
      expect(refusal.message).toContain(label);
      expect(refusal.message).toMatch(/missing/i);
    },
  );

  it('refuses two Your earnings lines that disagree, naming both amounts', () => {
    // Arrange - the breakdown's line still sums; only the summary page differs.
    const lines = [
      ...SUMMARY_PAGE.map((line) =>
        line === 'Your earnings $1,150.88' ? 'Your earnings $1,151.88' : line,
      ),
      ...BREAKDOWN_PAGE,
    ];

    // Act
    const refusal = refusalOf(() => parseStatementLines(lines));

    // Assert
    expect(refusal.message).toMatch(/1,?151\.88/);
    expect(refusal.message).toMatch(/1,?150\.88/);
  });

  it('ignores a ledger row holding two amounts (date, label, amount, balance) - only anchor rows may not', () => {
    // Arrange - the Transactions pages print one table row per baseline.
    const lines = [
      ...BREAKDOWN_PAGE,
      'Mon, Jun 8 Tip $3.00 $3.00',
      'Sun, Jun 7 EATS Delivery $12.00 $15.00',
    ];

    // Act
    const money = parseStatementLines(lines);

    // Assert - the anchors alone are read
    expect(money.tipCents).toBe(16905);
    expect(money.totalCents).toBe(115088);
  });

  it('refuses a row that holds two amounts: side-by-side columns are a layout this reader does not know', () => {
    // Arrange - the summary page's two columns joined into one row.
    const lines = [...BREAKDOWN_PAGE, 'Your earnings $1,150.88 Refunds & Expenses $9.99'];

    // Act
    const refusal = refusalOf(() => parseStatementLines(lines));

    // Assert
    expect(refusal.message).toContain('two amounts');
    expect(refusal.message).toContain('Refunds & Expenses');
  });

  it('refuses a negative amount on an anchor line', () => {
    // Arrange
    const lines = replacing('Tip $169.05', 'Tip -$1.00');

    // Act
    const refusal = refusalOf(() => parseStatementLines(lines));

    // Assert
    expect(refusal.message).toContain('Tip');
  });

  it('matches the whole label: "Your earnings guarantee", "Tips" and "Promotions" are not anchors', () => {
    // Arrange
    const lines = [
      ...STATEMENT_LINES,
      'Your earnings guarantee $5.00',
      'Tips $1.00',
      'Promotions $2.00',
    ];

    // Act
    const money = parseStatementLines(lines);

    // Assert
    expect(money).toStrictEqual(GOLDEN_WEEK_MONEY);
  });

  it('does not take a "Tips" line for a missing "Tip" line', () => {
    // Arrange
    const withTips = [...withoutLabel('Tip'), 'Tips $169.05'];

    // Act
    const refusal = refusalOf(() => parseStatementLines(withTips));

    // Assert - "Tips" is not read as the Tip line, so its money is missed.
    expect(refusal.message).toContain(
      'statement breakdown does not sum: Fare $946.60 + Other earnings $35.23 = $981.83, ' +
        'but Your earnings is $1150.88',
    );
  });
});

// --- Part B: deriving the day and week rows ---

const WEEK_START = '2026-06-01';
const WEEK_END = '2026-06-08';
const TUE = '2026-06-02';
const WED = '2026-06-03';
const THU = '2026-06-04';

type RunFields = Partial<NormalizedRun> & Pick<NormalizedRun, 'runUuid'>;

const BASE_RUN = {
  earningsDate: TUE,
  startTime: '4:18 PM',
  merchant: 'Taco Spot (12-34 Example Ave)',
  type: 'EATS Delivery',
  durationMin: 37,
  miles: 4.34,
  totalCents: 1801,
  tipCents: 0,
  tollCents: 0,
  status: 'completed',
  dropoffArea: 'Sample St, Queens, NY, US',
  tripsInRun: 1,
  points: 0,
  otherEarningsCents: 0,
} as const;

/** A completed one-trip run on Tue unless overridden; parsed through RunSchema. */
function run(fields: RunFields): NormalizedRun {
  const merged = { ...BASE_RUN, ...fields };
  const parsed = RunSchema.parse(merged);
  return {
    ...parsed,
    runUuid: merged.runUuid,
    tripsInRun: merged.tripsInRun,
    points: merged.points,
    otherEarningsCents: merged.otherEarningsCents,
  };
}

function otherEarning(date: string, label: string, amountCents: number, uuid: string) {
  return { date, label, amountCents, uuid } satisfies NormalizedOtherEarning;
}

/** Tue: a plain trip, a two-leg run with a tip, a $0 driver cancel. Wed: one tipped trip. */
const RUNS = {
  plain: run({ runUuid: 'b0000000-0000-4000-8000-000000000001', points: 2 }),
  twoLeg: run({
    runUuid: 'b0000000-0000-4000-8000-000000000002',
    startTime: '7:13 PM',
    merchant: 'Noodle Shop (78 Placeholder Blvd)',
    durationMin: 62,
    miles: 6.12,
    totalCents: 2240,
    tipCents: 325,
    tripsInRun: 2,
    points: 6,
  }),
  driverCancel: run({
    runUuid: 'b0000000-0000-4000-8000-000000000003',
    startTime: '8:16 PM',
    durationMin: 0,
    miles: 0,
    totalCents: 0,
    status: 'driver_canceled',
    dropoffArea: 'Unknown',
    tripsInRun: 0,
  }),
  wednesday: run({
    runUuid: 'b0000000-0000-4000-8000-000000000004',
    earningsDate: WED,
    startTime: '5:30 PM',
    merchant: 'Burrito Bar (9 Demo Ct)',
    durationMin: 25,
    miles: 3.1,
    totalCents: 1550,
    tipCents: 200,
    points: 3,
  }),
} as const;

const GUARANTEE = otherEarning(
  WED,
  'Earnings Guarantee',
  500,
  'c0000000-0000-4000-8000-000000000001',
);

const DAY_MINUTES: ReadonlyMap<string, { onlineMin: number; activeMin: number }> = new Map([
  [TUE, { onlineMin: 240, activeMin: 150 }],
  [WED, { onlineMin: 180, activeMin: 90 }],
]);

/** The statement equal to the rows' sums: net 50.66 + other 5.00 + tips 5.25 = 60.91. */
const MATCHING_STATEMENT: StatementMoney = {
  netFareCents: 5066,
  otherEarningsCents: 500,
  tipCents: 525,
  totalCents: 6091,
};

/** The feed lagged a $1.50 tip the statement already has. */
const LAGGED_TIP_STATEMENT: StatementMoney = {
  ...MATCHING_STATEMENT,
  tipCents: 675,
  totalCents: 6241,
};

const EXPECTED_TUESDAY: DaySummary = {
  date: TUE,
  dayOfWeek: 'Tue',
  onlineMin: 240,
  activeMin: 150,
  uberTripCount: 3,
  completedRuns: 2,
  netFareCents: 3716,
  otherEarningsCents: 0,
  tipCents: 325,
  totalCents: 4041,
};

const EXPECTED_WEDNESDAY: DaySummary = {
  date: WED,
  dayOfWeek: 'Wed',
  onlineMin: 180,
  activeMin: 90,
  uberTripCount: 1,
  completedRuns: 1,
  netFareCents: 1350,
  otherEarningsCents: 500,
  tipCents: 200,
  totalCents: 2050,
};

/** The two-day week, Wednesday's run fed first, unless overridden. */
function weekInput(overrides: Partial<DeriveWeekInput> = {}): DeriveWeekInput {
  return {
    weekStart: WEEK_START,
    weekEnd: WEEK_END,
    runs: [RUNS.wednesday, RUNS.plain, RUNS.twoLeg, RUNS.driverCancel],
    otherEarnings: [GUARANTEE],
    statement: MATCHING_STATEMENT,
    dayMinutes: DAY_MINUTES,
    ...overrides,
  };
}

describe('deriveWeek - days', () => {
  it("files a run's own other earnings (a delivery adjustment on its trip card) under the day's other earnings, not its fare: the day's total does not move", () => {
    // Arrange - Tuesday's plain trip, $18.01, of which 47 cents is an adjustment.
    const plain = weekInput();
    const adjusted = {
      ...plain,
      runs: plain.runs.map((entry) =>
        entry.runUuid === RUNS.plain.runUuid ? { ...entry, otherEarningsCents: 47 } : entry,
      ),
      statement: {
        ...plain.statement,
        netFareCents: plain.statement.netFareCents - 47,
        otherEarningsCents: plain.statement.otherEarningsCents + 47,
      },
    };

    // Act
    const [before] = deriveWeek(plain).days;
    const [after] = deriveWeek(adjusted).days;

    // Assert
    expect(after).toStrictEqual({
      ...before,
      netFareCents: (before?.netFareCents ?? 0) - 47,
      otherEarningsCents: (before?.otherEarningsCents ?? 0) + 47,
    });
    expect(reconcile(adjusted.runs, deriveWeek(adjusted).days, deriveWeek(adjusted).week).ok).toBe(
      true,
    );
    expect(reconcile(adjusted.runs, deriveWeek(plain).days, deriveWeek(plain).week).ok).toBe(false);
  });

  it('derives one day row per worked date, sorted, its money summed from the rows', () => {
    // Act
    const { days } = deriveWeek(weekInput());

    // Assert
    expect(days).toStrictEqual([EXPECTED_TUESDAY, EXPECTED_WEDNESDAY]);
  });

  it('gives a day with only an other earning a row with no runs', () => {
    // Arrange - a Thursday adjustment on a day not driven.
    const adjustment = otherEarning(THU, 'Adjustment', 300, 'c0000000-0000-4000-8000-000000000002');
    const input = weekInput({
      otherEarnings: [GUARANTEE, adjustment],
      dayMinutes: new Map([...DAY_MINUTES, [THU, { onlineMin: 0, activeMin: 0 }]]),
    });

    // Act
    const { days } = deriveWeek(input);

    // Assert
    expect(days.map((day) => day.date)).toStrictEqual([TUE, WED, THU]);
    expect(days[2]).toStrictEqual({
      date: THU,
      dayOfWeek: 'Thu',
      onlineMin: 0,
      activeMin: 0,
      uberTripCount: 0,
      completedRuns: 0,
      netFareCents: 0,
      otherEarningsCents: 300,
      tipCents: 0,
      totalCents: 300,
    });
  });

  it('ignores typed minutes for a date with no rows', () => {
    // Arrange
    const input = weekInput({
      dayMinutes: new Map([...DAY_MINUTES, ['2026-06-05', { onlineMin: 60, activeMin: 0 }]]),
    });

    // Act
    const derived = deriveWeek(input);

    // Assert
    expect(derived.days).toStrictEqual([EXPECTED_TUESDAY, EXPECTED_WEDNESDAY]);
    expect(derived.week.onlineMin).toBe(420);
  });

  it('lands a worked day he typed no minutes for with its minutes unknown, never 0, and the week unknown with it', () => {
    // Arrange - Thursday's run fed before Wednesday's; only Tuesday was typed.
    const thursday = run({
      runUuid: 'b0000000-0000-4000-8000-000000000005',
      earningsDate: THU,
      startTime: '6:00 PM',
    });
    const input = weekInput({
      runs: [thursday, RUNS.wednesday, RUNS.plain],
      otherEarnings: [],
      dayMinutes: new Map([[TUE, { onlineMin: 240, activeMin: 150 }]]),
    });

    // Act
    const { days, week } = deriveWeek(input);

    // Assert - the days keep their pay and trips; a sum of the minutes he
    // did type would read as a shorter week than he drove.
    expect(days.map((day) => [day.date, day.onlineMin, day.activeMin])).toStrictEqual([
      [TUE, 240, 150],
      [WED, null, null],
      [THU, null, null],
    ]);
    expect(days.every((day) => day.totalCents > 0)).toBe(true);
    expect(week).toMatchObject({ onlineMin: null, activeMin: null });
  });

  it('passes the reconcile gate with unknown minutes: the money still has to equal the statement', () => {
    // Arrange
    const input = weekInput({ dayMinutes: new Map() });
    const { days, week } = deriveWeek(input);

    // Act
    const passing = reconcile(input.runs, days, week);
    const lagged = reconcile(input.runs, days, { ...week, tipCents: week.tipCents + 150 });

    // Assert
    expect(passing).toStrictEqual({ ok: true, failures: [] });
    expect(lagged.failures.map((failure) => failure.check)).toContain('week_tips');
  });

  it('leaves its inputs untouched', () => {
    // Arrange - frozen inputs make any in-place sort or push throw.
    const runs = Object.freeze([RUNS.wednesday, RUNS.plain, RUNS.twoLeg, RUNS.driverCancel]);
    const otherEarnings = Object.freeze([GUARANTEE]);

    // Act
    const derived = deriveWeek(weekInput({ runs, otherEarnings }));

    // Assert
    expect(derived.days).toStrictEqual([EXPECTED_TUESDAY, EXPECTED_WEDNESDAY]);
    expect(runs.map((entry) => entry.runUuid)).toStrictEqual([
      RUNS.wednesday.runUuid,
      RUNS.plain.runUuid,
      RUNS.twoLeg.runUuid,
      RUNS.driverCancel.runUuid,
    ]);
  });
});

describe('deriveWeek - the week', () => {
  it('sums minutes, trips and points from the days and rows, and takes the money from the statement', () => {
    // Act
    const { week } = deriveWeek(weekInput());

    // Assert
    expect(week).toStrictEqual({
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
      onlineMin: 420,
      activeMin: 240,
      uberTripCount: 4,
      points: 11,
      netFareCents: 5066,
      otherEarningsCents: 500,
      tipCents: 525,
      totalCents: 6091,
    });
  });

  it('copies the statement money verbatim even when the rows sum to less', () => {
    // Act
    const { week } = deriveWeek(weekInput({ statement: LAGGED_TIP_STATEMENT }));

    // Assert
    expect(week).toMatchObject(LAGGED_TIP_STATEMENT);
  });
});

// --- Part C: the reconcile proof ---

describe('deriveWeek through the reconcile gate (reconcile test)', () => {
  it('passes the gate when the statement equals the rows', () => {
    // Arrange
    const input = weekInput();
    const { days, week } = deriveWeek(input);

    // Act
    const report = reconcile(input.runs, days, week);

    // Assert
    expect(report).toStrictEqual({ ok: true, failures: [] });
  });

  it('fails week tips and week total, by the exact cents, when the feed lags a $1.50 tip', () => {
    // Arrange
    const input = weekInput({ statement: LAGGED_TIP_STATEMENT });
    const { days, week } = deriveWeek(input);

    // Act
    const report = reconcile(input.runs, days, week);

    // Assert
    expect(report.ok).toBe(false);
    expect(
      report.failures.map(({ check, expected, actual }) => ({ check, expected, actual })),
    ).toStrictEqual([
      { check: 'week_tips', expected: 675, actual: 525 },
      { check: 'week_total', expected: 6241, actual: 6091 },
    ]);
    expect(report.failures[0]?.message).toContain('675 cents');
    expect(report.failures[0]?.message).toContain('525 cents');
    expect(report.failures[1]?.message).toContain('6241 cents');
    expect(report.failures[1]?.message).toContain('6091 cents');
  });
});
