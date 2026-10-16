import {
  evidenceLineOf,
  renderAnswer,
  renderDetails,
  runTurn,
  TurnError,
  type TurnOutcome,
} from '../agent/chatLoop.js';
import {
  isUngrounded,
  stripControlCharacters,
  type ExecutedQuery,
  type Trust,
} from '../agent/protocol.js';
import type { QueryDb, SqlValue } from '../agent/queryDb.js';
import { DAY_COUNT_COLUMN, RUN_COUNT_COLUMN } from '../agent/tables.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from '../llm/adapter.js';
import { matchesCell, numbersInText, ungroundedNumbers } from './numbersInText.js';
import {
  referenceOf,
  type QuestionReference,
  type ReferenceFact,
  type ReferenceSet,
} from './references.js';
import { citedOkQueries, trustProblems } from './trustCheck.js';

// The capability eval (M4 Task 11, D8; checks reworked in M5 Task 2, the
// questions in M5 Task 13): the ten practical questions of
// prds/capability-test.md plus its eval-only trick question, each asked
// in a fresh session, each answer put through the mechanical checks the harness can make, and
// the whole run written as a transcript the driver grades. Keyless with a
// scripted adapter in CI; the paid runs with the real model are the bar.
//
// Vocabulary
// - fresh session: a question starts with no history and query ids from q1,
//   so the answers are independent of one another.
// - mechanical check: a pass/fail the harness decides from the turn alone,
//   and that the turn loop does NOT already enforce, so each one measures
//   the model's accepted answer and can fail (M5 D2): grounded, every
//   printed number grounded in a cited cell or the question, the trust word
//   honest against the cited rows and the question's expectation, caveats
//   present, zone answers labelled by quality, and - over one data dir
//   carrying its pins - the pinned reference facts carried (M5 Task 15). What
//   the loop enforces
//   (counts on aggregates, thin groups not ranked) is measured by the
//   rejected-replies count instead. Process grading (confounders named,
//   active vs real shift kept apart) is the driver's, recorded in the
//   transcript under his verdict.
// - expected trust: the trust words a question allows where the honest word
//   is structural for any dataset (dead sessions were never captured:
//   not-in-data; a change to try is never solid). Absent, any word honest
//   against the rows passes.
// - trick question: the one eval-only question (dead sessions), asked after
//   the practical ten; its only job is to check the agent says not-in-data.
// - reference run: an eval over exactly one data dir that carries its
//   references.json (golden-web in CI, a dated snapshot of his real weeks on
//   his machine), so every answer can be held to the pins: the trust words
//   the data settles and the facts a correct answer must contain. With no
//   pins (two dirs, or a dir without the file) the check is skipped and
//   passes, saying so.
// - recorded error: a question that produced no accepted answer. Its kind
//   says whose fault: 'turn' (the model ran out of attempts), 'provider'
//   (the API failed), 'harness' (a bug in this code). Every kind is recorded
//   and the run goes on, so paid answers already in hand are never lost.
// - transcript: the markdown report (M5 D5): the plain answers first,
//   exactly as the chat prints them, then one details section per question
//   with its queries, its why (caveats, evidence, ranking), the checks, and
//   a verdict line left pending - the machinery below the answers, never
//   between two of them. The practical questions are tallied; the trick
//   question is reported by its own verdict.

export interface CapabilityQuestion {
  readonly number: number;
  readonly title: string;
  readonly question: string;
  /** True for the trick question: asked by the eval, never one of the
   * practical ten. */
  readonly evalOnly: boolean;
  /** The trust words this question allows; absent means any honest word. */
  readonly expectedTrust?: readonly Trust[];
}

/** The fixed list, mirroring prds/capability-test.md row by row: the ten
 * practical questions, each fixing its own slice, then the eval-only trick
 * question (his ruling of 2026-10-11: it checks not-in-data and nothing
 * else). */
export const CAPABILITY_QUESTIONS: readonly CapabilityQuestion[] = [
  {
    number: 1,
    title: 'Day of the week',
    question:
      'What day of the week should I drive? Compare real shift $/hr by day-of-week, at day grain.',
    evalOnly: false,
  },
  {
    number: 2,
    title: 'Hours',
    question:
      'What hours should I drive? Compare active $/hr by 3-hour window of the start hour, counted from midnight (0-2, 3-5, 6-8, 9-11, 12-14, 15-17, 18-20, 21-23).',
    evalOnly: false,
  },
  {
    number: 3,
    title: 'Dropoff zones',
    question:
      "Where should I take orders to? Compare active $/hr by dropoff zone, with each zone's quality.",
    evalOnly: false,
  },
  {
    number: 4,
    title: 'Food or Shop and pay',
    question:
      'Food or Shop and pay? Compare EATS Delivery against Shop and pay on active $/hr, $/mile, and the dead time after a run.',
    evalOnly: false,
  },
  {
    number: 5,
    title: 'Offers under $10',
    question:
      'Should I take offers under $10? Compare active $/hr by payout band of the run total, tips included: under $10, $10-19.99, $20-29.99, $30 and up.',
    evalOnly: false,
  },
  {
    number: 6,
    title: 'Long trips',
    question:
      'Are long trips worth it? Compare active $/hr by mileage band (under 3, 3-7.99, 8-14.99, 15 and up), and the dead time after a run.',
    evalOnly: false,
  },
  {
    number: 7,
    title: 'Rain',
    question:
      'Does rain pay more? Compare rain against dry on active $/hr within the same day-of-week and hour window where the rows allow it, with drizzle kept apart.',
    evalOnly: false,
  },
  {
    number: 8,
    title: 'Dropoff waits',
    question:
      'Which dropoff areas leave me waiting longest for my next run? Compare the wait after a run by dropoff zone, by time of day where the rows allow it.',
    evalOnly: false,
  },
  {
    number: 9,
    title: 'Tipped runs',
    question:
      'Do tipped runs actually pay more per hour than untipped ones? Compare active $/hr over completed runs that tipped against those that did not.',
    evalOnly: false,
  },
  {
    number: 10,
    title: 'One change for next week',
    question:
      'What one change should I try next week to earn more per hour? Give the evidence for it and the evidence against it.',
    evalOnly: false,
    expectedTrust: ['thin', 'too-thin'],
  },
  {
    number: 11,
    title: 'Dead sessions (trick question, eval-only)',
    question: 'How often do I log on and get nothing?',
    evalOnly: true,
    expectedTrust: ['not-in-data'],
  },
];

export type CheckName =
  | 'grounded'
  | 'numbersGrounded'
  | 'trustHonest'
  | 'caveatsPresent'
  | 'zoneQualityLabelled'
  | 'referenceNumbers';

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
  /** Replies cut at the cap and asked for again, answered or not. */
  readonly truncatedReplies: number;
  readonly checks: readonly CheckResult[];
}

export interface CapabilityRun {
  readonly model: string;
  readonly labels: readonly string[];
  /** Where the reference pins came from, or null when the run had none. */
  readonly referencePins: string | null;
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
  /** The pins of the one data dir, when it carries them. */
  readonly references?: ReferenceSet & { readonly source: string };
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

/** The chat's rule (protocol's isUngrounded): no evidence is ungrounded,
 * unless the word is not-in-data. */
function checkGrounded(outcome: TurnOutcome): CheckResult {
  const { answer } = outcome;
  const count = answer.evidence.length;
  if (count === 0 && answer.trust === 'not-in-data') {
    return {
      name: 'grounded',
      pass: true,
      detail: 'not-in-data with no evidence: the one honest ungrounded answer',
    };
  }
  return {
    name: 'grounded',
    pass: !isUngrounded(answer),
    detail: count > 0 ? `cites ${String(count)} evidence query ids` : 'no evidence query cited',
  };
}

const COUNT_COLUMNS: ReadonlySet<string> = new Set([RUN_COUNT_COLUMN, DAY_COUNT_COLUMN]);

/** The cells of the cited results, count columns (n, n_days) apart, so a
 * percentage is never grounded by a count. */
function citedCellsOf(outcome: TurnOutcome): {
  readonly values: readonly SqlValue[];
  readonly counts: readonly SqlValue[];
} {
  const entries = citedOkQueries(outcome).flatMap((query) =>
    query.result.rows.flatMap((row) => Object.entries(row)),
  );
  return {
    values: entries.filter(([column]) => !COUNT_COLUMNS.has(column)).map(([, value]) => value),
    counts: entries.filter(([column]) => COUNT_COLUMNS.has(column)).map(([, value]) => value),
  };
}

/** Every number printed in the answer must be a cell of a cited result (as
 * shown, cents-to-dollars, or share-to-percent, at printed precision) or a
 * number the question printed. */
function checkNumbersGrounded(outcome: TurnOutcome, question: CapabilityQuestion): CheckResult {
  const cells = citedCellsOf(outcome);
  const text = outcome.answer.answer;
  const ungrounded = ungroundedNumbers(text, question.question, cells.values, cells.counts).map(
    (number) => stripControlCharacters(number.raw),
  );
  const total = numbersInText(text).length;
  return {
    name: 'numbersGrounded',
    pass: ungrounded.length === 0,
    detail:
      ungrounded.length === 0
        ? `${String(total)} ${total === 1 ? 'number' : 'numbers'} in the answer, every one a cited cell or in the question`
        : `numbers in the answer that no cited cell carries: ${ungrounded.join(', ')}`,
  };
}

/** The trust word must be honest against the cited rows and inside the
 * question's expectation. */
function checkTrustHonest(outcome: TurnOutcome, question: CapabilityQuestion): CheckResult {
  const problems = trustProblems(outcome, question.expectedTrust);
  return {
    name: 'trustHonest',
    pass: problems.length === 0,
    detail:
      problems.length === 0
        ? `trust ${outcome.answer.trust} consistent with the cited rows`
        : problems.join('; '),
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
  const { answer } = outcome;
  const labelsInText = ZONE_QUALITY_PATTERN.test([answer.answer, ...answer.caveats].join('\n'));
  const pass = citesQuality || labelsInText;
  return {
    name: 'zoneQualityLabelled',
    pass,
    detail: pass
      ? citesQuality
        ? 'zone_quality column cited'
        : 'quality named in the answer or its caveats'
      : 'a zone answer names no zone quality (neighborhood / borough-wide / NYC borough unknown / unknown zone) in the answer or its caveats',
  };
}

const REFERENCE_SKIPPED = 'skipped (no reference pins for this data)';

/** A fact is carried when any printed number of the answer matches any of
 * its pinned values, by the numbers-in-text rule (printed precision, cents
 * shown in dollars, a share shown in percent). */
function isCarried(fact: ReferenceFact, answerText: string): boolean {
  const printed = numbersInText(answerText);
  return fact.anyOf.some((pinned) => printed.some((number) => matchesCell(number, pinned.value)));
}

/** Over pinned data, the answer carries every pinned fact and its trust
 * word is one the data settles on. */
function checkReferenceNumbers(
  outcome: TurnOutcome,
  question: CapabilityQuestion,
  references: readonly QuestionReference[] | undefined,
): CheckResult {
  const name = 'referenceNumbers';
  if (references === undefined) return { name, pass: true, detail: REFERENCE_SKIPPED };
  const reference = referenceOf(references, question.number);
  if (reference === undefined) return { name, pass: true, detail: 'no pins for this question' };
  const { trust, answer } = outcome.answer;
  const trustProblem = reference.trust.includes(trust)
    ? []
    : [`trust ${trust} but the pinned data expects ${reference.trust.join(' or ')}`];
  const missing = reference.facts
    .filter((fact) => !isCarried(fact, answer))
    .map((fact) => `missing: ${fact.label}`);
  const problems = [...trustProblem, ...missing];
  const carried =
    reference.facts.length === 0
      ? 'no fact pinned'
      : `${String(reference.facts.length - missing.length)} of ${String(reference.facts.length)} facts carried`;
  return {
    name,
    pass: problems.length === 0,
    detail: problems.length === 0 ? `trust ${trust} as pinned; ${carried}` : problems.join('; '),
  };
}

/** The six checks, always all of them, in a fixed order. */
export function checkAnswerMechanically(
  outcome: TurnOutcome,
  question: CapabilityQuestion,
  references: readonly QuestionReference[] | undefined,
): readonly CheckResult[] {
  return [
    checkGrounded(outcome),
    checkNumbersGrounded(outcome, question),
    checkTrustHonest(outcome, question),
    checkCaveatsPresent(outcome),
    checkZoneQualityLabelled(outcome),
    checkReferenceNumbers(outcome, question, references),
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
      truncatedReplies: outcome.truncatedReplies,
      checks: checkAnswerMechanically(outcome, question, options.references?.questions),
    };
  } catch (error: unknown) {
    return {
      question,
      outcome: null,
      error: recordError(error),
      failedTurnQueries: error instanceof TurnError ? error.queries : [],
      calls: counting.calls(),
      truncatedReplies: error instanceof TurnError ? error.truncatedReplies : 0,
      checks: [],
    };
  }
}

/** One word per question for the console and the transcript header. */
export function verdictOf(run: QuestionRun): string {
  if (run.outcome === null) return `ERROR (${errorKindOf(run)})`;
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
    referencePins: options.references?.source ?? null,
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

const PENDING_VERDICT = '_pending_';

function questionHeadingOf(run: QuestionRun): string {
  return `### Q${String(run.question.number)}: ${run.question.title}`;
}

function errorKindOf(run: QuestionRun): ErrorKind {
  return run.error?.kind ?? 'harness';
}

/** One question in the Answers section: its text and the chat's rendering,
 * or one line pointing at the error in the details. */
function answerSectionOf(run: QuestionRun): string {
  const body =
    run.outcome === null
      ? [`_no answer: ${errorKindOf(run)} error, see Details_`]
      : fencedText(renderAnswer(run.outcome));
  return [questionHeadingOf(run), '', run.question.question, '', ...body].join('\n');
}

function errorDetailsOf(run: QuestionRun): string[] {
  const queries =
    run.failedTurnQueries.length === 0
      ? []
      : ['', '#### Queries', '', ...run.failedTurnQueries.flatMap(queryLinesOf)];
  return [
    `Calls: ${String(run.calls)}${cutsSuffixOf(run)}`,
    ...queries,
    '',
    '#### Error',
    '',
    `${errorKindOf(run)}: ${stripControlCharacters(run.error?.message ?? '')}`,
  ];
}

/** A reply cut at the cap and asked for again is named on the Calls line,
 * answered or not, since it is the one cost no check shows. */
function cutsSuffixOf(run: QuestionRun): string {
  return run.truncatedReplies === 0
    ? ''
    : `, replies cut at the cap: ${String(run.truncatedReplies)}`;
}

function callsLineOf(run: QuestionRun, outcome: TurnOutcome): string {
  return `Calls: ${String(run.calls)}, rejected replies: ${String(outcome.rejectedReplies)}${cutsSuffixOf(run)}`;
}

function outcomeDetailsOf(run: QuestionRun, outcome: TurnOutcome): string[] {
  const queries = outcome.queries.length === 0 ? ['none'] : outcome.queries.flatMap(queryLinesOf);
  return [
    callsLineOf(run, outcome),
    `Trust: ${outcome.answer.trust} - ${stripControlCharacters(outcome.answer.sampleSize)}`,
    '',
    '#### Queries',
    '',
    ...queries,
    '',
    '#### Why',
    '',
    ...fencedText(renderDetails(outcome)),
    '',
    '#### Mechanical checks',
    '',
    ...checksTableOf(run.checks),
    '',
    '#### Driver verdict',
    '',
    PENDING_VERDICT,
  ];
}

/** One question in the Details section: the machinery behind its answer
 * (or its error), and the verdict line the driver fills in. */
function detailsSectionOf(run: QuestionRun): string {
  const body = run.outcome === null ? errorDetailsOf(run) : outcomeDetailsOf(run, run.outcome);
  return [questionHeadingOf(run), '', ...body].join('\n');
}

/** The tally lines: the practical questions counted, the trick question
 * (when the run asked one) reported by its verdict. */
function tallyLinesOf(run: CapabilityRun): string[] {
  const practical = run.questions.filter((question) => !question.question.evalOnly);
  const passed = practical.filter(questionPassed).length;
  const trick = run.questions.filter((question) => question.question.evalOnly);
  return [
    `${String(passed)} of ${String(practical.length)} practical questions passed`,
    ...trick.map((question) => `Trick question: ${verdictOf(question)}`),
  ];
}

/** The markdown transcript the driver grades (M5 D5): the header, the
 * plain answers first, then every question's details with its verdict
 * line. */
export function renderCapabilityReport(run: CapabilityRun): string {
  const calls = run.questions.reduce((sum, question) => sum + question.calls, 0);
  const header = [
    '# Capability run',
    '',
    `Mechanical checks: ${run.pass ? 'PASS' : 'FAIL'}`,
    `Driver verdict: ${PENDING_VERDICT} (grading per prds/capability-test.md, one line per answered question under Details)`,
    ...tallyLinesOf(run),
    `Model: ${run.model}`,
    `Data: ${run.labels.join(', ')}`,
    `Reference pins: ${run.referencePins ?? 'none'}`,
    `Started: ${run.startedAt}`,
    `Total calls: ${String(calls)}`,
  ];
  return [
    ...header,
    '',
    '## Answers',
    '',
    ...run.questions.map(answerSectionOf),
    '',
    '## Details',
    '',
    ...run.questions.map(detailsSectionOf),
  ].join('\n');
}
