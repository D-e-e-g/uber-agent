import { createRequire } from 'node:module';
import path from 'node:path';
import { errorMessageOf } from '../errors.js';
import { formatCentsToDisplayDollars, parseDollarsToCents } from '../money.js';
import { weekdayOf } from '../pipeline/assemble.js';
import {
  DaySummarySchema,
  WeekSummarySchema,
  type DaySummary,
  type WeekSummary,
} from '../schemas.js';
import type { DayMinutes } from '../store/minutes.js';
import type { NormalizedOtherEarning, NormalizedRun } from './normalize.js';

// The weekly statement -> the week's money, and the day rows the web path
// derives. Uber serves the statement as a PDF (base64 inside getStatementPDF;
// Task 4 found getStatementNeptune unusable), so its text is read with
// pdfjs-dist and the anchor lines of "Breakdown of Your earnings" give the
// week's net fare, other earnings, tip and total - Uber's own figures, the
// independent side of the reconcile gate on this path. A week with a paid
// Quest prints one more group, Promotion, outside Other earnings; the store
// has one column for pay that is neither fare nor tip, so the two are added
// (the feed agrees: a Quest's pay arrives as a MISC row). Day money is
// DERIVED from the normalized rows (day_total, day_tips, day_net_fare are
// consistent by construction, so the day checksums cannot fail here); the
// gate's real check is week_* money against the statement, and the ingest
// report says so in one line. Day minutes are the driver's typed Online /
// Active minutes (D7); week minutes are their sum.

export class StatementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StatementError';
  }
}

export interface StatementMoney {
  netFareCents: number;
  otherEarningsCents: number;
  tipCents: number;
  totalCents: number;
}

// --- text lines ---

/** pdfjs renders this statement's clock colon as NUL ("4\u000000 AM"). */
const PDF_COLON = '\u0000';

/** One text row as the parser reads it: colon restored, one space between words. */
export function normalizeStatementLine(line: string): string {
  return line.replaceAll(PDF_COLON, ':').replace(/\s+/g, ' ').trim();
}

/** A money token as the statement prints it: "$946.60", "-$7.46", "$1,150.88". */
export const AMOUNT_TOKEN = String.raw`-?\$(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}`;
const AMOUNT_LINE_PATTERN = new RegExp(`^(.+) (${AMOUNT_TOKEN})$`);
const AMOUNT_INSIDE_LABEL_PATTERN = new RegExp(AMOUNT_TOKEN);

interface AmountLine {
  label: string;
  amount: string;
}

/** A `<label> $<amount>` line, or null for any other text. A line holding
 * two amounts is a table row (the Transactions ledger prints date, label,
 * amount and balance on one baseline) and is not an anchor - unless it
 * STARTS with an anchor label, which means the breakdown itself was joined
 * with another column: refuse that, never degrade the agreement check. */
function amountLineOf(line: string): AmountLine | null {
  const match = AMOUNT_LINE_PATTERN.exec(line);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  if (AMOUNT_INSIDE_LABEL_PATTERN.test(match[1])) {
    if (ANCHOR_LINE_START_PATTERN.test(line)) {
      throw new StatementError(
        `statement anchor line holds two amounts, a layout this reader does not know: ${JSON.stringify(line)}`,
      );
    }
    return null;
  }
  return { label: match[1], amount: match[2] };
}

const FARE_LABEL = 'Fare';
/** Printed only in a week with a paid Quest, between Fare and Other earnings. */
const PROMOTION_LABEL = 'Promotion';
const OTHER_EARNINGS_LABEL = 'Other earnings';
const TIP_LABEL = 'Tip';
const TOTAL_LABEL = 'Your earnings';
const ANCHOR_LABELS = [FARE_LABEL, PROMOTION_LABEL, OTHER_EARNINGS_LABEL, TIP_LABEL, TOTAL_LABEL];
const ANCHOR_LINE_START_PATTERN = new RegExp(`^(?:${ANCHOR_LABELS.join('|')}) ${AMOUNT_TOKEN}`);

/** The amounts printed under exactly `label`, in order. */
function amountsUnder(lines: readonly AmountLine[], label: string): string[] {
  return lines.filter((line) => line.label === label).map((line) => line.amount);
}

function nonNegativeCents(label: string, amount: string): number {
  if (amount.startsWith('-')) {
    throw new StatementError(`statement "${label}" is negative: ${amount}`);
  }
  return parseDollarsToCents(amount);
}

/** The first line under `label`, or null when the statement prints none:
 * the breakdown prints a group total before its sub-lines (`Fare $946.60`,
 * then `Fare $19.62` for the fare portion). */
function optionalAnchorCents(lines: readonly AmountLine[], label: string): number | null {
  const [first] = amountsUnder(lines, label);
  return first === undefined ? null : nonNegativeCents(label, first);
}

/** The first line under a label every statement prints. */
function firstAnchorCents(lines: readonly AmountLine[], label: string): number {
  const cents = optionalAnchorCents(lines, label);
  if (cents === null) {
    throw new StatementError(`statement is missing its "${label}" line`);
  }
  return cents;
}

/** A label printed on more than one page (`Your earnings` on the summary
 * page and again in the breakdown): every copy must agree. */
function agreeingAnchorCents(lines: readonly AmountLine[], label: string): number {
  const amounts = amountsUnder(lines, label);
  const [first] = amounts;
  if (first === undefined) {
    throw new StatementError(`statement is missing its "${label}" line`);
  }
  const disagreeing = amounts.find((amount) => amount !== first);
  if (disagreeing !== undefined) {
    throw new StatementError(
      `statement prints "${label}" with different amounts, ${first} and ${disagreeing}`,
    );
  }
  return nonNegativeCents(label, first);
}

/** The section a statement prints when it also pays for trips of earlier
 * weeks (a tip or an adjustment added after the week closed): a breakdown
 * of its own, ending on a second "Your earnings". */
const PREVIOUS_WEEKS_HEADING = 'Breakdown of Your earnings (from previous weeks)';
/** The summary page's line for the same money. */
const PREVIOUS_WEEKS_SUMMARY_LABEL = 'Events from previous weeks';

interface StatementSections {
  /** Every line but the previous-weeks breakdown. */
  own: readonly string[];
  /** The previous-weeks breakdown, heading to total; null when not printed. */
  previousWeeks: readonly string[] | null;
}

/** The statement's lines with the previous-weeks breakdown set apart, so
 * the week's own money never reads a line of it. */
function sectionsOf(lines: readonly string[]): StatementSections {
  const normalized = lines.map(normalizeStatementLine);
  const start = normalized.indexOf(PREVIOUS_WEEKS_HEADING);
  if (start === -1) return { own: normalized, previousWeeks: null };
  const length = normalized.slice(start).findIndex((line) => line.startsWith(`${TOTAL_LABEL} `));
  if (length === -1) {
    throw new StatementError(
      `statement breakdown from previous weeks has no "${TOTAL_LABEL}" line`,
    );
  }
  const end = start + length + 1;
  return {
    own: [...normalized.slice(0, start), ...normalized.slice(end)],
    previousWeeks: normalized.slice(start, end),
  };
}

function amountLinesOf(lines: readonly string[]): AmountLine[] {
  return lines.map(amountLineOf).filter((line): line is AmountLine => line !== null);
}

/** One breakdown's money: its parts as printed, summed against its Your
 * earnings. A part named in `required` is refused when missing; any other
 * reads as none (a week with no other earnings, or no tips, prints no such
 * line), and an amount this reader missed still fails the sum. */
function breakdownMoneyOf(
  amountLines: readonly AmountLine[],
  required: readonly string[],
  of: string,
): StatementMoney {
  const part = (label: string): number | null =>
    required.includes(label)
      ? firstAnchorCents(amountLines, label)
      : optionalAnchorCents(amountLines, label);
  const netFareCents = part(FARE_LABEL);
  const promotionCents = part(PROMOTION_LABEL);
  const printedOtherCents = part(OTHER_EARNINGS_LABEL);
  const tipCents = part(TIP_LABEL);
  const totalCents = agreeingAnchorCents(amountLines, TOTAL_LABEL);
  // Each part as the statement prints it, so a refusal quotes Uber's lines.
  const printedParts = [
    { label: FARE_LABEL, cents: netFareCents },
    { label: PROMOTION_LABEL, cents: promotionCents },
    { label: OTHER_EARNINGS_LABEL, cents: printedOtherCents },
    { label: TIP_LABEL, cents: tipCents },
  ].flatMap(({ label, cents }) => (cents === null ? [] : [{ label, cents }]));
  const partsCents = printedParts.reduce((sum, { cents }) => sum + cents, 0);
  if (partsCents !== totalCents) {
    const printed = printedParts
      .map(({ label, cents }) => `${label} $${formatCentsToDisplayDollars(cents)}`)
      .join(' + ');
    throw new StatementError(
      `statement breakdown${of} does not sum: ${printed} = $${formatCentsToDisplayDollars(partsCents)}, ` +
        `but Your earnings is $${formatCentsToDisplayDollars(totalCents)}`,
    );
  }
  return {
    netFareCents: netFareCents ?? 0,
    otherEarningsCents: (printedOtherCents ?? 0) + (promotionCents ?? 0),
    tipCents: tipCents ?? 0,
    totalCents,
  };
}

/** The week's own money from the statement's text lines (every page, in
 * order): what it earned that week, without anything the statement also
 * pays for earlier weeks. */
export function parseStatementLines(lines: readonly string[]): StatementMoney {
  return breakdownMoneyOf(amountLinesOf(sectionsOf(lines).own), [FARE_LABEL], '');
}

/** The money the statement pays for trips of earlier weeks, part by part;
 * null when it pays none. Late money counts in the week earned (his pick
 * of 2026-11-24), so the week's own money (parseStatementLines) leaves it
 * out. The summary page's line must agree with the breakdown. */
export function parsePreviousWeeksLines(lines: readonly string[]): StatementMoney | null {
  const { own, previousWeeks } = sectionsOf(lines);
  const summaryCents = optionalAnchorCents(amountLinesOf(own), PREVIOUS_WEEKS_SUMMARY_LABEL);
  const said = `statement says $${formatCentsToDisplayDollars(summaryCents ?? 0)} of events from previous weeks`;
  if (previousWeeks === null) {
    if (summaryCents !== null && summaryCents > 0) {
      throw new StatementError(`${said}, but prints no breakdown of them`);
    }
    return null;
  }
  const money = breakdownMoneyOf(amountLinesOf(previousWeeks), [], ' from previous weeks');
  if (summaryCents !== null && summaryCents !== money.totalCents) {
    throw new StatementError(
      `${said}, but their breakdown sums to $${formatCentsToDisplayDollars(money.totalCents)}`,
    );
  }
  return money;
}

// --- the PDF text layer ---

/** pdfjs text items are positioned glyph runs; a visual row is the items
 * whose baselines sit within this many points of each other (the gap
 * between two rows of 11 pt text is about 20 pt). */
const ROW_GAP_PT = 2;

interface PositionedText {
  text: string;
  x: number;
  y: number;
}

/** Items grouped into rows top to bottom (PDF y grows upward): a new row
 * starts where the baseline drops by more than ROW_GAP_PT; within a row the
 * items read left to right, joined by one space. */
function rowsOf(items: readonly PositionedText[]): string[] {
  const byBaseline = [...items].sort((a, b) => b.y - a.y);
  const rows = byBaseline.reduce<PositionedText[][]>((grouped, item) => {
    const current = grouped[grouped.length - 1];
    const previous = current?.[current.length - 1];
    if (current === undefined || previous === undefined || previous.y - item.y > ROW_GAP_PT) {
      return [...grouped, [item]];
    }
    return [...grouped.slice(0, -1), [...current, item]];
  }, []);
  return rows
    .map((row) =>
      normalizeStatementLine(
        [...row]
          .sort((a, b) => a.x - b.x)
          .map((item) => item.text)
          .join(' '),
      ),
    )
    .filter((line) => line !== '');
}

const require = createRequire(import.meta.url);
/** pdfjs's bundled standard-14 font files (Helvetica here), resolved from
 * its own package so no download is ever attempted. pdfjs wants a plain
 * path ending in "/" (it concatenates the file name and reads it). */
const STANDARD_FONTS_DIR = `${path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts')}/`;
/** pdfjs's VerbosityLevel.ERRORS: no warnings on stderr during a pull. */
const PDFJS_VERBOSITY_ERRORS = 0;

type PdfjsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

async function loadPdfjs(): Promise<PdfjsModule> {
  return import('pdfjs-dist/legacy/build/pdf.mjs');
}

/** Every page's text rows, in reading order, normalized, empty rows dropped.
 * The PDF is parsed in-process (Node has no worker thread here; the fonts
 * come from pdfjs's own directory, never the network). */
export async function extractStatementLines(pdfBase64: string): Promise<string[]> {
  const pdfjs = await loadPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(Buffer.from(pdfBase64, 'base64')),
    standardFontDataUrl: STANDARD_FONTS_DIR,
    verbosity: PDFJS_VERBOSITY_ERRORS,
  });
  try {
    const document = await loadingTask.promise;
    const lines: string[] = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      // Marked-content markers carry no text; only TextItems have `str`.
      const items = content.items.flatMap((item): PositionedText[] =>
        'str' in item
          ? [{ text: item.str, x: Number(item.transform[4]), y: Number(item.transform[5]) }]
          : [],
      );
      lines.push(...rowsOf(items));
    }
    return lines;
  } catch (error: unknown) {
    throw new StatementError(`the statement PDF could not be read: ${errorMessageOf(error)}`);
  } finally {
    // A refusal above must survive a failing teardown.
    await loadingTask.destroy().catch(() => undefined);
  }
}

// --- the week's rows ---

export interface DeriveWeekInput {
  weekStart: string;
  weekEnd: string;
  runs: readonly NormalizedRun[];
  otherEarnings: readonly NormalizedOtherEarning[];
  statement: StatementMoney;
  /** The driver's typed Online / Active minutes by earnings date (D7). */
  dayMinutes: ReadonlyMap<string, DayMinutes>;
}

export interface DerivedWeek {
  days: readonly DaySummary[];
  week: WeekSummary;
}

function sumBy<T>(items: readonly T[], pick: (item: T) => number): number {
  return items.reduce((total, item) => total + pick(item), 0);
}

function workedDates(input: DeriveWeekInput): string[] {
  return [
    ...new Set([
      ...input.runs.map((run) => run.earningsDate),
      ...input.otherEarnings.map((earning) => earning.date),
    ]),
  ].sort();
}

function toDaySummary(
  date: string,
  input: DeriveWeekInput,
  minutes: DayMinutes | undefined,
): DaySummary {
  const runs = input.runs.filter((run) => run.earningsDate === date);
  const earnings = input.otherEarnings.filter((earning) => earning.date === date);
  const runTotalCents = sumBy(runs, (run) => run.totalCents);
  const tipCents = sumBy(runs, (run) => run.tipCents);
  // A run's own other earnings (an adjustment on its trip card) are inside
  // its total; the statement files them under other earnings, not fare.
  const runOtherCents = sumBy(runs, (run) => run.otherEarningsCents);
  const otherEarningsCents = sumBy(earnings, (earning) => earning.amountCents) + runOtherCents;
  return DaySummarySchema.parse({
    date,
    dayOfWeek: weekdayOf(date),
    onlineMin: minutes?.onlineMin ?? null,
    activeMin: minutes?.activeMin ?? null,
    uberTripCount: sumBy(runs, (run) => run.tripsInRun),
    completedRuns: runs.filter((run) => run.status === 'completed').length,
    netFareCents: runTotalCents - tipCents - runOtherCents,
    otherEarningsCents,
    tipCents,
    totalCents: runTotalCents + otherEarningsCents - runOtherCents,
  });
}

/** A week's minutes: the sum of its days', or unknown when any day's are.
 * A sum of the days he did type would read as a shorter week than he drove. */
function weekMinutesOf(
  days: readonly DaySummary[],
  pick: (day: DaySummary) => number | null,
): number | null {
  const minutes = days.map(pick);
  return minutes.some((value) => value === null) ? null : sumBy(minutes, (value) => value ?? 0);
}

/** The day rows (money derived from the rows, minutes typed) and the week
 * row (money from the statement, minutes and counts summed from the days).
 * A worked day he typed no minutes for lands with its minutes unknown (his
 * word of 2026-11-24): it keeps its pay and trips, and never reads as 0. */
export function deriveWeek(input: DeriveWeekInput): DerivedWeek {
  const days = workedDates(input).map((date) =>
    toDaySummary(date, input, input.dayMinutes.get(date)),
  );
  const week = WeekSummarySchema.parse({
    weekStart: input.weekStart,
    weekEnd: input.weekEnd,
    onlineMin: weekMinutesOf(days, (day) => day.onlineMin),
    activeMin: weekMinutesOf(days, (day) => day.activeMin),
    uberTripCount: sumBy(days, (day) => day.uberTripCount),
    points: sumBy(input.runs, (run) => run.points),
    ...input.statement,
  });
  return { days, week };
}
