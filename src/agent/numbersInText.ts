import type { SqlValue } from './queryDb.js';

// Numbers in an answer (M5 Task 2, D4): every number the model prints must
// be a number the driver can find - in a cell of a cited result (as shown,
// or as cents shown in dollars, at the precision printed) or in the question
// itself. The model proposes the prose; the harness reads the numbers out of
// it and decides. Pure functions, no database. Enforced by the turn loop
// (protocol's checkAnswer) since his ruling of 2026-10-19: as a prompt rule
// alone it held on about half the passes (Q3 counted its own thin rows,
// 33 zones, in two snapshot passes of three), and the eval's check only
// reported the miss after the money was spent.
//
// Vocabulary
// - printed number: one number as it appears in the text, with the decimals
//   it was printed with. "$34.60" is 34.6 at 2 decimals; "about $35" is 35
//   at 0; "6%" is 6 at 0; "-14 min" is -14; "1,234.5" is 1234.5 at 1. A
//   minus counts only at the start of a word ("5-9" is two numbers).
// - exempt span: text that looks like a number but is not a claim about the
//   data: a clock time (8 PM, 8:30 PM, 17:00), an hour window (8-10 PM,
//   between 5 and 9 PM, hours 17-19), a date (2026-06-04, Jun 4, Jun 1-8,
//   June 4, 2026, 6/4, "in 2026"), a query id (q1), an ordinal (3rd).
//   Removed before reading. A bare range with no clock cue ("5-9 runs") is
//   NOT exempt: both ends are claims.
// - cell label: a string cell with digits ("17-20", "6:30 PM") printed
//   verbatim in the answer is the data's own label, not a number the model
//   made up; removed before reading when the cells are known.
// - matches a cell: the cell is within half a unit of the printed precision
//   of the value (34.6 grounds "35", 47 does not ground "48"); a number
//   printed as money or with decimals also matches the cell read as cents
//   shown in dollars (3460 grounds "$35" and "34.60"; a bare count or
//   percentage never reads as dollars, so 620 does not ground "6%"); a
//   percentage also matches a share cell shown in percent (0.0625 grounds
//   "6%") but never a count cell (n_days 6 does not ground "6%").
// - ungrounded number: a printed number of the answer that no numeric cell
//   of a cited result matches and that the question text does not print.
// En, em and figure dashes and the minus sign read as the plain dash, so
// "Jun 1–8" is a date and "−14" is negative.

export interface PrintedNumber {
  readonly raw: string;
  readonly value: number;
  readonly decimals: number;
}

/** AM or PM as a word of its own: "99 amid" and "12 amazing" are not
 * clock times (code review 2026-11-21). */
const MERIDIEM = String.raw`(?:AM|PM|a\.m\.|p\.m\.)(?![a-z])`;
/** A month by its name or its abbreviation, nothing longer: "Maybe 20" is
 * not a date (code review 2026-11-21). */
const MONTH = String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?`;
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?`;
const HOUR = String.raw`\d{1,2}(?::\d{2})?`;
const RANGE_JOINER = String.raw`\s?(?:-|to|and)\s?`;
/** Not inside a money amount, a longer number, or a decimal. */
const NOT_IN_NUMBER = String.raw`(?<![$\d.,])`;

/** The dates that can be nothing else: ISO, and a month-name day or day
 * range (with an optional year). The one exemption a caller keeps when a
 * clock time or an ordinal in its text would be a claim (the weekly
 * summary, summary/brief.ts). */
export const DATE_PATTERNS: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}\b/g,
  new RegExp(
    String.raw`\b${MONTH}\s+${DAY}(?:${RANGE_JOINER}(?:${MONTH}\s+)?${DAY})?(?:,?\s+\d{4})?\b`,
    'g',
  ),
];

/** The exempt spans, each replaced by a space before the numbers are read. */
const EXEMPT_PATTERNS: readonly RegExp[] = [
  ...DATE_PATTERNS,
  // slash dates, a year after a preposition
  new RegExp(String.raw`${NOT_IN_NUMBER}\b\d{1,2}/\d{1,2}(?:/\d{2,4})?\b`, 'g'),
  new RegExp(
    String.raw`\b(?:in|of|since|from|until|through|year)\s+(?:19|20)\d{2}\b(?![.,]?\d)`,
    'gi',
  ),
  // hour windows: 8-10 PM, between 5 and 9 PM, hours 17-19, 17-19 h
  new RegExp(String.raw`\b${HOUR}${RANGE_JOINER}${HOUR}\s?${MERIDIEM}`, 'gi'),
  new RegExp(String.raw`\bhours?\s+${HOUR}${RANGE_JOINER}${HOUR}\b`, 'gi'),
  new RegExp(
    String.raw`${NOT_IN_NUMBER}\b${HOUR}${RANGE_JOINER}${HOUR}\s?(?:h|hr|hrs|hours?)\b`,
    'gi',
  ),
  // clock times: 8 PM, 8:30 PM, 17:00
  new RegExp(String.raw`\b${HOUR}\s?${MERIDIEM}`, 'gi'),
  /\b\d{1,2}:\d{2}\b/g,
  // query ids and ordinals
  /\bq\d+\b/gi,
  /\b\d+(?:st|nd|rd|th)\b/gi,
];

/** A number as printed: a minus only at a word start (or after an opening
 * parenthesis), an optional dollar sign, digits with thousands separators or
 * plain, optional decimals, an optional percent sign. */
const NUMBER_PATTERN =
  /(?<![\w.$])((?<![^\s(])-)?(\$?)(\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(%?)/g;
/** Figure dash, en dash, em dash, minus sign: all read as the plain dash. */
const UNICODE_DASH_PATTERN = /[‒–—−]/g;

const HALF_UNIT_EPSILON = 1e-9;
const CENTS_PER_DOLLAR = 100;
const PERCENT_PER_UNIT = 100;

function withoutExemptSpans(text: string, exemptPatterns: readonly RegExp[]): string {
  const plainDashes = text.replace(UNICODE_DASH_PATTERN, '-');
  return exemptPatterns.reduce((kept, pattern) => kept.replace(pattern, ' '), plainDashes);
}

function decimalsOf(digits: string): number {
  const point = digits.indexOf('.');
  return point === -1 ? 0 : digits.length - point - 1;
}

/** Every number printed in the text, in printed order, exempt spans aside:
 * all of them unless the caller keeps fewer. */
export function numbersInText(
  text: string,
  exemptPatterns: readonly RegExp[] = EXEMPT_PATTERNS,
): readonly PrintedNumber[] {
  return [...withoutExemptSpans(text, exemptPatterns).matchAll(NUMBER_PATTERN)].flatMap((match) => {
    const [raw, sign = '', , digits = ''] = match;
    const value = Number(`${sign}${digits.replaceAll(',', '')}`);
    return Number.isFinite(value) ? [{ raw, value, decimals: decimalsOf(digits) }] : [];
  });
}

/** Within half a unit of the printed precision: the cell rounds to the
 * value, ties either way. */
export function isWithinPrintedPrecision(cell: number, printed: PrintedNumber): boolean {
  const halfUnit = 0.5 * 10 ** -printed.decimals;
  return Math.abs(cell - printed.value) <= halfUnit + HALF_UNIT_EPSILON;
}

export function isPercent(printed: PrintedNumber): boolean {
  return printed.raw.endsWith('%');
}

export function isMoney(printed: PrintedNumber): boolean {
  return printed.raw.includes('$');
}

/** A money figure of nothing: "$0", "$0.00". */
function isZeroMoney(printed: PrintedNumber): boolean {
  return isMoney(printed) && printed.value === 0;
}

/** Only money or a decimal figure may be a cents cell shown in dollars. */
function mayReadAsDollars(printed: PrintedNumber): boolean {
  return !isPercent(printed) && (isMoney(printed) || printed.decimals > 0);
}

/** Whether one cell grounds the printed number: as shown; for money and
 * decimal figures also as cents shown in dollars; for a percentage also as
 * a share shown in percent. All at the printed precision. */
export function matchesCell(printed: PrintedNumber, cell: number): boolean {
  if (!Number.isFinite(cell)) return false;
  if (isWithinPrintedPrecision(cell, printed)) return true;
  if (isPercent(printed)) return isWithinPrintedPrecision(cell * PERCENT_PER_UNIT, printed);
  return mayReadAsDollars(printed) && isWithinPrintedPrecision(cell / CENTS_PER_DOLLAR, printed);
}

/** A string cell that is entirely one number ("48"), never a range or a
 * clock label ("17-20", "6:30 PM"). */
const NUMERIC_STRING_PATTERN = /^-?\d+(?:\.\d+)?$/;

/** The number a cell is: a finite number, or a string that is entirely one
 * number; null for anything else (a label, NULL, infinity). */
export function numericValueOf(cell: SqlValue): number | null {
  if (typeof cell === 'number') return Number.isFinite(cell) ? cell : null;
  if (typeof cell === 'string' && NUMERIC_STRING_PATTERN.test(cell.trim())) return Number(cell);
  return null;
}

function numericCellsOf(cells: readonly SqlValue[]): readonly number[] {
  return cells.flatMap((cell) => {
    const value = numericValueOf(cell);
    return value === null ? [] : [value];
  });
}

/** The string cells with digits that are not themselves numbers: the data's
 * own labels ("17-20", "6:30 PM"), exempt where printed verbatim. */
function labelCellsOf(cells: readonly SqlValue[]): readonly string[] {
  return cells.flatMap((cell) =>
    typeof cell === 'string' && /\d/.test(cell) && !NUMERIC_STRING_PATTERN.test(cell.trim())
      ? [cell]
      : [],
  );
}

function withoutLabels(text: string, labels: readonly string[]): string {
  return labels.reduce((kept, label) => kept.replaceAll(label, ' '), text);
}

/** The spans of the answer that name a rule the system prompt handed the
 * model, each removed before the numbers are read. */
function withoutGivenSpans(text: string, givenSpans: readonly RegExp[]): string {
  return givenSpans.reduce((kept, span) => kept.replaceAll(span, ' '), text);
}

/** The numbers the answer claims about the data: every number it prints
 * once the cited results' own labels ("17-20", "6:30 PM") and the rule
 * constants the prompt hands the model (`givenSpans`) are set aside. The
 * one reading of the answer text that every check shares, so a number
 * that grounds nothing and a number that marks a row as used are found
 * the same way. */
export function claimedNumbers(
  answerText: string,
  cells: readonly SqlValue[],
  givenSpans: readonly RegExp[] = [],
): readonly PrintedNumber[] {
  const labels = labelCellsOf(cells);
  return numbersInText(withoutGivenSpans(withoutLabels(answerText, labels), givenSpans));
}

/** The printed numbers of the answer that neither the question prints nor
 * any numeric cell of the cited results matches, in printed order. A
 * percentage is never grounded by a count cell (n, n_days): "6%" over six
 * days is a derived figure, not the count. `givenSpans` are the rule
 * constants the system prompt hands the model, bound to their unit (the
 * wait rule's "60 minutes"): naming a rule is not a claim about the data,
 * while the bare value is ($60 an hour is still a figure to ground).
 * `moneyCells` are the value cells of money columns, the only ones that
 * ground "$0"; every cell when the caller does not tell them apart. */
export function ungroundedNumbers(
  answerText: string,
  questionText: string,
  cells: readonly SqlValue[],
  countCells: readonly SqlValue[] = [],
  givenSpans: readonly RegExp[] = [],
  moneyCells: readonly SqlValue[] = cells,
): readonly PrintedNumber[] {
  const questionValues = new Set(numbersInText(questionText).map((number) => number.value));
  const valueCells = numericCellsOf(cells);
  const allCells = [...valueCells, ...numericCellsOf(countCells)];
  const moneyValues = numericCellsOf(moneyCells);
  const claimed = claimedNumbers(answerText, [...cells, ...countCells], givenSpans);
  return claimed.filter((printed) => {
    // A count never grounds a share, nor money: a count of 1 read as one
    // cent would ground "$0" on nearly every answer. And "$0" itself is
    // grounded only by a zero of a money column: a zero median wait is not
    // "$0 in money terms" (Q18 of the phase 4 run).
    const grounding = isZeroMoney(printed)
      ? moneyValues
      : isPercent(printed) || isMoney(printed)
        ? valueCells
        : allCells;
    return (
      !questionValues.has(printed.value) && !grounding.some((cell) => matchesCell(printed, cell))
    );
  });
}
