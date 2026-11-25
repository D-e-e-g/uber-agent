import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ingestWeb } from '../../src/web/ingestWeb.js';
import { lateEventsOf } from '../../src/web/lateEvents.js';
import { earnedWeekStandingOf, lateMoneyNotes } from '../../src/web/lateMoney.js';
import { setDayMinutes } from '../../src/web/setDayMinutes.js';
import { parsePreviousWeeksLines, parseStatementLines } from '../../src/web/statement.js';
import { SYNTHETIC_DAY, writeLaterStatement, writeSyntheticWeek } from './syntheticWeek.js';
import { EXPECTED_WEEKS_CSV } from './syntheticWeekStore.js';

// Late-paid money counts in the WEEK EARNED, where the trips are (his pick
// of 2026-11-24). A tip or an adjustment for a trip can be paid a week or
// two later: the later statement prints it as "Events from previous weeks"
// with a breakdown of its own, and the earlier week's trips then hold more
// than its own statement. The earlier week lands with that money; the
// later week lands without it.

const OWN_WEEK = [
  'Weekly Summary',
  'Your earnings $325.28',
  'Events from previous weeks $11.40',
  "For details, see the 'Previous weeks' sections",
  'Breakdown of Your earnings',
  'Fare $305.95',
  'Fare $47.54',
  'Base $256.66',
  'Tip $19.33',
  'Your earnings $325.28',
];
const PREVIOUS_WEEKS = [
  'Breakdown of Your earnings (from previous weeks)',
  'Fare $6.40',
  'Base $6.40',
  'Tip $5.00',
  'Your earnings $11.40',
];
const LATER_STATEMENT = [...OWN_WEEK, ...PREVIOUS_WEEKS, 'Transactions'];

function refusalOf(act: () => unknown): string {
  try {
    act();
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  throw new Error('expected a refusal');
}

describe('a statement that also pays for earlier weeks', () => {
  it("reads the week's own money without the late money, and the late money apart, part by part", () => {
    expect(parseStatementLines(LATER_STATEMENT)).toStrictEqual({
      netFareCents: 30595,
      otherEarningsCents: 0,
      tipCents: 1933,
      totalCents: 32528,
    });
    expect(parsePreviousWeeksLines(LATER_STATEMENT)).toStrictEqual({
      netFareCents: 640,
      otherEarningsCents: 0,
      tipCents: 500,
      totalCents: 1140,
    });
  });

  it('reads late money that is other earnings alone, or a tip alone', () => {
    const only = (part: string): string[] => [
      ...OWN_WEEK.map((line) => line.replace('$11.40', '$5.41')),
      'Breakdown of Your earnings (from previous weeks)',
      part,
      'Your earnings $5.41',
    ];

    expect(parsePreviousWeeksLines(only('Other earnings $5.41'))).toMatchObject({
      otherEarningsCents: 541,
      totalCents: 541,
    });
    expect(parsePreviousWeeksLines(only('Tip $5.41'))).toMatchObject({ tipCents: 541 });
  });

  it('has no late money when the statement prints no such section', () => {
    expect(
      parsePreviousWeeksLines(OWN_WEEK.filter((line) => !line.includes('previous'))),
    ).toBeNull();
  });

  it('refuses late money whose parts do not sum, a section with no total, and a summary line that disagrees with it', () => {
    const tipOff = LATER_STATEMENT.map((line) => (line === 'Tip $5.00' ? 'Tip $4.00' : line));
    const noTotal = LATER_STATEMENT.filter((line) => line !== 'Your earnings $11.40');
    const summaryOff = LATER_STATEMENT.map((line) =>
      line === 'Events from previous weeks $11.40' ? 'Events from previous weeks $12.40' : line,
    );
    const noSection = OWN_WEEK;

    expect(refusalOf(() => parsePreviousWeeksLines(tipOff))).toBe(
      'StatementError: statement breakdown from previous weeks does not sum: Fare $6.40 + Tip $4.00 = $10.40, but Your earnings is $11.40',
    );
    expect(refusalOf(() => parsePreviousWeeksLines(noTotal))).toBe(
      'StatementError: statement breakdown from previous weeks has no "Your earnings" line',
    );
    expect(refusalOf(() => parsePreviousWeeksLines(summaryOff))).toBe(
      'StatementError: statement says $12.40 of events from previous weeks, but their breakdown sums to $11.40',
    );
    expect(refusalOf(() => parsePreviousWeeksLines(noSection))).toBe(
      'StatementError: statement says $11.40 of events from previous weeks, but prints no breakdown of them',
    );
  });
});

describe('the week a late payment was earned in, read from the Transactions ledger', () => {
  const LEDGER = [
    ...LATER_STATEMENT,
    'Processed Event Your earnings Refunds & Expenses Payouts Balance',
    'Fri, Jan 23 Courier $19.01 $7.46 $26.47',
    '12 : 25 AM Jan 22 11 : 29 PM $43.47',
    'Mon, Jan 19 Tip $5.00 $5.00',
    '5 : 04 AM Jan 19 3 : 36 AM $5.00',
    'Mon, Jan 19 Transferred To Bank -$453.50 -$453.50',
    '5 : 04 AM Account $0.00',
    'Jan 19 5 : 04 AM',
    'Mon, Jan 19 EATS Delivery $6.40 $6.40',
    '4 : 04 AM Jan 19 3 : 36 AM $453.50',
  ];

  it('names the week by the event dates before the statement began: 3:36 AM on its first Monday is still the week before', () => {
    expect(lateEventsOf(LEDGER, '2026-01-19')).toStrictEqual({ week: '2026-01-12', cents: 1140 });
  });

  it('reads an event date printed on a line of its own, two weeks back', () => {
    const lines = [
      'Transactions',
      'Fri, Apr 17 Earnings guarantee - $5.41 $5.41',
      '7 : 26 PM Additional Market $199.56',
      'Payment',
      'Apr 2 8 : 00 PM',
      'Fri, Apr 17 Order and pay $32.01 $32.01',
      '5 : 13 PM Apr 17 3 : 00 PM $194.15',
    ];

    expect(lateEventsOf(lines, '2026-04-13')).toStrictEqual({ week: '2026-03-30', cents: 541 });
  });

  it('reads a December event on a January statement as the year before', () => {
    const lines = [
      'Transactions',
      'Mon, Jan 5 Tip $2.00 $2.00',
      '9 : 00 AM Dec 30 7 : 00 PM $2.00',
    ];

    expect(lateEventsOf(lines, '2026-01-05')).toStrictEqual({ week: '2025-12-29', cents: 200 });
  });

  it('names no week when the late events are of two weeks, when a row has no event date, or when there is none', () => {
    const twoWeeks = [
      'Transactions',
      'Mon, Jan 19 Tip $5.00 $5.00',
      '5 : 04 AM Jan 18 3 : 36 PM $5.00',
      'Mon, Jan 19 Tip $1.00 $1.00',
      '5 : 05 AM Jan 9 3 : 36 PM $6.00',
    ];
    const noDate = ['Transactions', 'Mon, Jan 19 Tip $5.00 $5.00', 'Mon, Jan 19 Tip $1.00 $1.00'];
    const none = [
      'Transactions',
      'Tue, Jan 20 Tip $5.00 $5.00',
      '5 : 04 AM Jan 19 4 : 00 AM $5.00',
    ];

    expect(lateEventsOf(twoWeeks, '2026-01-19')).toBeNull();
    expect(lateEventsOf(noDate, '2026-01-19')).toBeNull();
    expect(lateEventsOf(none, '2026-01-19')).toBeNull();
  });
});

describe('whether the earned week in his record holds the late money', () => {
  const EARNED_WEEK = '2026-05-25';
  /** The synthetic statement's own Your earnings. */
  const OWN_TOTAL_CENTS = 4222;
  const paid = {
    money: { netFareCents: 0, otherEarningsCents: 0, tipCents: 150, totalCents: 150 },
    earnedWeek: EARNED_WEEK,
  };
  const stored = (totalCents: number) => [{ weekStart: EARNED_WEEK, totalCents }];

  it('holds it when its total is its own statement and the late money, lacks it when it is its own statement alone', async () => {
    const { capturesDir } = await writeSyntheticWeek();
    await writeLaterStatement(capturesDir, EARNED_WEEK);

    expect(await earnedWeekStandingOf(capturesDir, paid, stored(OWN_TOTAL_CENTS + 150))).toBe(
      'holds',
    );
    expect(await earnedWeekStandingOf(capturesDir, paid, stored(OWN_TOTAL_CENTS))).toBe('lacks');
  });

  it('is not landed when his record has no such week, unchecked when that week was not pulled, and nothing when no week is named', async () => {
    const { capturesDir } = await writeSyntheticWeek();

    expect(await earnedWeekStandingOf(capturesDir, paid, [])).toBe('not landed');
    expect(await earnedWeekStandingOf(capturesDir, paid, stored(OWN_TOTAL_CENTS))).toBe(
      'unchecked',
    );
    expect(await earnedWeekStandingOf(capturesDir, { ...paid, earnedWeek: null }, [])).toBeNull();
  });

  it('says each standing in words', () => {
    const note = (standing: 'holds' | 'lacks' | 'unchecked'): string =>
      lateMoneyNotes(null, paid, standing)[0] ?? '';

    expect(note('holds')).toContain('not here. The week of 2026-05-25 in your record holds it.');
    expect(note('lacks')).toContain(
      'not here. The week of 2026-05-25 in your record does not hold it: run ingest-web on captures-web/2026-05-25 again.',
    );
    expect(note('unchecked')).toContain(
      'not here. Whether the week of 2026-05-25 in your record holds it could not be checked: its capture is not beside this one.',
    );
  });
});

describe('ingest-web with late-paid money (reconcile test)', () => {
  const LATE_TIP_CENTS = 150;
  const NEXT_WEEK = '2026-06-08';
  /** The synthetic week's trips are on Tue 2026-06-02. */
  const IN_THE_WEEK = 'Jun 2 6:12 PM';
  const THE_WEEK_BEFORE = 'May 30 7:00 PM';

  async function dataDirWithMinutes(): Promise<string> {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-late-money-'));
    await setDayMinutes({ dataDir, date: SYNTHETIC_DAY, onlineMin: 190, activeMin: 165 });
    return dataDir;
  }

  /** The synthetic week with a tip of its trips missing from its own
   * statement, as when the tip was added after the week closed. */
  async function weekWithLateTip(): Promise<{ capturesDir: string; dataDir: string }> {
    const { capturesDir } = await writeSyntheticWeek({ statementTipBumpCents: -LATE_TIP_CENTS });
    return { capturesDir, dataDir: await dataDirWithMinutes() };
  }

  async function refusalOfIngest(options: {
    capturesDir: string;
    dataDir: string;
  }): Promise<string> {
    try {
      await ingestWeb(options);
    } catch (error) {
      return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    throw new Error('expected a refusal');
  }

  it('does not land the week earned while no later statement on disk pays the difference', async () => {
    const { capturesDir, dataDir } = await weekWithLateTip();

    const result = await ingestWeb({ capturesDir, dataDir });

    expect(result.ok).toBe(false);
    expect(result.report).toContain('RECONCILE GATE FAILED - nothing was written:');
    expect(result.report).toContain('Σ(day tips) vs week tips - expected $5.00');
  });

  it("lands the week earned with the late money once a later statement pays exactly it for this week: the week's money is what its trips made", async () => {
    const { capturesDir, dataDir } = await weekWithLateTip();
    await writeLaterStatement(capturesDir, NEXT_WEEK, {
      tipCents: LATE_TIP_CENTS,
      event: IN_THE_WEEK,
    });

    const result = await ingestWeb({ capturesDir, dataDir });

    expect(result.ok).toBe(true);
    expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
    expect(result.report).toContain(
      `  Late money: $1.50 for this week's trips (tip $1.50) was paid on the statement of the week of ${NEXT_WEEK}. It is counted here, in the week earned.`,
    );
  });

  it('finds the late money 5 weeks on, and not 6', async () => {
    const five = await weekWithLateTip();
    await writeLaterStatement(five.capturesDir, '2026-07-06', {
      tipCents: LATE_TIP_CENTS,
      event: IN_THE_WEEK,
    });
    const six = await weekWithLateTip();
    await writeLaterStatement(six.capturesDir, '2026-07-13', {
      tipCents: LATE_TIP_CENTS,
      event: IN_THE_WEEK,
    });

    expect((await ingestWeb(five)).report).toContain('the statement of the week of 2026-07-06');
    expect((await ingestWeb(six)).ok).toBe(false);
  });

  it('adds up late money for this week paid on two later statements', async () => {
    const { capturesDir, dataDir } = await weekWithLateTip();
    await writeLaterStatement(capturesDir, NEXT_WEEK, { tipCents: 100, event: IN_THE_WEEK });
    await writeLaterStatement(capturesDir, '2026-06-15', { tipCents: 50, event: IN_THE_WEEK });

    const result = await ingestWeb({ capturesDir, dataDir });

    expect(result.ok).toBe(true);
    expect(result.report).toContain(
      `was paid on the statements of the weeks of ${NEXT_WEEK}, 2026-06-15.`,
    );
  });

  it('takes no late money a later statement pays for another week, though the amount is the same, and none whose week the statement does not show', async () => {
    const otherWeek = await weekWithLateTip();
    await writeLaterStatement(otherWeek.capturesDir, NEXT_WEEK, {
      tipCents: LATE_TIP_CENTS,
      event: THE_WEEK_BEFORE,
    });
    const noLedger = await weekWithLateTip();
    await writeLaterStatement(noLedger.capturesDir, NEXT_WEEK, {
      tipCents: LATE_TIP_CENTS,
      event: null,
    });

    for (const week of [otherWeek, noLedger]) {
      const result = await ingestWeb(week);
      expect(result.ok).toBe(false);
      expect(result.report).toContain('RECONCILE GATE FAILED - nothing was written:');
    }
  });

  it('refuses the week by name when a later statement pays for its trips and its rows do not hold exactly that: another amount, another part, or a pull from before the money was paid', async () => {
    const REFUSAL = (paid: string): string =>
      `LateMoneyError: the statement of the week of ${NEXT_WEEK} pays ${paid} for this week's trips, but this week's rows do not hold exactly that over its own statement. Pull the week again (capture-week --week 2026-06-01), then ingest-web.`;
    const other = await weekWithLateTip();
    await writeLaterStatement(other.capturesDir, NEXT_WEEK, { tipCents: 100, event: IN_THE_WEEK });
    const asFare = await weekWithLateTip();
    await writeLaterStatement(asFare.capturesDir, NEXT_WEEK, {
      fareCents: LATE_TIP_CENTS,
      event: IN_THE_WEEK,
    });
    const pulledBefore = {
      capturesDir: (await writeSyntheticWeek()).capturesDir,
      dataDir: await dataDirWithMinutes(),
    };
    await writeLaterStatement(pulledBefore.capturesDir, NEXT_WEEK, {
      tipCents: LATE_TIP_CENTS,
      event: IN_THE_WEEK,
    });

    expect(await refusalOfIngest(other)).toBe(REFUSAL('$1.00 (tip $1.00)'));
    expect(await refusalOfIngest(asFare)).toBe(REFUSAL('$1.50 (fare $1.50)'));
    expect(await refusalOfIngest(pulledBefore)).toBe(REFUSAL('$1.50 (tip $1.50)'));
    expect(await readdir(pulledBefore.dataDir)).toStrictEqual(['minutes.csv']);
  });

  it('refuses the week, naming the file, when a later statement beside it cannot be read', async () => {
    const { capturesDir, dataDir } = await weekWithLateTip();
    const laterFile = path.join(path.dirname(capturesDir), NEXT_WEEK, 'statement.json');
    await mkdir(path.dirname(laterFile), { recursive: true });
    await writeFile(laterFile, '{ not json');

    expect(await refusalOfIngest({ capturesDir, dataDir })).toContain(
      `LateMoneyError: ${laterFile}: `,
    );
  });

  describe('the later week', () => {
    const NOTE =
      "  This week's statement also pays $1.50 (tip $1.50) for trips of the week of 2026-05-25. It is counted there, in the week earned, not here.";

    it('lands with its own money alone and names the week the late money was earned in', async () => {
      const { capturesDir } = await writeSyntheticWeek({
        previousWeeks: { tipCents: LATE_TIP_CENTS, event: THE_WEEK_BEFORE },
      });
      const dataDir = await dataDirWithMinutes();

      const result = await ingestWeb({ capturesDir, dataDir });

      expect(result.ok).toBe(true);
      expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
      expect(result.report).toContain(
        `${NOTE} That week is not in your record yet: ingest it to count this money.`,
      );
    });

    it('says so when the ledger does not show which week the late money is for', async () => {
      const { capturesDir } = await writeSyntheticWeek({
        previousWeeks: { tipCents: LATE_TIP_CENTS, event: null },
      });

      const result = await ingestWeb({ capturesDir, dataDir: await dataDirWithMinutes() });

      expect(result.ok).toBe(true);
      expect(result.report).toContain(
        "  This week's statement also pays $1.50 (tip $1.50) for trips of earlier weeks. It is not counted here, and this reader could not tell which week it was earned in.",
      );
    });

    it('refuses a statement that takes money back for an earlier week: a layout this reader does not know', async () => {
      const clawback = [
        ...OWN_WEEK,
        'Breakdown of Your earnings (from previous weeks)',
        'Tip -$11.40',
        'Your earnings -$11.40',
      ];

      expect(refusalOf(() => parsePreviousWeeksLines(clawback))).toBe(
        'StatementError: statement "Tip" is negative: -$11.40',
      );
    });
  });
});
