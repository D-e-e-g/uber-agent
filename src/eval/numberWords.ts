import { stripControlCharacters } from '../agent/protocol.js';

// Number words in an answer (his decision of 2026-11-15, option B: count
// only, no gate). The numbers check (agent/numbersInText.ts) reads digits,
// so a count written as a word ("Two of those days") is never held to a
// cited cell. The eval reports every number word of the answer text and
// leaves it there: no check fails on it, no reply is sent back for it, no
// answer changes. The day a word count is wrong, the refusing gate is
// turned on; until then his eye is the judge.
//
// Every hit is listed, "one" included, with no guess at whether it is a
// count: telling "one Monday" from "before this one ends" means reading
// English, so each hit carries the words around it and he reads it on the
// line. The vocabulary is the cardinal words below; a hyphenated compound
// ("twenty-one") is one hit, a spaced one ("two hundred") is two. Ordinals
// (second, tenth) and quantifiers (both, none, twice, half) are not listed.
//
// The answer is model text, so what reaches the line is bounded: control
// characters dropped, every word of a context cut at a fixed length with
// the hit kept in view, and only the first hits listed (the count is of
// them all).

const NUMBER_WORDS: readonly string[] = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
  'hundred',
  'thousand',
  'million',
];

const ANY_NUMBER_WORD = `(?:${NUMBER_WORDS.join('|')})`;
/** The hyphens that join a compound: the plain one, and the hyphen and
 * non-breaking hyphen a model may print in its place. */
const HYPHEN = String.raw`[-\u2010\u2011]`;
/** A letter or a mark that sits on one, so an accented neighbour counts. */
const LETTER = String.raw`[\p{L}\p{M}]`;
/** A number word, or number words joined by hyphens, standing as its own
 * word: never inside a longer one ("none", "anyone", "tenth"). */
const NUMBER_WORD_PATTERN = new RegExp(
  String.raw`(?<!${LETTER})${ANY_NUMBER_WORD}(?:${HYPHEN}${ANY_NUMBER_WORD})*(?!${LETTER})`,
  'giu',
);

/** Words shown on each side of a hit. */
const CONTEXT_WORDS = 3;
/** The most characters of any one word printed: a neighbour, or the hit. */
const MAX_WORD_LENGTH = 24;
/** The most characters printed of what a hit's own word holds on each
 * side of the hit ("(one)", a runaway word ending in a number word). */
const MAX_AFFIX_LENGTH = 12;
/** The most hits one question's line lists; the count is of them all. */
const MAX_LISTED_HITS = 20;
const ELLIPSIS = '...';

const REPORT_ONLY = 'reported, never checked';
const QUESTION_LINE_PREFIX = `Number words (${REPORT_ONLY}):`;

export interface NumberWordHit {
  /** The word as the answer wrote it ("Two", "twenty-one"). */
  readonly word: string;
  /** The hit with the words around it, on one line. */
  readonly context: string;
}

/** The first `max` characters, an ellipsis after them when any were cut. */
function headOf(text: string, max: number): string {
  const characters = [...text];
  return characters.length > max ? `${characters.slice(0, max).join('')}${ELLIPSIS}` : text;
}

/** The last `max` characters, an ellipsis before them when any were cut. */
function tailOf(text: string, max: number): string {
  const characters = [...text];
  return characters.length > max ? `${ELLIPSIS}${characters.slice(-max).join('')}` : text;
}

/** The answer as its words: split on whitespace (line breaks included, so
 * a context is always one line), control characters dropped. */
function wordsOf(text: string): readonly string[] {
  return text
    .split(/\s+/)
    .map((word) => stripControlCharacters(word))
    .filter((word) => word !== '');
}

/** Every number word of the text, in printed order, each with the words
 * around it. */
export function numberWordsIn(text: string): readonly NumberWordHit[] {
  const words = wordsOf(text);
  return words.flatMap((word, index) => {
    const before = words.slice(Math.max(0, index - CONTEXT_WORDS), index);
    const after = words.slice(index + 1, index + 1 + CONTEXT_WORDS);
    return [...word.matchAll(NUMBER_WORD_PATTERN)].map((match): NumberWordHit => {
      const hit = headOf(match[0], MAX_WORD_LENGTH);
      const own = [
        tailOf(word.slice(0, match.index), MAX_AFFIX_LENGTH),
        hit,
        headOf(word.slice(match.index + match[0].length), MAX_AFFIX_LENGTH),
      ].join('');
      const neighbours = (side: readonly string[]): readonly string[] =>
        side.map((neighbour) => headOf(neighbour, MAX_WORD_LENGTH));
      return { word: hit, context: [...neighbours(before), own, ...neighbours(after)].join(' ') };
    });
  });
}

/** One answered question's report line: the count of every hit and the
 * first of them listed, or none. One line that begins with the renderer's
 * own words, so nothing the model wrote in a context can pass for the
 * transcript's structure. */
export function numberWordsLineOf(answerText: string): string {
  const hits = numberWordsIn(answerText);
  if (hits.length === 0) return `${QUESTION_LINE_PREFIX} none`;
  const listed = hits.slice(0, MAX_LISTED_HITS).map((hit) => `"${hit.word}" in "${hit.context}"`);
  const unlisted = hits.length - listed.length;
  const more = unlisted === 0 ? [] : [`and ${String(unlisted)} more`];
  return `${QUESTION_LINE_PREFIX} ${String(hits.length)} - ${[...listed, ...more].join('; ')}`;
}

/** The run's header line: the hits over every answer text, and how many of
 * the answers carry one, so the count can be watched run over run. */
export function numberWordsTallyLineOf(answerTexts: readonly string[]): string {
  const counts = answerTexts.map((text) => numberWordsIn(text).length);
  const total = counts.reduce((sum, count) => sum + count, 0);
  const carrying = counts.filter((count) => count > 0).length;
  return `Number words: ${String(total)} in ${String(carrying)} of ${String(answerTexts.length)} answers (${REPORT_ONLY})`;
}
