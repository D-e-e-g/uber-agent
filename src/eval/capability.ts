import {
  ANSWERS_HEADING,
  CHECKS_HEADING,
  CHECKS_TABLE_HEADER,
  CHECKS_TABLE_RULE,
  DETAILS_HEADING,
  FENCE,
  PENDING_HEADER_LINE,
  PENDING_VERDICT,
  VERDICT_HEADING,
  checkRowOf,
  questionHeadingOf as questionHeading,
} from './transcriptShape.js';
import {
  CutTurnError,
  evidenceLineOf,
  RecordedProviderError,
  renderAnswer,
  renderDetails,
  runTurn,
  TurnError,
  type RecordedModelCall,
  type RejectedReply,
  type TurnOutcome,
} from '../agent/chatLoop.js';
import {
  MAX_QUERIES_PER_TURN,
  citedOkOf,
  isUngrounded,
  renderTrustLines,
  stripControlCharacters,
  type CheckedAnswer,
  type ExecutedQuery,
  type Trust,
} from '../agent/protocol.js';
import type { QueryDb } from '../agent/queryDb.js';
import {
  LlmError,
  type AdapterMessage,
  type LlmAdapter,
  type ToolRequest,
} from '../llm/adapter.js';
import { matchesCell, numbersInText, type PrintedNumber } from '../agent/numbersInText.js';
import {
  referenceOf,
  type QuestionReference,
  type ReferenceFact,
  type ReferenceSet,
} from './references.js';
import { numberWordsLineOf, numberWordsTallyLineOf } from './numberWords.js';
import { trustDetailOf, trustProblems } from './trustCheck.js';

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
//   the model's accepted answer and can fail (M5 D2): grounded, the trust
//   word honest against the cited rows and the question's expectation,
//   caveats present, zone answers labelled by quality, and - over one data
//   dir carrying its pins - the pinned reference facts carried (M5 Task
//   15). What the loop enforces (counts on aggregates, thin groups not
//   ranked, and since 2026-10-19 every printed number a cited cell or in
//   the question) is measured by the rejected replies instead: their count
//   on the Calls line and their reasons under "Rejected replies". Process
//   grading (confounders named,
//   active vs real shift kept apart) is the driver's, recorded in the
//   transcript under his verdict.
// - expected trust: the trust words a question allows where the honest word
//   is structural for any dataset: dead sessions were never captured, so
//   not-in-data. Absent, any word honest against the rows passes. No
//   question bars a word the rows can give (his ruling of 2026-11-25: the
//   trust word says how thick the rows behind an answer were, and has
//   nothing to do with the question asked).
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
  /** True for a held-out question: counted apart in the transcript tally
   * and never used to tune prompts, examples or meaning entries. Its checks
   * still count: a held-out failure fails the run like any other. */
  readonly heldOut?: boolean;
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
  'grounded' | 'trustHonest' | 'caveatsPresent' | 'zoneQualityLabelled' | 'referenceNumbers';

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
  /** Why each rejected reply was sent back, answered or not. */
  readonly rejections: readonly RejectedReply[];
  /** Model calls that reported a record, answered or not. Empty when the
   * adapter reported none. */
  readonly modelCalls: readonly RecordedModelCall[];
  readonly checks: readonly CheckResult[];
}

export interface CapabilityRun {
  readonly model: string;
  /** The question set the run asked (questionSets.ts; a plain string here
   * because questionSets.ts imports this module). */
  readonly questionSet: string;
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
  /** The name of the set the questions come from; the capability set
   * when absent. */
  readonly questionSet?: string;
  readonly questions?: readonly CapabilityQuestion[];
  readonly now?: () => Date;
  /** Called after each question with the run so far, so a paid transcript
   * is on disk before the next question starts. */
  readonly onQuestion?: (run: CapabilityRun) => void | Promise<void>;
}

// --- mechanical checks ---

const ZONE_COLUMNS: ReadonlySet<string> = new Set(['dropoff_zone', 'pickup_zone']);
/** A zone column read under an alias still makes a zone answer (fails closed). */
const ZONE_SQL_PATTERN = /\b(?:dropoff|pickup)_zone\b/i;
const ZONE_QUALITY_COLUMN = 'zone_quality';

/** The chat's rule (protocol's isUngrounded): no evidence is ungrounded,
 * unless the word is not-in-data. */
function checkGrounded(outcome: TurnOutcome): CheckResult {
  const { answer } = outcome;
  const count = answer.evidence.length;
  if (count === 0 && answer.missing !== null) {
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

/** The trust word must be honest against the cited rows and inside the
 * question's expectation. */
function checkTrustHonest(outcome: TurnOutcome, question: CapabilityQuestion): CheckResult {
  const problems = trustProblems(outcome, question.expectedTrust);
  return {
    name: 'trustHonest',
    pass: problems.length === 0,
    detail: problems.length === 0 ? trustDetailOf(outcome) : problems.join('; '),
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
  const cited = citedOkOf(outcome.answer, outcome.queries);
  const citesZones = cited.some(
    (query) =>
      query.result.columns.some((c) => ZONE_COLUMNS.has(c)) || ZONE_SQL_PATTERN.test(query.sql),
  );
  if (!citesZones) {
    return { name: 'zoneQualityLabelled', pass: true, detail: 'no zone column cited' };
  }
  const pass = cited.some((query) => query.result.columns.includes(ZONE_QUALITY_COLUMN));
  return {
    name: 'zoneQualityLabelled',
    pass,
    detail: pass
      ? `${ZONE_QUALITY_COLUMN} column cited beside the zone`
      : `a zone answer cites no ${ZONE_QUALITY_COLUMN} column: select it beside the zone so the quality is a cell, not a word`,
  };
}

const REFERENCE_SKIPPED = 'skipped (no reference pins for this data)';

/** The numbers an answer states as fields: its text (by the numbers-in-text
 * rule: printed precision, cents shown in dollars, a share shown in
 * percent) and, apart, its sample's n (a whole count). */
interface PrintedNumbers {
  readonly text: readonly PrintedNumber[];
  readonly sample: readonly PrintedNumber[];
}

function printedNumbersOf(answer: CheckedAnswer): PrintedNumbers {
  const sample =
    answer.sample === null
      ? []
      : [{ raw: String(answer.sample.n), value: answer.sample.n, decimals: 0 }];
  return { text: numbersInText(answer.answer), sample };
}

/** A fact is carried when any number the answer states matches any of its
 * pinned values; a count pin is carried by the sample's n as well as by
 * the text (his ruling (b) of 2026-10-27), a value pin by the text alone. */
function isCarried(fact: ReferenceFact, printed: PrintedNumbers): boolean {
  const candidates = fact.kind === 'count' ? [...printed.text, ...printed.sample] : printed.text;
  return fact.anyOf.some((pinned) =>
    candidates.some((number) => matchesCell(number, pinned.value)),
  );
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
  const { trust } = outcome.answer;
  const trustProblem = reference.trust.includes(trust)
    ? []
    : [`trust ${trust} but the pinned data expects ${reference.trust.join(' or ')}`];
  const printed = printedNumbersOf(outcome.answer);
  const missing = reference.facts
    .filter((fact) => !isCarried(fact, printed))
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
      completeWithTools: (
        system: string,
        messages: readonly AdapterMessage[],
        request: ToolRequest,
      ) => {
        calls += 1;
        return adapter.completeWithTools(system, messages, request);
      },
    },
    calls: () => calls,
  };
}

/** A turn that ended on the cap is the provider's failure, with the turn's
 * record (queries, rejections, cuts) kept beside it. */
function recordError(error: unknown): RecordedError {
  if (error instanceof TurnError) return { kind: 'turn', message: error.message };
  if (error instanceof CutTurnError) return { kind: 'provider', message: error.message };
  if (error instanceof LlmError) return { kind: 'provider', message: error.message };
  return { kind: 'harness', message: error instanceof Error ? error.message : String(error) };
}

/** What a failed turn still holds: queries, cuts, rejections, recorded calls. */
function carriedOf(error: unknown): {
  readonly queries: readonly ExecutedQuery[];
  readonly truncatedReplies: number;
  readonly rejections: readonly RejectedReply[];
  readonly modelCalls: readonly RecordedModelCall[];
} {
  if (
    error instanceof TurnError ||
    error instanceof CutTurnError ||
    error instanceof RecordedProviderError
  ) {
    return {
      queries: error.queries,
      truncatedReplies: error.truncatedReplies,
      rejections: error.rejections,
      modelCalls: error.modelCalls,
    };
  }
  return { queries: [], truncatedReplies: 0, rejections: [], modelCalls: [] };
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
      rejections: outcome.rejections,
      modelCalls: outcome.modelCalls,
      checks: checkAnswerMechanically(outcome, question, options.references?.questions),
    };
  } catch (error: unknown) {
    const record = carriedOf(error);
    return {
      question,
      outcome: null,
      error: recordError(error),
      failedTurnQueries: record.queries,
      calls: counting.calls(),
      truncatedReplies: record.truncatedReplies,
      rejections: record.rejections,
      modelCalls: record.modelCalls,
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

function runOf(
  options: CapabilityEvalOptions,
  startedAt: string,
  questions: readonly QuestionRun[],
): CapabilityRun {
  return {
    model: options.model,
    questionSet: options.questionSet ?? 'capability',
    labels: options.labels,
    referencePins: options.references?.source ?? null,
    startedAt,
    questions,
    pass: questions.every(questionPassed),
  };
}

/** Ask every question in its own fresh session, in order. */
export async function runCapabilityEval(options: CapabilityEvalOptions): Promise<CapabilityRun> {
  const startedAt = (options.now ?? (() => new Date()))().toISOString();
  let questions: readonly QuestionRun[] = [];
  for (const question of options.questions ?? CAPABILITY_QUESTIONS) {
    questions = [...questions, await askQuestion(question, options)];
    await options.onQuestion?.(runOf(options, startedAt, questions));
  }
  return runOf(options, startedAt, questions);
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
  return [`${FENCE}text`, text.replaceAll(FENCE, '` ` `'), FENCE];
}

function checksTableOf(checks: readonly CheckResult[]): string[] {
  return [
    CHECKS_TABLE_HEADER,
    CHECKS_TABLE_RULE,
    ...checks.map((check) => checkRowOf(check.name, check.pass, check.detail)),
  ];
}

function questionHeadingOf(run: QuestionRun): string {
  return questionHeading(run.question.number, run.question.title);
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
    queriesLineOf(run.failedTurnQueries.length),
    ...queries,
    ...modelCallSection(run.modelCalls),
    ...rejectionLinesOf(run),
    '',
    '#### Error',
    '',
    `${errorKindOf(run)}: ${stripControlCharacters(run.error?.message ?? '')}`,
    '',
    VERDICT_HEADING,
    '',
    PENDING_VERDICT,
  ];
}

/** A reply cut at the cap and asked for again is named on the Calls line,
 * answered or not, since it is the one cost no check shows. */
function cutsSuffixOf(run: QuestionRun): string {
  return run.truncatedReplies === 0
    ? ''
    : `, replies cut at the cap: ${String(run.truncatedReplies)}`;
}

/** The rejected replies, one numbered line each with the problems the
 * model was sent back with; nothing when none was rejected. */
function rejectionLinesOf(run: QuestionRun): string[] {
  if (run.rejections.length === 0) return [];
  return [
    '',
    '#### Rejected replies',
    '',
    ...run.rejections.flatMap((rejection, index) => [
      `${String(index + 1)}. ${rejection.problems.map((problem) => stripControlCharacters(problem)).join('; ')}`,
      ...rejectedReplyLinesOf(rejection.reply),
    ]),
  ];
}

/** The rejected reply itself, fenced and indented under its problems so
 * it stays inside the list item and cannot break the transcript. */
function rejectedReplyLinesOf(reply: string): string[] {
  const fenced = fencedText(reply).join('\n').split('\n');
  return ['', ...fenced.map((line) => `   ${line}`)];
}

/** How many of the query budget the question used, so the limit is set
 * by evidence (his order of 2026-10-20). */
function queriesLineOf(used: number): string {
  return `Queries: ${String(used)} of ${String(MAX_QUERIES_PER_TURN)}`;
}

function queriesUsedOf(run: QuestionRun): number {
  return run.outcome?.queries.length ?? run.failedTurnQueries.length;
}

function oneSqlLine(sql: string): string {
  return stripControlCharacters(sql.replace(/\s+/g, ' ')).trim();
}

/** One recorded call: stop reason, usage, the thinking text (empty when
 * the API omitted it), and the query's rows or its error. */
function modelCallLines(call: RecordedModelCall, index: number): string[] {
  const { record } = call;
  const thinkingTokens = record.thinkingTokens === null ? 'none' : String(record.thinkingTokens);
  const lines = [
    `##### Call ${String(index + 1)}: ${call.kind}`,
    `stop_reason: ${record.stopReason ?? 'none'}`,
    `stop_details: ${record.stopDetails ?? 'none'}`,
    `usage: input_tokens=${String(record.inputTokens)} output_tokens=${String(record.outputTokens)} thinking_tokens=${thinkingTokens}`,
    'thinking:',
    ...fencedText(stripControlCharacters(record.thinking, true)),
  ];
  if (call.query !== null) {
    lines.push(`query ${call.query.id}: ${oneSqlLine(call.query.sql)}`);
    if (call.query.result.ok) {
      lines.push('rows:', ...fencedText(JSON.stringify(call.query.result.rows, null, 2)));
    } else {
      lines.push(`error: ${stripControlCharacters(call.query.result.message)}`);
    }
  } else if (call.error !== null) {
    lines.push(`error: ${stripControlCharacters(call.error)}`);
  }
  if (call.kind === 'answer') lines.push('answer: accepted');
  return lines;
}

function modelCallSection(calls: readonly RecordedModelCall[]): string[] {
  if (calls.length === 0) return [];
  return [
    '',
    '#### Model calls',
    '',
    ...calls.flatMap((call, index) => modelCallLines(call, index)),
  ];
}

function callsLineOf(run: QuestionRun, outcome: TurnOutcome): string {
  return `Calls: ${String(run.calls)}, rejected replies: ${String(outcome.rejectedReplies)}${cutsSuffixOf(run)}`;
}

function outcomeDetailsOf(run: QuestionRun, outcome: TurnOutcome): string[] {
  const queries = outcome.queries.length === 0 ? ['none'] : outcome.queries.flatMap(queryLinesOf);
  return [
    callsLineOf(run, outcome),
    queriesLineOf(outcome.queries.length),
    ...renderTrustLines(outcome.answer),
    numberWordsLineOf(outcome.answer.answer),
    '',
    '#### Queries',
    '',
    ...queries,
    ...modelCallSection(run.modelCalls),
    ...rejectionLinesOf(run),
    '',
    '#### Why',
    '',
    ...fencedText(renderDetails(outcome)),
    '',
    CHECKS_HEADING,
    '',
    ...checksTableOf(run.checks),
    '',
    VERDICT_HEADING,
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

/** The tally lines: the practical questions counted, the held-out ones
 * (when the set has any) counted apart, the trick question (when the run
 * asked one) reported by its verdict. */
function tallyLinesOf(run: CapabilityRun): string[] {
  const practical = run.questions.filter(
    (question) => !question.question.evalOnly && question.question.heldOut !== true,
  );
  const heldOut = run.questions.filter((question) => question.question.heldOut === true);
  const trick = run.questions.filter((question) => question.question.evalOnly);
  const countOf = (questions: readonly QuestionRun[]): string =>
    `${String(questions.filter(questionPassed).length)} of ${String(questions.length)}`;
  return [
    `${countOf(practical)} practical questions passed`,
    ...(heldOut.length === 0
      ? []
      : [`${countOf(heldOut)} held-out questions passed (reported apart, never tuned on)`]),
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
    PENDING_HEADER_LINE,
    ...tallyLinesOf(run),
    `Model: ${run.model}`,
    `Question set: ${run.questionSet}`,
    `Data: ${run.labels.join(', ')}`,
    `Reference pins: ${run.referencePins ?? 'none'}`,
    `Started: ${run.startedAt}`,
    `Total calls: ${String(calls)}`,
    `Most queries in one question: ${String(Math.max(0, ...run.questions.map(queriesUsedOf)))} of ${String(MAX_QUERIES_PER_TURN)}`,
    numberWordsTallyLineOf(
      run.questions.flatMap((question) =>
        question.outcome === null ? [] : [question.outcome.answer.answer],
      ),
    ),
  ];
  return [
    ...header,
    '',
    ANSWERS_HEADING,
    '',
    ...run.questions.map(answerSectionOf),
    '',
    DETAILS_HEADING,
    '',
    ...run.questions.map(detailsSectionOf),
  ].join('\n');
}
