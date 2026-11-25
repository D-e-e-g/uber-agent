import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { formatCentsToDisplayDollars } from '../money.js';
import type { DaySummary, WeekSummary } from '../schemas.js';
import { shiftIsoDate } from '../weather/localTime.js';
import { CapturedStatementSchema, STATEMENT_FILE } from './captureWeek.js';
import { lateEventsOf } from './lateEvents.js';
import {
  extractStatementLines,
  parsePreviousWeeksLines,
  parseStatementLines,
  type StatementMoney,
} from './statement.js';

// Late-paid money counts in the WEEK EARNED, where the trips are (his pick
// of 2026-11-24). A tip or an adjustment for a trip can be paid a week or
// two after it: the later statement prints it under "Events from previous
// weeks" with a breakdown of its own, and the earlier week's trips then
// hold more than its own statement by exactly that money.
//
// - The later week's own money leaves it out (statement.ts reads the two
//   breakdowns apart).
// - The week earned takes it in. Which week that is comes from the later
//   statement itself: the event dates in its Transactions ledger
//   (lateEvents.ts), never from an amount that happens to fit.
// - What the later statements pay for a week must be exactly what the
//   week's rows hold over its own statement, part by part (fare, other
//   earnings, tip). Anything else is refused by name: the rows were pulled
//   before the money was paid, or this reader has it wrong.
// - A week whose rows hold more than its statement, with no later statement
//   on disk that pays for it, fails the reconcile gate as before.

const DAYS_PER_WEEK = 7;
/** How many weeks on a statement may pay for a week's trips. */
export const MAX_LATE_WEEKS = 5;

export class LateMoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LateMoneyError';
  }
}

/** What a statement pays for trips of earlier weeks. */
export interface PaidLate {
  readonly money: StatementMoney;
  /** The week it was earned in; null when the ledger does not show one
   * week whose events sum to this money. */
  readonly earnedWeek: string | null;
}

/** Late money taken into the week earned, and the weeks whose statements paid it. */
export interface LateMoney {
  readonly paidInWeeks: readonly string[];
  readonly money: StatementMoney;
}

/** Whether the earned week, as the store holds it, has the late money. */
export type EarnedWeekStanding = 'not landed' | 'holds' | 'lacks' | 'unchecked';

type MoneyPart = 'netFareCents' | 'otherEarningsCents' | 'tipCents';
const PARTS: readonly (readonly [MoneyPart, string])[] = [
  ['netFareCents', 'fare'],
  ['otherEarningsCents', 'other earnings'],
  ['tipCents', 'tip'],
];
const NO_MONEY: StatementMoney = {
  netFareCents: 0,
  otherEarningsCents: 0,
  tipCents: 0,
  totalCents: 0,
};

/** "$11.40 (fare $6.40, tip $5.00)": the total and its parts. */
function moneyWords(money: StatementMoney): string {
  const parts = PARTS.filter(([part]) => money[part] > 0)
    .map(([part, name]) => `${name} $${formatCentsToDisplayDollars(money[part])}`)
    .join(', ');
  return `$${formatCentsToDisplayDollars(money.totalCents)} (${parts})`;
}

export function addMoney(a: StatementMoney, b: StatementMoney): StatementMoney {
  return {
    netFareCents: a.netFareCents + b.netFareCents,
    otherEarningsCents: a.otherEarningsCents + b.otherEarningsCents,
    tipCents: a.tipCents + b.tipCents,
    totalCents: a.totalCents + b.totalCents,
  };
}

const isSameMoney = (a: StatementMoney, b: StatementMoney): boolean =>
  PARTS.every(([part]) => a[part] === b[part]);

/** What the week's rows hold over its own statement, part by part. */
function surplusOf(days: readonly DaySummary[], statement: StatementMoney): StatementMoney {
  const over = (part: MoneyPart): number =>
    days.reduce((sum, day) => sum + day[part], 0) - statement[part];
  const [fare, other, tip] = [over('netFareCents'), over('otherEarningsCents'), over('tipCents')];
  return {
    netFareCents: fare,
    otherEarningsCents: other,
    tipCents: tip,
    totalCents: fare + other + tip,
  };
}

/** What the statement in `lines` pays for earlier weeks, with the week its
 * ledger places that money in; null when it pays for none. */
export function paidLateOf(lines: readonly string[], weekStart: string): PaidLate | null {
  const money = parsePreviousWeeksLines(lines);
  if (money === null) return null;
  const events = lateEventsOf(lines, weekStart);
  const isPlaced = events !== null && events.cents === money.totalCents;
  return { money, earnedWeek: isPlaced ? events.week : null };
}

/** The text lines of the statement pulled for a week beside `capturesDir`;
 * null when that week was not pulled. A statement that is there and cannot
 * be read is refused by its file name: silence would hide a payer. */
async function statementLinesBeside(capturesDir: string, week: string): Promise<string[] | null> {
  const file = path.join(path.dirname(capturesDir), week, STATEMENT_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const statement = CapturedStatementSchema.parse(JSON.parse(text));
    return await extractStatementLines(statement.statementPdfBase64);
  } catch (error) {
    throw new LateMoneyError(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** What the statements of the weeks after `weekStart`, pulled beside it,
 * pay for its trips. */
async function paidForWeek(capturesDir: string, weekStart: string): Promise<LateMoney> {
  const laterWeeks = Array.from({ length: MAX_LATE_WEEKS }, (_, index) =>
    shiftIsoDate(weekStart, (index + 1) * DAYS_PER_WEEK),
  );
  const paid = await Promise.all(
    laterWeeks.map(async (week) => {
      const lines = await statementLinesBeside(capturesDir, week);
      const late = lines === null ? null : paidLateOf(lines, week);
      return late?.earnedWeek === weekStart ? [{ week, money: late.money }] : [];
    }),
  );
  const payers = paid.flat();
  return {
    paidInWeeks: payers.map((payer) => payer.week),
    money: payers.reduce((sum, payer) => addMoney(sum, payer.money), NO_MONEY),
  };
}

/** The late money of a week: what later statements pay for its trips. Null
 * when none does. Refused when they pay anything but exactly what the
 * week's rows hold over its own statement. */
export async function lateMoneyFor(
  capturesDir: string,
  weekStart: string,
  days: readonly DaySummary[],
  statement: StatementMoney,
): Promise<LateMoney | null> {
  const late = await paidForWeek(capturesDir, weekStart);
  if (late.paidInWeeks.length === 0) return null;
  if (!isSameMoney(late.money, surplusOf(days, statement))) {
    throw new LateMoneyError(
      `${paidOnWords(late.paidInWeeks)} ${late.paidInWeeks.length === 1 ? 'pays' : 'pay'} ${moneyWords(late.money)} for this week's trips, ` +
        `but this week's rows do not hold exactly that over its own statement. ` +
        `Pull the week again (capture-week --week ${weekStart}), then ingest-web.`,
    );
  }
  return late;
}

function paidOnWords(weeks: readonly string[]): string {
  return weeks.length === 1
    ? `the statement of the week of ${weeks[0] ?? ''}`
    : `the statements of the weeks of ${weeks.join(', ')}`;
}

/** Whether the store's row for the week the late money was earned in holds
 * it: its total against that week's own statement, pulled beside this one. */
export async function earnedWeekStandingOf(
  capturesDir: string,
  paid: PaidLate,
  storedWeeks: readonly Pick<WeekSummary, 'weekStart' | 'totalCents'>[],
): Promise<EarnedWeekStanding | null> {
  if (paid.earnedWeek === null) return null;
  const stored = storedWeeks.find((week) => week.weekStart === paid.earnedWeek);
  if (stored === undefined) return 'not landed';
  const lines = await statementLinesBeside(capturesDir, paid.earnedWeek);
  if (lines === null) return 'unchecked';
  const overOwn = stored.totalCents - parseStatementLines(lines).totalCents;
  return overOwn >= paid.money.totalCents ? 'holds' : 'lacks';
}

function standingWords(week: string, standing: EarnedWeekStanding): string {
  switch (standing) {
    case 'not landed':
      return 'That week is not in your record yet: ingest it to count this money.';
    case 'holds':
      return `The week of ${week} in your record holds it.`;
    case 'lacks':
      return `The week of ${week} in your record does not hold it: run ingest-web on captures-web/${week} again.`;
    case 'unchecked':
      return `Whether the week of ${week} in your record holds it could not be checked: its capture is not beside this one.`;
  }
}

/** The report's lines on late money: of the week that takes it in, and of
 * the week whose statement paid it. */
export function lateMoneyNotes(
  late: LateMoney | null,
  paid: PaidLate | null,
  standing: EarnedWeekStanding | null,
): string[] {
  const taken =
    late === null
      ? []
      : [
          `Late money: ${moneyWords(late.money).replace(' (', " for this week's trips (")} was paid on ${paidOnWords(late.paidInWeeks)}. It is counted here, in the week earned.`,
        ];
  if (paid === null) return taken;
  const also = `This week's statement also pays ${moneyWords(paid.money)} for trips of`;
  return [
    ...taken,
    paid.earnedWeek === null || standing === null
      ? `${also} earlier weeks. It is not counted here, and this reader could not tell which week it was earned in.`
      : `${also} the week of ${paid.earnedWeek}. It is counted there, in the week earned, not here. ${standingWords(paid.earnedWeek, standing)}`,
  ];
}
