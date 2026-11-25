import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { formatCentsToDisplayDollars } from '../money.js';
import type { DaySummary } from '../schemas.js';
import { shiftIsoDate } from '../weather/localTime.js';
import { CapturedStatementSchema, STATEMENT_FILE } from './captureWeek.js';
import {
  extractStatementLines,
  parsePreviousWeeksLines,
  type StatementMoney,
} from './statement.js';

// Late-paid money counts in the WEEK EARNED, where the trips are (his pick
// of 2026-11-24). A tip or an adjustment for a trip can be paid a week or
// two after it: the later statement prints it under "Events from previous
// weeks" with a breakdown of its own, and the earlier week's trips then
// hold more than its own statement by exactly that money.
//
// - the later week's own money leaves it out (statement.ts reads the two
//   breakdowns apart);
// - the earlier week takes it in, when a later statement on disk pays
//   exactly what its rows hold over its own statement, part by part
//   (fare, other earnings, tip). Anything short of an exact match is no
//   match, and the reconcile gate refuses the week as before.
//
// The statement does not name the week its late money is for, so the match
// is by amount. Late money for two earlier weeks on one statement matches
// neither, and neither lands: refusing is the safe side.

const DAYS_PER_WEEK = 7;
/** How many weeks on a statement may pay for a week's trips. */
export const MAX_LATE_WEEKS = 5;

/** Late money found for a week, and the week whose statement paid it. */
export interface LateMoney {
  readonly paidInWeek: string;
  readonly money: StatementMoney;
}

type MoneyPart = 'netFareCents' | 'otherEarningsCents' | 'tipCents';
const PARTS: readonly (readonly [MoneyPart, string])[] = [
  ['netFareCents', 'fare'],
  ['otherEarningsCents', 'other earnings'],
  ['tipCents', 'tip'],
];

/** "$11.40 ... (fare $6.40, tip $5.00)": the total and its parts. */
export function lateMoneyWords(money: StatementMoney): { total: string; parts: string } {
  const parts = PARTS.filter(([part]) => money[part] > 0)
    .map(([part, name]) => `${name} $${formatCentsToDisplayDollars(money[part])}`)
    .join(', ');
  return { total: `$${formatCentsToDisplayDollars(money.totalCents)}`, parts };
}

export function addMoney(week: StatementMoney, late: StatementMoney): StatementMoney {
  return {
    netFareCents: week.netFareCents + late.netFareCents,
    otherEarningsCents: week.otherEarningsCents + late.otherEarningsCents,
    tipCents: week.tipCents + late.tipCents,
    totalCents: week.totalCents + late.totalCents,
  };
}

/** What the week's rows hold over its own statement, part by part; null
 * when they hold nothing more, or less in any part (not late money). */
function surplusOf(days: readonly DaySummary[], statement: StatementMoney): StatementMoney | null {
  const over = (part: MoneyPart): number =>
    days.reduce((sum, day) => sum + day[part], 0) - statement[part];
  const [fare, other, tip] = [over('netFareCents'), over('otherEarningsCents'), over('tipCents')];
  if (fare < 0 || other < 0 || tip < 0 || fare + other + tip === 0) return null;
  return {
    netFareCents: fare,
    otherEarningsCents: other,
    tipCents: tip,
    totalCents: fare + other + tip,
  };
}

/** The late money a later week's statement prints, or null: no such week
 * pulled, or a statement that pays for no earlier week. */
async function paidLateIn(weekDir: string): Promise<StatementMoney | null> {
  let text: string;
  try {
    text = await readFile(path.join(weekDir, STATEMENT_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const statement = CapturedStatementSchema.parse(JSON.parse(text));
  return parsePreviousWeeksLines(await extractStatementLines(statement.statementPdfBase64));
}

const isSameMoney = (a: StatementMoney, b: StatementMoney): boolean =>
  PARTS.every(([part]) => a[part] === b[part]);

/** The late money of a week: what its rows hold over its own statement,
 * when a statement of one of the weeks after it, pulled beside it, pays
 * exactly that. Null otherwise. */
export async function lateMoneyFor(
  capturesDir: string,
  weekStart: string,
  days: readonly DaySummary[],
  statement: StatementMoney,
): Promise<LateMoney | null> {
  const surplus = surplusOf(days, statement);
  if (surplus === null) return null;
  const capturesRoot = path.dirname(capturesDir);
  for (let weeksOn = 1; weeksOn <= MAX_LATE_WEEKS; weeksOn += 1) {
    const paidInWeek = shiftIsoDate(weekStart, weeksOn * DAYS_PER_WEEK);
    const paid = await paidLateIn(path.join(capturesRoot, paidInWeek));
    if (paid !== null && isSameMoney(paid, surplus)) return { paidInWeek, money: surplus };
  }
  return null;
}
