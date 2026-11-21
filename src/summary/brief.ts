import { z } from 'zod';
import { ungroundedNumbers } from '../agent/numbersInText.js';
import { stripControlCharacters, toolInputSchemaOf } from '../agent/protocol.js';
import type { ToolSpec } from '../llm/adapter.js';
import { describeZodIssues } from '../schemas.js';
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
//   fact that answer cites, read by the chat's own checker
//   (agent/numbersInText.ts): at the precision printed, cents shown as
//   dollars. Money and percent facts ground money and percents; counts
//   (trips, days, minutes, hours) ground bare numbers only.
//   A group's name printed whole is a name, not a figure.
// - the direction check: the numbers checker reads numbers, not words, so
//   "up" over a figure that fell would pass it. A gap therefore carries its
//   direction on the sheet, and an answer that cites a gap must declare
//   that direction. A field the code can hold, the way the chat's
//   `declined` is held to the rows. Prose that contradicts its own field
//   is not caught here; his read is the last line.
// - keep: the groups the answer tells him to keep doing, by id. Only a
//   group the sheet marks "can be named to keep doing" passes: the thin
//   rule and the zone rule, held by code. Which of them to name is the
//   model's pick (his P1).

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
/** One or two short sentences. */
export const MAX_ANSWER_CHARACTERS = 400;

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
  description: `Hand over the weekly summary. answers: one entry for each of the six items (${BRIEF_ITEMS.join(', ')}), each with text (one or two short plain sentences), facts (the id of every fact whose value the text prints or rests on, e.g. f12) and directions (for every gap among those facts, {fact, direction} with the direction exactly as the sheet gives it). keep: the ids of the groups the standout answer tells him to keep doing (e.g. g3), only groups the sheet marks "can be named to keep doing"; empty when there is none.`,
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

// --- the checks ---

function itemProblems(answers: readonly AnswerInput[]): string[] {
  return BRIEF_ITEMS.flatMap((item) => {
    const count = answers.filter((answer) => answer.item === item).length;
    if (count === 0) return [`no answer for "${item}"`];
    return count > 1 ? [`"${item}" is answered twice`] : [];
  });
}

function textProblems(answer: AnswerInput): string[] {
  const text = stripControlCharacters(answer.text).trim();
  if (text === '') return [`"${answer.item}" has no text`];
  return text.length > MAX_ANSWER_CHARACTERS
    ? [
        `"${answer.item}" is ${String(text.length)} characters long: one or two short sentences, at most ${String(MAX_ANSWER_CHARACTERS)} characters`,
      ]
    : [];
}

function numberProblems(answer: AnswerInput, cited: readonly Fact[], sheet: FactSheet): string[] {
  const valuesOf = (kinds: readonly Fact['kind'][]): number[] =>
    cited.filter((fact) => kinds.includes(fact.kind)).map((fact) => fact.value);
  // A group's name printed as the sheet prints it is a name, whatever digits
  // it holds ("morning (4-10)"): the checker sets a string cell aside as the
  // data's own label.
  const names = sheet.groups.map((group) => group.name);
  const ungrounded = ungroundedNumbers(
    stripControlCharacters(answer.text),
    '',
    [...valuesOf(['money', 'percent']), ...names],
    valuesOf(['count']),
    [],
    valuesOf(['money']),
  );
  return ungrounded.map(
    (printed) =>
      `"${answer.item}" prints ${printed.raw}, which is not the value of a fact it cites: cite the fact it comes from, or leave the number out`,
  );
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
        `"${answer.item}" declares a direction for ${entry.fact}, which is not a gap it cites`,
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

function answerProblems(answer: AnswerInput, sheet: FactSheet): string[] {
  const unknown = answer.facts.filter((id) => !sheet.facts.some((fact) => fact.id === id));
  const cited = sheet.facts.filter((fact) => answer.facts.includes(fact.id));
  return [
    ...textProblems(answer),
    ...unknown.map((id) => `"${answer.item}" cites ${id}, which is not on the sheet`),
    ...numberProblems(answer, cited, sheet),
    ...directionProblems(answer, cited),
  ];
}

function keepProblems(keep: readonly string[], sheet: FactSheet): string[] {
  return keep.flatMap((id) => {
    const group = sheet.groups.find((candidate) => candidate.id === id);
    if (group === undefined) return [`keep names ${id}, which is not on the sheet`];
    return group.canKeep
      ? []
      : [
          `keep names ${id} (${group.name}): only a group marked "can be named to keep doing" may be kept`,
        ];
  });
}

/** Hold a reply to the sheet: its shape, his six items once each, every
 * number a cited fact, every cited gap's direction declared as given, the
 * keep list within the groups that may be kept. */
export function checkBrief(input: unknown, sheet: FactSheet): BriefCheck {
  const parsed = BriefInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      problems: [`the reply does not fit ${BRIEF_TOOL_NAME}: ${describeZodIssues(parsed.error)}`],
    };
  }
  const { answers, keep } = parsed.data;
  const problems = [
    ...itemProblems(answers),
    ...answers.flatMap((answer) => answerProblems(answer, sheet)),
    ...keepProblems(keep, sheet),
  ];
  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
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
