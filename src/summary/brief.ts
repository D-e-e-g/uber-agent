import { z } from 'zod';
import { boundedModelText, stripControlCharacters, toolInputSchemaOf } from '../agent/protocol.js';
import type { ToolSpec } from '../llm/adapter.js';
import { describeZodIssues } from '../schemas.js';
import { basisProblems, numberProblems, printedNumbersOf } from './briefNumbers.js';
import { groupsNamedIn, nameProblems, weekPictureProblems } from './briefWeek.js';
import type { Fact, FactSheet, SheetGroup } from './factSheet.js';

// The plain-English weekly summary as the model hands it over, and the
// checks that hold it (M6 PR 2, his choices of 2026-11-21: the model words
// the summary and picks what is worth saying; a checker holds its numbers,
// "exactly how we tested the 20 questions"). The model proposes, the code
// decides: a reply that fails a check is never printed.
//
// Vocabulary
// - item: one of his six questions of 2026-11-15, answered once each.
// - answer: an item's text with the ids of the facts it rests on and, for
//   every gap it cites, the direction it states.
// - the numbers check: every number in an answer's text is the value of a
//   fact that answer cites, and of a fact of its own kind: a figure printed
//   with a dollar sign is held to a money fact (its cents shown in dollars),
//   a percent to a gap in percent, a bare number to a count (trips, days,
//   minutes, hours, weeks). A percent and a count at the precision printed;
//   money to the cent, as the sheet shows it (his note 1 on PR 15,
//   2026-11-22: "I'd rather just show $21.47 an hour"). A small count
//   written as a word before its unit ("two days") is read as the number
//   it names (countWords.ts). The chat's checker reads a cell of unknown unit every
//   way it could be meant; here the unit is known, so each number has one
//   reading (code review 2026-11-21: read every way, a 10% gap grounded
//   "$10" and "10 trips", and $450.00 grounded "$45,000"). The numbers are
//   read by the chat's own reader (agent/numbersInText.ts) with one
//   exemption kept, a date: a clock time, an hour window or an ordinal in a
//   weekly summary would be a claim. A group's name printed whole is a
//   name, not a figure. A plain number right before a unit ("5 trips") is
//   held only by a fact that counts that unit.
// - said of its own group (his test plan of 2026-11-22: "a wrong
//   neighborhood is a wrong fact"): an answer that cites a figure of a
//   zone, a type or a time of day must name that group (groupNames.ts), so
//   a figure of one place cannot be worded as another's. What it cannot
//   hold is a second group named in the same answer: the sentence is not
//   parsed for which of two named groups a figure is hung on. His read is
//   the last line there.
// - this week's own picture (his notes 2 and 3 on PR 15): the where, type
//   and time answers each name the group the most dollars of the week came
//   from and print what it made, and name the group ranked highest in the
//   week alone and print its rate, whenever the sheet has them. Both are
//   worked out by code on the sheet (factSheet.ts weekPicture).
// - the record leader's week (his note of round 3 on PR 15): an answer of
//   those three that names the record's leader says what this week held
//   for it: its trips when it had 5 or fewer, that it had none, or its
//   rate this week.
// - the two figures behind a percent (his note 4 on PR 15): an answer that
//   prints a gap's percent must also cite and print the two figures the
//   gap compares, this week's and the usual.
// - the direction check: the numbers checker reads numbers, not words, so
//   "up" over a figure that fell would pass it. A gap therefore carries its
//   direction on the sheet, and an answer that cites a gap must declare
//   that direction. A field the code can hold, the way the chat's
//   `declined` is held to the rows. Prose that contradicts its own field
//   is not caught here; his read is the last line.
// - keep: the groups the answer tells him to keep doing, by id. Only a
//   group the sheet marks "can be named to keep doing" passes: the thin
//   rule and the zone rule, held by code on the field. Which of them to
//   name is the model's pick (his P1). The checked list is printed by name
//   under the answer, so a text that tells him to keep something the list
//   does not hold shows as a mismatch; the text itself is not parsed.

export const BRIEF_ITEMS = ['made', 'trending', 'where', 'types', 'time', 'standout'] as const;
export type BriefItem = (typeof BRIEF_ITEMS)[number];

/** His six items of 2026-11-15, as the questions the summary answers. */
export const BRIEF_QUESTIONS: Readonly<Record<BriefItem, string>> = {
  made: 'How much did I make?',
  trending: 'What is trending?',
  where: 'Where do I make the most?',
  types: 'Which delivery types rank highest?',
  time: 'Which time of day ranks highest?',
  standout: 'What stands out, and what should I keep doing?',
};

export const BRIEF_TOOL_NAME = 'write_summary';
/** One to three short sentences. */
export const MAX_ANSWER_CHARACTERS = 400;
/** A few sentences rest on a handful of facts: a longer list is a
 * pool to ground anything from. */
export const MAX_FACTS_PER_ANSWER = 10;
/** How many problems a failed reply is sent back with, and how much of a
 * model-written id or a shape error is quoted in one. */
const MAX_PROBLEMS = 20;
const MAX_QUOTED_ID_CHARACTERS = 24;
const MAX_SHAPE_PROBLEM_CHARACTERS = 600;

const DirectionSchema = z.enum(['up', 'down', 'level']);
const AnswerSchema = z.object({
  item: z.enum(BRIEF_ITEMS),
  text: z.string(),
  facts: z.array(z.string()),
  directions: z.array(z.object({ fact: z.string(), direction: DirectionSchema })),
});
const BriefInputSchema = z.object({
  answers: z.array(AnswerSchema),
  keep: z.array(z.string()),
});
export type BriefInput = z.infer<typeof BriefInputSchema>;
type AnswerInput = BriefInput['answers'][number];

export const BRIEF_TOOL: ToolSpec = {
  name: BRIEF_TOOL_NAME,
  description: `Hand over the weekly summary. answers: one entry for each of the six items (${BRIEF_ITEMS.join(', ')}), each with text (one to three short plain sentences), facts (the id of every fact whose value the text prints or rests on, e.g. f12) and directions (for every gap among those facts, {fact, direction} with the direction exactly as the sheet gives it). keep: the ids of the groups the standout answer tells him to keep doing (e.g. g3), only groups the sheet marks "can be named to keep doing"; empty when there is none.`,
  inputSchema: toolInputSchemaOf(BriefInputSchema),
};

export interface BriefAnswer {
  readonly item: BriefItem;
  /** The text, control characters stripped. */
  readonly text: string;
}

/** A reply that passed every check. */
export interface Brief {
  /** The six answers, in his order. */
  readonly answers: readonly BriefAnswer[];
  /** The groups he is told to keep doing. */
  readonly keep: readonly SheetGroup[];
}

export type BriefCheck =
  | { readonly ok: true; readonly brief: Brief }
  | { readonly ok: false; readonly problems: readonly string[] };

// --- the checks (the number checks are in briefNumbers.ts, the name and
// week checks in briefWeek.ts) ---

function itemProblems(answers: readonly AnswerInput[]): string[] {
  return BRIEF_ITEMS.flatMap((item) => {
    const count = answers.filter((answer) => answer.item === item).length;
    if (count === 0) return [`no answer for "${item}"`];
    return count > 1 ? [`"${item}" is answered twice`] : [];
  });
}

/** Model-written text quoted back in a problem: an id is a few characters,
 * so anything longer is cut. */
function quoted(text: string): string {
  return boundedModelText(text, MAX_QUOTED_ID_CHARACTERS);
}

function textProblems(answer: AnswerInput): string[] {
  const text = stripControlCharacters(answer.text).trim();
  if (text === '') return [`"${answer.item}" has no text`];
  return text.length > MAX_ANSWER_CHARACTERS
    ? [
        `"${answer.item}" is ${String(text.length)} characters long: one to three short sentences, at most ${String(MAX_ANSWER_CHARACTERS)} characters`,
      ]
    : [];
}

function directionProblems(answer: AnswerInput, cited: readonly Fact[]): string[] {
  const gaps = cited.filter((fact) => fact.direction !== null);
  const undeclared = gaps
    .filter((gap) => !answer.directions.some((declared) => declared.fact === gap.id))
    .map(
      (gap) =>
        `"${answer.item}" cites ${gap.id}, a gap whose direction is ${String(gap.direction)}, and does not declare it in directions`,
    );
  const declared = answer.directions.flatMap((entry) => {
    const gap = gaps.find((candidate) => candidate.id === entry.fact);
    if (gap === undefined) {
      return [
        `"${answer.item}" declares a direction for ${quoted(entry.fact)}, which is not a gap it cites`,
      ];
    }
    return gap.direction === entry.direction
      ? []
      : [
          `"${answer.item}" declares ${gap.id} as ${entry.direction}, the sheet says ${String(gap.direction)}`,
        ];
  });
  return [...undeclared, ...declared];
}

function citationProblems(answer: AnswerInput, sheet: FactSheet): string[] {
  const unknown = answer.facts.filter((id) => !sheet.facts.some((fact) => fact.id === id));
  return [
    ...(answer.facts.length > MAX_FACTS_PER_ANSWER
      ? [
          `"${answer.item}" cites ${String(answer.facts.length)} facts: at most ${String(MAX_FACTS_PER_ANSWER)} an answer, only the ones its text rests on`,
        ]
      : []),
    ...unknown.map((id) => `"${answer.item}" cites ${quoted(id)}, which is not on the sheet`),
  ];
}

function answerProblems(answer: AnswerInput, sheet: FactSheet): string[] {
  const cited = sheet.facts.filter((fact) => answer.facts.includes(fact.id));
  const ofText = textProblems(answer);
  // A text refused for its length or its emptiness is not read any
  // further: a runaway reply must not come back as a problem a figure.
  if (ofText.length > 0) return [...ofText, ...citationProblems(answer, sheet)];
  const printed = printedNumbersOf(answer, sheet);
  const named = groupsNamedIn(answer, sheet);
  return [
    ...citationProblems(answer, sheet),
    ...numberProblems(answer, cited, printed),
    ...nameProblems(answer, cited, named, sheet),
    ...weekPictureProblems(answer, { cited, printed, named }, sheet),
    ...basisProblems(answer, cited, printed, sheet),
    ...directionProblems(answer, cited),
  ];
}

function keepProblems(keep: readonly string[], sheet: FactSheet): string[] {
  return keep.flatMap((id) => {
    const group = sheet.groups.find((candidate) => candidate.id === id);
    if (group === undefined) return [`keep names ${quoted(id)}, which is not on the sheet`];
    return group.canKeep
      ? []
      : [
          `keep names ${id} (${group.name}): only a group marked "can be named to keep doing" may be kept`,
        ];
  });
}

/** The problems as they are sent back: each once, the first few in full
 * and the rest counted, so a degenerate reply cannot flood the next
 * request. */
function boundedProblems(problems: readonly string[]): readonly string[] {
  const distinct = [...new Set(problems)];
  const rest = distinct.length - MAX_PROBLEMS;
  return rest <= 0
    ? distinct
    : [
        ...distinct.slice(0, MAX_PROBLEMS),
        `and ${String(rest)} more problem${rest === 1 ? '' : 's'} of the same kinds`,
      ];
}

/** Hold a reply to the sheet: its shape, his six items once each, every
 * number a cited fact of its kind, every cited gap's direction declared as
 * given, the keep list within the groups that may be kept. */
export function checkBrief(input: unknown, sheet: FactSheet): BriefCheck {
  const parsed = BriefInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      problems: boundedProblems([
        `the reply does not fit ${BRIEF_TOOL_NAME}: ${boundedModelText(describeZodIssues(parsed.error), MAX_SHAPE_PROBLEM_CHARACTERS)}`,
      ]),
    };
  }
  const { answers, keep } = parsed.data;
  const problems = [
    ...itemProblems(answers),
    ...answers.flatMap((answer) => answerProblems(answer, sheet)),
    ...keepProblems(keep, sheet),
  ];
  if (problems.length > 0) return { ok: false, problems: boundedProblems(problems) };
  const kept = [...new Set(keep)];
  return {
    ok: true,
    brief: {
      answers: BRIEF_ITEMS.flatMap((item) =>
        answers
          .filter((answer) => answer.item === item)
          .map((answer) => ({ item, text: stripControlCharacters(answer.text).trim() })),
      ),
      keep: sheet.groups.filter((group) => kept.includes(group.id)),
    },
  };
}
