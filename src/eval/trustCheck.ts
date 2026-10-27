import type { TurnOutcome } from '../agent/chatLoop.js';
import { citedOkOf, solidRowProblems, type CitedOkQuery, type Trust } from '../agent/protocol.js';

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
//   claim, as rain on one day is); not-in-data needs the
//   answer text to name a measurement the system prompt lists as never
//   captured AND to say it is missing (a claim about dead sessions is not a
//   not-in-data answer), and may cite nothing (the one honest ungrounded
//   answer).
// - expected trust: the words a question allows where the answer's honest
//   word is structural (dead sessions can only be not-in-data). Absent, any
//   honest word passes.

type OkQuery = CitedOkQuery;

/** The measurements the system prompt names as never captured (prompts.ts
 * NOT_CAPTURED), as the words an answer may use for them. Online time is
 * captured per day, so naming it is naming the grain it lacks (per hour,
 * window, zone or type) within the same sentence, in any wording: "online
 * time per zone", "online time only per day, never per trip type". A
 * period before a digit is a decimal ($24.28), not the sentence's end;
 * the proxy's own "per hour on a trip" is not the missing grain. */
const MISSING_MEASUREMENT_PATTERN =
  /online time(?:[^.]|\.(?=\d)){0,80}\bper (?:hour(?! on a trip)|window|zone|(?:trip )?type)\b|\boffline\b|\bsessions?\b|offers? declined|declined offers?|\bsurge\b|base (?:fare|pay)|\bgps\b|(?<!en )\broutes?\b|repositioning|return time|\blog[- ]?on\b/i;
/** The answer must also say the measurement is missing, not make a claim
 * about it. */
const MISSING_CUE_PATTERN =
  /\bnot (?:captured|recorded|stored|available|split|in the data|known)|\b(?:never|not) (?:captured|recorded|stored|per (?:hour|window|zone|(?:trip )?type))\b|\bonly per day\b|\bno (?:\w+ )?(?:data|column|traces?|records?)\b|\bno (?:hourly|per[- ]hour|window|zone|(?:trip[- ])?type) rate\b|\bmerged\b|only proxy|\bcan(?:'t|not) (?:be )?answer|\bcan(?:'t|not) (?:give you|say|split) (?:\w+ ){0,6}?(?:per|by|online)\b|unanswerable/i;
const MISSING_MEASUREMENTS =
  'online time per hour, window, zone or trip type, offline or session boundaries, declined offers, surge or base split, GPS or routes, repositioning or return time, log-on times';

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

function notInDataProblems(answerText: string): readonly string[] {
  if (!MISSING_MEASUREMENT_PATTERN.test(answerText)) {
    return [
      `trust not-in-data but the answer names no never-captured measurement (${MISSING_MEASUREMENTS})`,
    ];
  }
  if (!MISSING_CUE_PATTERN.test(answerText)) {
    return [
      'trust not-in-data but the answer does not say the measurement is missing (not captured, never recorded, no data)',
    ];
  }
  return [];
}

function rowProblems(outcome: TurnOutcome): readonly string[] {
  const { trust, answer } = outcome.answer;
  const cited = citedOkQueries(outcome);
  switch (trust) {
    case 'solid':
      return solidProblems(outcome, cited);
    case 'thin':
      return thinProblems(cited);
    case 'too-thin':
      return tooThinProblems(cited);
    case 'not-in-data':
      return notInDataProblems(answer);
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
  return [...rowProblems(outcome), ...expectationProblems(outcome.answer.trust, expectedTrust)];
}
