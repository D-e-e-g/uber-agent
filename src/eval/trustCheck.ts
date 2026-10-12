import type { TurnOutcome } from '../agent/chatLoop.js';
import type { ExecutedQuery, Trust } from '../agent/protocol.js';

// The trust word against the cited rows (M5 Task 2, D3). The turn loop only
// checks that the word is one of four; the capability report checks here
// that it is honest, so this check can fail (D2: a report check that the
// loop already enforces cannot). Pure function over one finished turn.
//
// Vocabulary
// - cited result: an executed query of the turn whose id the answer lists
//   as evidence and whose result was ok. A failed or uncited query backs
//   nothing.
// - honest word: solid needs cited results that all have rows and no thin
//   row in any of them; thin needs a thin row or an empty cited result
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

type OkQuery = ExecutedQuery & { readonly result: { readonly ok: true } };

/** The measurements the system prompt names as never captured (prompts.ts
 * NOT_CAPTURED), as the words an answer may use for them. */
const MISSING_MEASUREMENT_PATTERN =
  /online time per (?:hour|zone)|\boffline\b|\bsessions?\b|offers? declined|declined offers?|\bsurge\b|base (?:fare|pay)|\bgps\b|(?<!en )\broutes?\b|repositioning|return time|\blog[- ]?on\b/i;
/** The answer must also say the measurement is missing, not make a claim
 * about it. */
const MISSING_CUE_PATTERN =
  /\bnot (?:captured|recorded|stored|available|split|in the data|known)|\bnever (?:captured|recorded|stored)|\bno (?:\w+ )?(?:data|column|traces?|records?)\b|\bmerged\b|only proxy|cannot (?:be )?answer|unanswerable/i;
const MISSING_MEASUREMENTS =
  'online time per hour or zone, offline or session boundaries, declined offers, surge or base split, GPS or routes, repositioning or return time, log-on times';

/** The cited queries whose result was ok, in query order. */
export function citedOkQueries(outcome: TurnOutcome): readonly OkQuery[] {
  return outcome.queries.filter(
    (query): query is OkQuery => outcome.answer.evidence.includes(query.id) && query.result.ok,
  );
}

/** "q1 row 2; q3 rows 1, 4": the thin rows of each cited result, 1-based. */
function thinRowsLabel(cited: readonly OkQuery[]): string {
  return cited
    .filter((query) => query.result.thinRows.length > 0)
    .map((query) => {
      const positions = query.result.thinRows.map((index) => String(index + 1));
      return `${query.id} ${positions.length === 1 ? 'row' : 'rows'} ${positions.join(', ')}`;
    })
    .join('; ');
}

function solidProblems(cited: readonly OkQuery[]): readonly string[] {
  if (cited.length === 0) {
    return ['trust solid cites no successful query (solid needs thick cited rows)'];
  }
  const empty = cited.filter((query) => query.result.rows.length === 0).map((query) => query.id);
  const thin = thinRowsLabel(cited);
  return [
    ...(empty.length === 0 ? [] : [`trust solid over an empty result: ${empty.join(', ')}`]),
    ...(thin === '' ? [] : [`trust solid over thin rows: ${thin}`]),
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
      return solidProblems(cited);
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
