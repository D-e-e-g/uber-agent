import { BRIEF_QUESTIONS, type Brief } from './brief.js';
import type { FactSheet } from './factSheet.js';
import { counted } from './words.js';

// The plain summary as he reads it (M6 PR 2, his W1): a heading, then his
// six questions of 2026-11-15 in his order, each with the model's checked
// text under it, and nothing after. The structure is code's: the questions
// and the keep-doing line are written here, the model's text only fills
// the lines under them. The trust words stay in the numbers report.

const INDENT = '  ';

/** The groups the checked keep list holds, by name: the field the code
 * held to the thin rule and the zone rule, shown so he reads what passed
 * and not only the model's wording of it. */
function keepLines(brief: Brief): string[] {
  if (brief.keep.length === 0) return [];
  return [`${INDENT}Keep doing: ${brief.keep.map((group) => group.name).join(', ')}.`];
}

export function renderBrief(brief: Brief, sheet: FactSheet): string {
  const heading = `Your week, ${sheet.weekStart} to ${sheet.weekEnd} (${counted(sheet.daysWorked, 'day')} worked)`;
  return [
    heading,
    '',
    ...brief.answers.flatMap((answer) => [BRIEF_QUESTIONS[answer.item], `${INDENT}${answer.text}`]),
    ...keepLines(brief),
  ].join('\n');
}
