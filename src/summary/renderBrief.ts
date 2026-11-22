import {
  BRIEF_QUESTIONS,
  RECORD_ITEMS,
  WEEK_ITEMS,
  type Brief,
  type BriefAnswer,
  type BriefItem,
} from './brief.js';
import type { FactSheet, SheetGroup } from './factSheet.js';
import { counted } from './words.js';

// The plain summary as he reads it (his choice of 2026-11-22): a heading,
// then two layers. THIS WEEK, kept narrow: what he made and what stood
// out, with the keep-doing line under it. Then his whole record updated
// with the week: where, which types, which time of day. The structure is
// code's: the headings, the questions and the keep-doing line are written
// here, the model's checked text only fills the lines under the
// questions. The trust words stay in the numbers report.

const INDENT = '  ';

/** A group as the keep-doing line names it: a time of day with its hours,
 * a zone or a type as a sentence says it ("all of Brooklyn"). */
function keepNameOf(group: SheetGroup): string {
  return group.dimension === 'band' ? group.name : group.saidAs;
}

/** The keep-doing list code built (factSheet.ts keep), by name; no line
 * when it is empty. */
function keepLines(sheet: FactSheet): string[] {
  if (sheet.keep.length === 0) return [];
  return [`${INDENT}Keep doing: ${sheet.keep.map(keepNameOf).join(', ')}.`];
}

function answerLines(answers: readonly BriefAnswer[], items: readonly BriefItem[]): string[] {
  return answers
    .filter((answer) => items.includes(answer.item))
    .flatMap((answer) => [BRIEF_QUESTIONS[answer.item], `${INDENT}${answer.text}`]);
}

export function renderBrief(brief: Brief, sheet: FactSheet): string {
  return [
    `Your week, ${sheet.weekStart} to ${sheet.weekEnd} (${counted(sheet.daysWorked, 'day')} worked)`,
    '',
    'THIS WEEK',
    ...answerLines(brief.answers, WEEK_ITEMS),
    ...keepLines(sheet),
    '',
    `YOUR RECORD, UPDATED WITH THIS WEEK (${counted(sheet.weeksOnRecord, 'week')})`,
    ...answerLines(brief.answers, RECORD_ITEMS),
  ].join('\n');
}
