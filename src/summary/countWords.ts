import type { PrintedNumber } from '../agent/numbersInText.js';
import { PLACE_UNIT } from './sheetDrafts.js';

// A small count written as a word (his words of 2026-11-22: "the number can
// be written as a word but this is usually for one and two ... we just
// checked it make sure that they are in fact the right number"). The
// summary may say "two days" or "one trip"; the word is then read as the
// number it names and held to a cited fact that counts the same unit. One
// to ten only, an exact map, no fuzzy matching (his test plan of
// 2026-11-22). A digit right before a unit ("5 trips") is bound to that unit the
// same way, so five days cannot stand in for five trips either way it is
// written.
//
// Only a word with a unit right after it is read: "two days" is a figure,
// "the two that held up" and "this one" are prose, and telling those apart
// any further means reading English. A word with no unit, and a count
// past ten written out ("eleven trips"), are left to his read, listed by
// the number-words line of a paid run (eval/numberWords.ts).

const WORD_VALUES: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

/** The units the fact sheet counts in (factSheet.ts), singular or plural. */
const UNITS = ['trip', 'day', 'week', 'hour', 'minute'];

const LETTER = String.raw`[\p{L}\p{M}]`;
/** The unit after a count, "worked" allowed between them. */
const UNIT_TAIL = String.raw`\s+(?:worked\s+)?(${UNITS.join('|')})s?(?!${LETTER})`;

/** A number word standing as its own word (never the end of a compound
 * like "twenty-one"), then its unit. */
const COUNT_WORD_PATTERN = new RegExp(
  String.raw`(?<!${LETTER}|-)(${Object.keys(WORD_VALUES).join('|')})${UNIT_TAIL}`,
  'giu',
);

/** A place in a ranking as it is printed: "4th". */
const ORDINAL_TAIL = String.raw`(?:st|nd|rd|th)(?!${LETTER})`;

/** A plain number (no dollar sign, no percent), then, when it has one, its
 * unit or the ending of an ordinal: a place. */
const PLAIN_NUMBER_PATTERN = new RegExp(
  String.raw`(?<![\w$.,-])(\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![\d%])(?:${ORDINAL_TAIL}|${UNIT_TAIL})?`,
  'giu',
);

/** A count with the unit after it. */
export interface UnitCount {
  /** The count as written: the word, or the digits. */
  readonly raw: string;
  /** Singular, as the fact sheet names a count's unit. */
  readonly unit: string;
}

/** A count written as a word: the number it names and the unit after it. */
export type CountWord = PrintedNumber & UnitCount;

/** Every count the text writes as a word before a unit, in printed order. */
export function countWordsIn(text: string): readonly CountWord[] {
  return [...text.matchAll(COUNT_WORD_PATTERN)].flatMap((match) => {
    const [, word = '', unit = ''] = match;
    const value = WORD_VALUES[word.toLowerCase()];
    return value === undefined ? [] : [{ raw: word, value, decimals: 0, unit: unit.toLowerCase() }];
  });
}

/** A plain number as printed, with the unit after it when it has one. */
export interface PlainNumber {
  /** The digits as written. */
  readonly raw: string;
  /** Singular, as the fact sheet names a count's unit; null when no unit
   * follows the number. */
  readonly unit: string | null;
}

/** Every plain number the text prints, in printed order, each with the
 * unit right after it: "5 trips" counts trips, so it is held by a fact
 * that does; an ordinal ("4th") counts places (sheetDrafts.ts PLACE_UNIT). */
export function plainNumbersIn(text: string): readonly PlainNumber[] {
  return [...text.matchAll(PLAIN_NUMBER_PATTERN)].map((match) => {
    const [whole, raw = '', unit] = match;
    if (unit !== undefined) return { raw, unit: unit.toLowerCase() };
    return { raw, unit: whole.length > raw.length ? PLACE_UNIT : null };
  });
}
