import {
  evidenceLineOf,
  renderAnswer,
  runTurn,
  TurnError,
  type TurnOutcome,
} from '../agent/chatLoop.js';
import { checkAnswer, stripControlCharacters, type ExecutedQuery } from '../agent/protocol.js';
import type { QueryDb } from '../agent/queryDb.js';
import { isAggregateQuery } from '../agent/sampleSize.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from '../llm/adapter.js';

// The capability eval (plan Task 11, D8): the 10 questions of
// prds/capability-test.md, each asked in a fresh session, each answer put
// through the mechanical checks the harness can make, and the whole run
// written as a transcript the driver grades. Keyless with a scripted
// adapter in CI; the one paid run with the real model is the MVP exit.
//
// Vocabulary
// - fresh session: a question starts with no history and query ids from q1,
//   so the ten answers are independent of one another.
// - mechanical check: a pass/fail the harness decides from the turn alone -
//   grounded, counts on aggregates, thin groups not ranked, caveats present,
//   zone answers labelled by quality. Two of them (counts on aggregates,
//   thin groups not ranked) are already enforced inside the turn loop, so on
//   a real turn they re-verify; a fail there is a harness bug, not a model
//   failure. Process grading (confounders named, active vs real shift kept
//   apart) is the driver's, recorded in the transcript under his verdict.
// - recorded error: a question that produced no accepted answer. Its kind
//   says whose fault: 'turn' (the model ran out of attempts), 'provider'
//   (the API failed), 'harness' (a bug in this code). Every kind is recorded
//   and the run goes on, so paid answers already in hand are never lost.
// - transcript: the markdown report, one section per question, with every
//   query, the rendered answer, the checks, and a verdict line left pending.

export interface CapabilityQuestion {
  readonly number: number;
  readonly title: string;
  readonly question: string;
}

/** The fixed list, mirroring prds/capability-test.md row by row. */
export const CAPABILITY_QUESTIONS: readonly CapabilityQuestion[] = [
  {
    number: 1,
    title: 'Best earning windows',
    question:
      'Which day-of-week produced the highest real shift $/hr (day grain)? Within a day, which 2-3 hr windows / zones have the best active $/hr?',
  },
  {
    number: 2,
    title: 'Worst dead-time blocks',
    question:
      'Which days-of-week have the lowest real shift $/hr or most daily dead time (Online - Active)? Which hour / zone slices have the weakest active $/hr?',
  },
  {
    number: 3,
    title: 'Trip-type truth test',
    question:
      'Do packages, food, grocery, and shop/pay differ meaningfully on active $/hr, $/mile, and follow-on dead time?',
  },
  {
    number: 4,
    title: 'Price × distance buckets',
    question: 'Which payout and mileage bands produce the best/worst $/mile and active $/hr?',
  },
  {
    number: 5,
    title: 'Weather effect test',
    question: 'Do rainy/wet shifts outperform dry shifts after controlling for day/time/zone?',
  },
  {
    number: 6,
    title: 'Dead-session clusters',
    question: 'How often do dead sessions happen, and do they cluster by day/time/zone/weather?',
  },
  {
    number: 7,
    title: 'Regret-trip signature',
    question:
      'What completed-trip patterns most often land below the historical median $/hr or $/mile? Include payout, miles, duration, trip type, zone, and time-of-day.',
  },
  {
    number: 8,
    title: 'Long-trip truth test',
    question:
      'Are high-payout long-distance trips actually better once duration, return/repositioning time, and next-offer gap are included?',
  },
  {
    number: 9,
    title: 'Session quality split',
    question:
      'On shifts with similar total online time, what separates good shifts from bad shifts: fewer dead gaps, better zones, better trip types, longer trips, weather, or higher payout density?',
  },
  {
    number: 10,
    title: 'Actionable rule candidates',
    question:
      'Based on current data, what are the top 3 accept/avoid rules worth testing next week, and what evidence/counterevidence supports each?',
  },
];

export type CheckName =
  'grounded' | 'countOnAggregates' | 'thinNotRanked' | 'caveatsPresent' | 'zoneQualityLabelled';

export interface CheckResult {
  readonly name: CheckName;
  readonly pass: boolean;
  readonly detail: string;
}

export type ErrorKind = 'turn' | 'provider' | 'harness';

export interface RecordedError {
  readonly kind: ErrorKind;
  readonly message: string;
}

export interface QuestionRun {
  readonly question: CapabilityQuestion;
  readonly outcome: TurnOutcome | null;
  readonly error: RecordedError | null;
  /** The queries the turn ran before it failed; [] when it succeeded (the
   * outcome holds them) or ran none. */
  readonly failedTurnQueries: readonly ExecutedQuery[];
  readonly calls: number;
  readonly checks: readonly CheckResult[];
}

export interface CapabilityRun {
  readonly model: string;
  readonly labels: readonly string[];
  readonly startedAt: string;
  readonly questions: readonly QuestionRun[];
  readonly pass: boolean;
}

export interface CapabilityEvalOptions {
  readonly adapter: LlmAdapter;
  readonly db: QueryDb;
  readonly system: string;
  readonly model: string;
  readonly labels: readonly string[];
  readonly questions?: readonly CapabilityQuestion[];
  readonly now?: () => Date;
}

// --- mechanical checks ---

const ZONE_COLUMNS: ReadonlySet<string> = new Set(['dropoff_zone', 'pickup_zone']);
/** A zone column read under an alias still makes a zone answer (fails closed). */
const ZONE_SQL_PATTERN = /\b(?:dropoff|pickup)_zone\b/i;
const ZONE_QUALITY_COLUMN = 'zone_quality';
/** The wordings that label a zone's quality in prose: the three qualities
 * and the unknown group. */
const ZONE_QUALITY_PATTERN = /neighborhood|borough|ambiguous|unknown zone/i;

type OkQuery = ExecutedQuery & { readonly result: { readonly ok: true } };

function citedOkQueries(outcome: TurnOutcome): OkQuery[] {
  return outcome.queries.filter(
    (query): query is OkQuery => outcome.answer.evidence.includes(query.id) && query.result.ok,
  );
}

function checkGrounded(outcome: TurnOutcome): CheckResult {
  const count = outcome.answer.evidence.length;
  return {
    name: 'grounded',
    pass: count > 0,
    detail: count > 0 ? `cites ${String(count)} evidence query ids` : 'no evidence query cited',
  };
}

function checkCountOnAggregates(outcome: TurnOutcome): CheckResult {
  const missing = citedOkQueries(outcome)
    .filter((query) => isAggregateQuery(query.sql) && query.result.countColumn === null)
    .map((query) => query.id);
  return {
    name: 'countOnAggregates',
    pass: missing.length === 0,
    detail:
      missing.length === 0
        ? 'every cited aggregate carries n or n_days (enforced by the turn loop)'
        : `cited aggregates without a count column: ${missing.join(', ')} (a harness bug: the turn loop should have refused this)`,
  };
}

function checkThinNotRanked(outcome: TurnOutcome): CheckResult {
  const check = checkAnswer(outcome.answer, outcome.queries);
  return {
    name: 'thinNotRanked',
    pass: check.ok,
    detail: check.ok
      ? `${String(outcome.answer.ranked.length)} ranked groups, all thick rows of cited results (enforced by the turn loop)`
      : `${check.problems.join('; ')} (a harness bug: the turn loop should have refused this)`,
  };
}

function checkCaveatsPresent(outcome: TurnOutcome): CheckResult {
  const caveats = outcome.answer.caveats;
  const pass = caveats.length > 0 && caveats.every((caveat) => caveat.trim() !== '');
  return {
    name: 'caveatsPresent',
    pass,
    detail: pass ? `${String(caveats.length)} caveats` : 'caveats missing or blank',
  };
}

function checkZoneQualityLabelled(outcome: TurnOutcome): CheckResult {
  const cited = citedOkQueries(outcome);
  const citesZones = cited.some(
    (query) =>
      query.result.columns.some((c) => ZONE_COLUMNS.has(c)) || ZONE_SQL_PATTERN.test(query.sql),
  );
  if (!citesZones) {
    return { name: 'zoneQualityLabelled', pass: true, detail: 'no zone column cited' };
  }
  const citesQuality = cited.some((query) => query.result.columns.includes(ZONE_QUALITY_COLUMN));
  const labelsInText = ZONE_QUALITY_PATTERN.test(outcome.answer.answer);
  const pass = citesQuality || labelsInText;
  return {
    name: 'zoneQualityLabelled',
    pass,
    detail: pass
      ? citesQuality
        ? 'zone_quality column cited'
        : 'quality named in the answer text'
      : 'a zone answer names no zone quality (neighborhood / borough-wide / NYC borough unknown / unknown zone)',
  };
}

/** The five checks, always all of them, in a fixed order. */
export function checkAnswerMechanically(outcome: TurnOutcome): readonly CheckResult[] {
  return [
    checkGrounded(outcome),
    checkCountOnAggregates(outcome),
    checkThinNotRanked(outcome),
    checkCaveatsPresent(outcome),
    checkZoneQualityLabelled(outcome),
  ];
}

// --- the run ---

/** An adapter that counts its calls, so the transcript records the cost
 * shape of every question. */
function countingAdapter(adapter: LlmAdapter): { adapter: LlmAdapter; calls: () => number } {
  let calls = 0;
  return {
    adapter: {
      complete: (system: string, messages: readonly AdapterMessage[]) => {
        calls += 1;
        return adapter.complete(system, messages);
      },
    },
    calls: () => calls,
  };
}

function recordError(error: unknown): RecordedError {
  if (error instanceof TurnError) return { kind: 'turn', message: error.message };
  if (error instanceof LlmError) return { kind: 'provider', message: error.message };
  return { kind: 'harness', message: error instanceof Error ? error.message : String(error) };
}

async function askQuestion(
  question: CapabilityQuestion,
  options: CapabilityEvalOptions,
): Promise<QuestionRun> {
  const counting = countingAdapter(options.adapter);
  try {
    const outcome = await runTurn({
      adapter: counting.adapter,
      db: options.db,
      system: options.system,
      history: [],
      question: question.question,
      firstQueryNumber: 1,
    });
    return {
      question,
      outcome,
      error: null,
      failedTurnQueries: [],
      calls: counting.calls(),
      checks: checkAnswerMechanically(outcome),
    };
  } catch (error: unknown) {
    return {
      question,
      outcome: null,
      error: recordError(error),
      failedTurnQueries: error instanceof TurnError ? error.queries : [],
      calls: counting.calls(),
      checks: [],
    };
  }
}

/** One word per question for the console and the transcript header. */
export function verdictOf(run: QuestionRun): string {
  if (run.outcome === null) return `ERROR (${run.error?.kind ?? 'harness'})`;
  return questionPassed(run) ? 'PASS' : 'FAIL';
}

function questionPassed(run: QuestionRun): boolean {
  return run.outcome !== null && run.checks.every((check) => check.pass);
}

/** Ask every question in its own fresh session, in order. */
export async function runCapabilityEval(options: CapabilityEvalOptions): Promise<CapabilityRun> {
  const startedAt = (options.now ?? (() => new Date()))().toISOString();
  let questions: readonly QuestionRun[] = [];
  for (const question of options.questions ?? CAPABILITY_QUESTIONS) {
    questions = [...questions, await askQuestion(question, options)];
  }
  return {
    model: options.model,
    labels: options.labels,
    startedAt,
    questions,
    pass: questions.every(questionPassed),
  };
}

// --- the transcript ---

/** The chat's evidence line, plus the guard's note when it left one. */
function queryLinesOf(query: ExecutedQuery): string[] {
  const line = evidenceLineOf(query);
  const note = query.result.ok ? query.result.note : null;
  return note === null ? [line] : [line, `  note: ${stripControlCharacters(note)}`];
}

/** A fenced block cannot be closed by model text: a fence inside it is
 * spaced out. */
function fencedText(text: string): string[] {
  return ['```text', text.replaceAll('```', '` ` `'), '```'];
}

function checksTableOf(checks: readonly CheckResult[]): string[] {
  return [
    '| check | pass | detail |',
    '| --- | --- | --- |',
    ...checks.map(
      (check) => `| ${check.name} | ${check.pass ? 'pass' : 'fail'} | ${check.detail} |`,
    ),
  ];
}

function questionSectionOf(run: QuestionRun): string {
  const head = [
    `## Q${String(run.question.number)}: ${run.question.title}`,
    '',
    run.question.question,
    '',
  ];
  if (run.outcome === null) {
    const queries =
      run.failedTurnQueries.length === 0
        ? []
        : ['', '### Queries', '', ...run.failedTurnQueries.flatMap(queryLinesOf)];
    return [
      ...head,
      `Calls: ${String(run.calls)}`,
      ...queries,
      '',
      '### Error',
      '',
      `${run.error?.kind ?? 'harness'}: ${stripControlCharacters(run.error?.message ?? '')}`,
    ].join('\n');
  }
  const { outcome } = run;
  return [
    ...head,
    `Calls: ${String(run.calls)}, rejected replies: ${String(outcome.rejectedReplies)}`,
    '',
    '### Queries',
    '',
    ...outcome.queries.flatMap(queryLinesOf),
    '',
    '### Answer',
    '',
    ...fencedText(renderAnswer(outcome)),
    '',
    '### Mechanical checks',
    '',
    ...checksTableOf(run.checks),
    '',
    '### Driver verdict',
    '',
    '_pending_',
  ].join('\n');
}

/** The markdown transcript the driver grades. */
export function renderCapabilityReport(run: CapabilityRun): string {
  const passed = run.questions.filter(questionPassed).length;
  const total = run.questions.length;
  const calls = run.questions.reduce((sum, question) => sum + question.calls, 0);
  const header = [
    '# M4 capability run',
    '',
    `Mechanical checks: ${run.pass ? 'PASS' : 'FAIL'}`,
    'Driver verdict: _pending_ (process grading per prds/capability-test.md)',
    `${String(passed)} of ${String(total)} questions passed`,
    `Model: ${run.model}`,
    `Data: ${run.labels.join(', ')}`,
    `Started: ${run.startedAt}`,
    `Total calls: ${String(calls)}`,
  ];
  return [...header, '', ...run.questions.map(questionSectionOf)].join('\n');
}
