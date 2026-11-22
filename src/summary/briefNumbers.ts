import {
  DATE_PATTERNS,
  isMoney,
  isPercent,
  isWithinPrintedPrecision,
  numbersInText,
  type PrintedNumber,
} from '../agent/numbersInText.js';
import { stripControlCharacters } from '../agent/protocol.js';
import { countWordsIn, plainNumbersIn, type PlainNumber } from './countWords.js';
import type { Fact, FactKind, FactSheet } from './factSheet.js';
import { withoutNames } from './groupNames.js';
import { PLACE_UNIT } from './sheetDrafts.js';

// The number checks of a plain summary (brief.ts): every number an answer
// prints is the value of a fact it cites, of its own kind and unit, money
// to the cent, and a percent comes with the two figures it compares.

const CENTS_PER_DOLLAR = 100;
const CENT_DECIMALS = 2;

/** An answer as the checks read it: which of his items, and its text. */
export interface AnswerText {
  readonly item: string;
  readonly text: string;
}

function kindOf(printed: PrintedNumber): FactKind {
  if (isMoney(printed)) return 'money';
  return isPercent(printed) ? 'percent' : 'count';
}

/** A number the text states; a count right before its unit ("5 trips",
 * "two days") also carries that unit. */
export type Printed = PrintedNumber & { readonly unit?: string };

/** The cited fact of the number's own kind that holds it, at the precision
 * printed: money as dollars of the fact's cents, a percent and a count as
 * shown; a count with a unit after it only by a fact that counts that
 * unit. Undefined when none does. */
function holderOf(printed: Printed, cited: readonly Fact[]): Fact | undefined {
  const kind = kindOf(printed);
  return cited.find(
    (fact) =>
      fact.kind === kind &&
      // A place is held only by a number printed as a place ("4th").
      (printed.unit === undefined ? fact.unit !== PLACE_UNIT : fact.unit === printed.unit) &&
      isWithinPrintedPrecision(
        kind === 'money' ? fact.value / CENTS_PER_DOLLAR : fact.value,
        printed,
      ),
  );
}

/** The text with every group name that holds digits set aside: a name
 * printed whole is a name ("morning (4-10)"), longest first so one name
 * inside another is not cut in two. */
function withoutGroupNames(text: string, sheet: FactSheet): string {
  return sheet.groups
    .map((group) => group.name)
    .filter((name) => /\d/.test(name))
    .sort((a, b) => b.length - a.length)
    .reduce((kept, name) => kept.replaceAll(name, ' '), text);
}

interface UnitBinding {
  readonly read: readonly Printed[];
  /** The plain numbers of the text not yet reached. */
  readonly left: readonly PlainNumber[];
}

/** The numbers, each plain one carrying the unit that follows it in the
 * text. Both lists are in printed order, so each number is the next plain
 * number of its own digits; one the reader set aside (a date) is passed
 * over. */
function withUnits(
  numbers: readonly PrintedNumber[],
  plain: readonly PlainNumber[],
): readonly Printed[] {
  return numbers.reduce<UnitBinding>(
    (binding, number) => {
      const index =
        kindOf(number) === 'count'
          ? binding.left.findIndex((candidate) => candidate.raw === number.raw)
          : -1;
      if (index === -1) return { ...binding, read: [...binding.read, number] };
      const unit = binding.left[index]?.unit ?? null;
      return {
        read: [...binding.read, unit === null ? number : { ...number, unit }],
        left: binding.left.slice(index + 1),
      };
    },
    { read: [], left: plain },
  ).read;
}

/** The numbers the text states: every digit figure, and every small count
 * written as a word before its unit (countWords.ts). A unit is read with
 * the group names taken out, so "two Courier trips" counts trips. */
export function printedNumbersOf(answer: AnswerText, sheet: FactSheet): readonly Printed[] {
  const text = withoutGroupNames(stripControlCharacters(answer.text), sheet);
  const unnamed = withoutNames(
    text,
    sheet.groups.map((group) => group.saidAs),
  );
  return [
    ...withUnits(numbersInText(text, DATE_PATTERNS), plainNumbersIn(unnamed)),
    ...countWordsIn(unnamed),
  ];
}

export function numberProblems(
  answer: AnswerText,
  cited: readonly Fact[],
  printed: readonly Printed[],
): string[] {
  return printed.flatMap((number) => {
    const holder = holderOf(number, cited);
    if (holder === undefined) {
      return [
        `"${answer.item}" prints ${number.raw}, which is not the value of a fact of that kind it cites: cite the fact it comes from, or leave the number out`,
      ];
    }
    // His note 1 on PR 15: "I'd rather just show $21.47 an hour".
    return isMoney(number) && number.decimals !== CENT_DECIMALS
      ? [
          `"${answer.item}" prints ${number.raw}: print money to the cent, as the sheet shows it (${holder.shown})`,
        ]
      : [];
  });
}

/** Whether the text prints the fact's own value. */
export function isPrinted(fact: Fact, printed: readonly Printed[]): boolean {
  return printed.some((number) => holderOf(number, [fact]) !== undefined);
}

/** His note 4 on PR 15: a percent alone says little ("what is the usual
 * ... and then what was I paid this week"). An answer that prints a gap's
 * percent must cite and print the two figures the gap compares. */
export function basisProblems(
  answer: AnswerText,
  cited: readonly Fact[],
  printed: readonly Printed[],
  sheet: FactSheet,
): string[] {
  return cited
    .filter((gap) => gap.basis.length > 0 && isPrinted(gap, printed))
    .flatMap((gap) => {
      const basis = sheet.facts.filter((fact) => gap.basis.includes(fact.id));
      const isShown = basis.every((fact) => cited.includes(fact) && isPrinted(fact, printed));
      return isShown
        ? []
        : [
            `"${answer.item}" prints the ${gap.shown} of ${gap.id} without the two figures it compares: print and cite ${basis.map((fact) => `${fact.id} (${fact.shown})`).join(' and ')}`,
          ];
    });
}
