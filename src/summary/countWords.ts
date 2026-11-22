import type { PrintedNumber } from '../agent/numbersInText.js';

// A small count written as a word (his words of 2026-11-22: "the number can
// be written as a word but this is usually for one and two ... we just
// checked it make sure that they are in fact the right number"). The
// summary may say "two days" or "one trip"; the word is then read as the
// number it names and held to a cited fact that counts the same unit. One
// to ten only, an exact map, no fuzzy matching (his test plan of
// 2026-11-22).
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

/** A number word standing as its own word (never the end of a compound
 * like "twenty-one"), then its unit, "worked" allowed between them. */
const COUNT_WORD_PATTERN = new RegExp(
  String.raw`(?<![\p{L}\p{M}-])(${Object.keys(WORD_VALUES).join('|')})\s+(?:worked\s+)?(${UNITS.join('|')})s?(?![\p{L}\p{M}])`,
  'giu',
);

/** A count written as a word: the number it names and the unit after it. */
export interface CountWord extends PrintedNumber {
  /** Singular, as the fact sheet names a count's unit. */
  readonly unit: string;
}

/** Every count the text writes as a word before a unit, in printed order. */
export function countWordsIn(text: string): readonly CountWord[] {
  return [...text.matchAll(COUNT_WORD_PATTERN)].flatMap((match) => {
    const [, word = '', unit = ''] = match;
    const value = WORD_VALUES[word.toLowerCase()];
    return value === undefined ? [] : [{ raw: word, value, decimals: 0, unit: unit.toLowerCase() }];
  });
}
