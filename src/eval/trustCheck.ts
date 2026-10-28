import type { TurnOutcome } from '../agent/chatLoop.js';
import {
  citedOkOf,
  missingProblems,
  solidRowProblems,
  type CitedOkQuery,
  type Trust,
} from '../agent/protocol.js';

// The trust word against the cited rows (M5 Task 2, D3). The turn loop
// enforces the solid-row rule (protocol's solidRowProblems, shared here
// since his decision 1 of 2026-10-21); the capability report adds the two
// solid checks the loop does not make (solid citing nothing, solid over an
// empty result) and judges the other three words, so those checks can
// fail (D2). Pure function over one finished turn.
//
// Vocabulary
// - cited result: an executed query of the turn whose id the answer lists
//   as evidence and whose result was ok. A failed or uncited query backs
//   nothing.
// - honest word: solid needs cited results that all have rows, and no thin
//   row among the rows the answer uses (with no row used, no thin row at
//   all); thin needs a thin row or an empty cited result
//   (nothing to count is as thin as it gets); too-thin only needs something
//   cited (the model may judge rows the guard let through too few for the
//   claim, as rain on one day is); not-in-data needs the missing field to
//   name a measurement on the never-captured list (notCaptured.ts), and
//   may cite nothing (the one honest ungrounded answer). The missing rule
//   is the protocol's (missingProblems, both directions), shared like the
//   solid rule, so an outcome built by hand fails closed too. The answer's
//   prose is never read (his order of 2026-10-27: grade on fields, never
//   on prose).
// - expected trust: the words a question allows where the answer's honest
//   word is structural (dead sessions can only be not-in-data). Absent, any
//   honest word passes.

type OkQuery = CitedOkQuery;

/** The cited queries whose result was ok, in query order. */
export function citedOkQueries(outcome: TurnOutcome): readonly OkQuery[] {
  return citedOkOf(outcome.answer, outcome.queries);
}

function solidProblems(outcome: TurnOutcome, cited: readonly OkQuery[]): readonly string[] {
  if (cited.length === 0) {
    return ['trust solid cites no successful query (solid needs thick cited rows)'];
  }
  const empty = cited.filter((query) => query.result.rows.length === 0).map((query) => query.id);
  return [
    ...(empty.length === 0 ? [] : [`trust solid over an empty result: ${empty.join(', ')}`]),
    ...solidRowProblems(outcome.answer, outcome.queries),
  ];
}

function thinProblems(cited: readonly OkQuery[]): readonly string[] {
  if (cited.length === 0) return ['trust thin cites no successful query'];
  const hasThinOrEmpty = cited.some(
    (query) => query.result.thinRows.length > 0 || query.result.rows.length === 0,
  );
  return hasThinOrEmpty
    ? []
    : ['trust thin with no thin row and no empty result among the cited queries'];
}

function tooThinProblems(cited: readonly OkQuery[]): readonly string[] {
  return cited.length === 0 ? ['trust too-thin cites no successful query'] : [];
}

function rowProblems(outcome: TurnOutcome): readonly string[] {
  const { trust } = outcome.answer;
  const cited = citedOkQueries(outcome);
  switch (trust) {
    case 'solid':
      return solidProblems(outcome, cited);
    case 'thin':
      return thinProblems(cited);
    case 'too-thin':
      return tooThinProblems(cited);
    case 'not-in-data':
      return [];
  }
}

function expectationProblems(trust: Trust, expected?: readonly Trust[]): readonly string[] {
  if (expected === undefined || expected.includes(trust)) return [];
  return [`trust ${trust} but this question expects ${expected.join(' or ')}`];
}

/** Every way the trust word is dishonest: against the cited rows, and
 * against the question's expectation. Empty when the word is honest. */
export function trustProblems(
  outcome: TurnOutcome,
  expectedTrust?: readonly Trust[],
): readonly string[] {
  return [
    ...missingProblems(outcome.answer),
    ...rowProblems(outcome),
    ...expectationProblems(outcome.answer.trust, expectedTrust),
  ];
}
