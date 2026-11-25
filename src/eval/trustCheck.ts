import type { TurnOutcome } from '../agent/chatLoop.js';
import { trustLabelOf, trustRowsLabelOf, trustTextOf, type Trust } from '../agent/protocol.js';

// The trust word against the cited rows (M5 Task 2, D3; recut on his ruling
// of 2026-10-27 after Kun: the word is computed in code from the cited
// rows, never picked by the model, and graded as a field, never as prose).
// The turn computes the word once (protocol's trustOf) and the driver
// reads that word; this check recomputes it from the outcome's rows, so a
// transcript whose word drifted from its rows (a hand-built outcome, a
// replay over changed data) fails closed, and judges the word against the
// question's expectation. Pure function over one finished turn.
//
// Vocabulary
// - computed word: trustOf over the answer and its queries: not-in-data
//   when the missing field names a never-captured measurement; otherwise
//   solid, partly thin or no call off the rows the answer uses (every cited
//   row when it uses none); no call when the answer declines; the share
//   under partly thin is recomputed with the word.
// - expected trust: the words a question allows where the answer's honest
//   word is structural (dead sessions can only be not-in-data). Absent, any
//   computed word passes: no question bars a word the rows can give.

function driftProblems(outcome: TurnOutcome): readonly string[] {
  const { answer, queries } = outcome;
  const computed = trustTextOf(trustLabelOf(answer, queries));
  const recorded = trustTextOf(answer);
  if (computed === recorded) return [];
  return [
    `trust ${recorded} but the cited rows compute ${computed} (${trustRowsLabelOf(answer, queries)})`,
  ];
}

function expectationProblems(trust: Trust, expected?: readonly Trust[]): readonly string[] {
  if (expected === undefined || expected.includes(trust)) return [];
  return [`trust ${trust} but this question expects ${expected.join(' or ')}`];
}

/** Every way the trust word is dishonest: against the cited rows it was
 * computed from, and against the question's expectation. Empty when the
 * word is honest. */
export function trustProblems(
  outcome: TurnOutcome,
  expectedTrust?: readonly Trust[],
): readonly string[] {
  return [...driftProblems(outcome), ...expectationProblems(outcome.answer.trust, expectedTrust)];
}

/** The rows the word was read from, for the check's detail line. */
export function trustDetailOf(outcome: TurnOutcome): string {
  return `trust ${trustTextOf(outcome.answer)} computed from the cited rows (${trustRowsLabelOf(outcome.answer, outcome.queries)})`;
}
