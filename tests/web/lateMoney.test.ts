import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ingestWeb } from '../../src/web/ingestWeb.js';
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

describe('ingest-web with late-paid money (reconcile test)', () => {
  const LATE_TIP_CENTS = 150;
  const NEXT_WEEK = '2026-06-08';
  const TWO_WEEKS_ON = '2026-06-15';

  /** The synthetic week with a tip of its trips missing from its own
   * statement, as when the tip was added after the week closed. */
  async function weekWithLateTip(): Promise<{ capturesDir: string; dataDir: string }> {
    const { capturesDir } = await writeSyntheticWeek({ statementTipBumpCents: -LATE_TIP_CENTS });
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-late-money-'));
    await setDayMinutes({ dataDir, date: SYNTHETIC_DAY, onlineMin: 190, activeMin: 165 });
    return { capturesDir, dataDir };
  }

  it('does not land the week earned while no later statement on disk pays the difference', async () => {
    const { capturesDir, dataDir } = await weekWithLateTip();

    const result = await ingestWeb({ capturesDir, dataDir });

    expect(result.ok).toBe(false);
    expect(result.report).toContain('RECONCILE GATE FAILED - nothing was written:');
    expect(result.report).toContain('Σ(day tips) vs week tips - expected $5.00');
  });

  it("lands the week earned with the late money once a later statement pays exactly it: the week's money is what its trips made", async () => {
    const { capturesDir, dataDir } = await weekWithLateTip();
    await writeLaterStatement(capturesDir, NEXT_WEEK, { tipCents: LATE_TIP_CENTS });

    const result = await ingestWeb({ capturesDir, dataDir });

    expect(result.ok).toBe(true);
    expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
    expect(result.report).toContain(
      `  Late money: $1.50 for this week's trips (tip $1.50) was paid on the statement of the week of ${NEXT_WEEK}. It is counted here, in the week earned.`,
    );
  });

  it('finds the late money on a statement two weeks on', async () => {
    const { capturesDir, dataDir } = await weekWithLateTip();
    await writeLaterStatement(capturesDir, TWO_WEEKS_ON, { tipCents: LATE_TIP_CENTS });

    const result = await ingestWeb({ capturesDir, dataDir });

    expect(result.ok).toBe(true);
    expect(result.report).toContain(`the statement of the week of ${TWO_WEEKS_ON}`);
  });

  it('takes no late money that is not exactly the difference, part by part: another amount, or the same amount as fare', async () => {
    const other = await weekWithLateTip();
    await writeLaterStatement(other.capturesDir, NEXT_WEEK, { tipCents: LATE_TIP_CENTS - 50 });
    const asFare = await weekWithLateTip();
    await writeLaterStatement(asFare.capturesDir, NEXT_WEEK, { fareCents: LATE_TIP_CENTS });

    expect((await ingestWeb(other)).ok).toBe(false);
    expect((await ingestWeb(asFare)).ok).toBe(false);
  });

  it('lands the later week with its own money alone, and says the late money is counted where it was earned', async () => {
    const { capturesDir } = await writeSyntheticWeek({
      previousWeeks: { tipCents: LATE_TIP_CENTS },
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-late-money-'));
    await setDayMinutes({ dataDir, date: SYNTHETIC_DAY, onlineMin: 190, activeMin: 165 });

    const result = await ingestWeb({ capturesDir, dataDir });

    expect(result.ok).toBe(true);
    expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
    expect(result.report).toContain(
      "  This week's statement also pays $1.50 for trips of earlier weeks (tip $1.50). It is counted in the week earned, not here.",
    );
  });
});
