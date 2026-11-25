import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  LlmError,
  type AdapterMessage,
  type Completion,
  type LlmAdapter,
  type ModelCallRecord,
  type ToolCall,
  type ToolRequest,
} from '../llm/adapter.js';
import {
  ANSWER_TOOL,
  MAX_QUERIES_PER_TURN,
  MAX_REPLY_ATTEMPTS,
  TEXT_REPLY_PROBLEM,
  boundedModelText,
  buildRetryFeedback,
  checkAnswer,
  isUngrounded,
  queryToolOf,
  readToolCall,
  renderToolResult,
  renderTrustLines,
  stripControlCharacters,
  type CheckedAnswer,
  type ExecutedQuery,
} from './protocol.js';
import { MAX_RESULT_ROWS, type QueryDb } from './queryDb.js';
import { RECOMMEND_TOOL, RECOMMEND_TOOL_NAME, runRecommendCall } from '../recommend/chatTool.js';
import { guardSampleSize } from './sampleSize.js';
import { untimedDaysOf, untimedRefusalOf, withUntimedNote } from './untimedDays.js';

// The chat: a session of turns over one read-only database. One turn is the
// model and its tools (query, recommend, answer: protocol.ts) going back and forth
// until the model answers or the turn runs out of patience. Mirrors the
// extraction retry loop: every reply is replayed as an assistant turn, and
// what the harness has to say about it (a tool result or a refusal)
// follows as a user turn, so the model sees its own history. The tools go
// on the provider request (his order of 2026-10-20), so a reply is a tool
// call the adapter hands back typed, never an envelope parsed out of text.
//
// Vocabulary
// - rejected reply: a reply the harness would not act on - text with no
//   tool call, a call with an input off its schema, an answer that failed
//   its checks, or a query past the budget. Each one costs an attempt; at
//   the limit the turn fails loudly. Every rejection's problems and the
//   reply itself are kept on the outcome (and on the error), so a
//   transcript can say what the model was sent back for: the pass of
//   2026-10-17 lost that evidence to a bare count. A rejected tool call is
//   answered with its own tool result, flagged as an error, since the
//   provider expects one result per call.
// - executed query: a query reply within budget, run through the read-only
//   database and the sample-size guard. A failing query is still executed:
//   its failure goes back as the tool result and costs no attempt.
// - query budget: the most queries one turn may run (MAX_QUERIES_PER_TURN).
// - cut reply: a reply the provider cut at its output cap (LlmError kind
//   truncated): a thinking runaway, sporadic (about 4% of calls in the
//   paid passes of 2026-10-16) and bound to no budget. The cap policy (his
//   order of 2026-10-20, after Q10 of the fifth snapshot pass was cut three
//   times on the same request; the changed request made valid on his OK of
//   2026-10-26, step 5): the same request once more, then one changed
//   request that carries the cut note (a system note telling the model its
//   last reply ran past the cap, so it runs one query or answers now) and
//   no task budget, thinking and the tool choice untouched since Sonnet 5
//   rejects thinking off and a forced tool with a 400; then the turn ends
//   in a CutTurnError that carries the cut count. Counted apart from
//   rejected replies: a cut costs no attempt, since the model never
//   answered.
// - query id: `q<number>`, numbered from firstQueryNumber so ids stay unique
//   across a session (an answer may cite only its own turn's queries). A
//   provider error loses its turn's queries, so the next turn may reuse
//   their numbers; harmless, since evidence never reaches across turns.
// - session memory: each finished turn is carried forward as the question
//   and, as the assistant's prose, the answer, its trust line and the SQL
//   of the queries it cited - never result rows, never an envelope (the
//   tool call is the channel, so a JSON object in prose is the shape the
//   contract refuses) - so follow-ups resolve and each carried turn is
//   small (the session itself is unbounded; MVP). Nothing is written to
//   disk; a new process starts empty.
// - ungrounded line: the line an answer citing no query is printed under -
//   except a not-in-data answer, the one honest ungrounded answer
//   (protocol's isUngrounded).
// - trust line: `Trust: <word> - <n> <unit> (<slice>)` (the word with its
//   share under partly thin: `partly thin: 1 of 3`), or `- nothing
//   cited` for a null sample, rendered by code from the computed word and
//   the sample fields, right after the answer text, then `Not in the data:
//   <measurement>` when the answer names one.
//   The answer and its trust line are all the chat prints for a turn (the
//   oracle shape, M5 Task 13).
// - details: what the answer rests on - caveats, the evidence footer with
//   the guard's verdicts, the ranking - printed only when the driver types
//   `why`, for the last accepted answer of the session. `why` is a session
//   command: no model call, never carried into the history. An errored
//   turn clears the last answer, so `why` never explains a stale one.
// - startup banner: what was loaded, printed once before the first prompt.
// Every model-written string is stripped of control characters before it
// reaches the terminal: the model proposes text, the harness decides what
// the terminal sees.

export interface TurnOptions {
  readonly adapter: LlmAdapter;
  readonly db: QueryDb;
  readonly system: string;
  /** Prior turns of this session, placed in front of the question. */
  readonly history: readonly AdapterMessage[];
  readonly question: string;
  readonly maxAttempts?: number;
  readonly maxQueries?: number;
  readonly firstQueryNumber?: number;
  /** The clock a recommend call reads "today" from; the system's when not
   * given. */
  readonly now?: () => Date;
}

/** The most of a rejected reply the record keeps, so a transcript shows
 * what the model wrote without carrying a runaway. */
export const MAX_REJECTED_REPLY_CHARS = 400;

/** Why one reply was rejected: the problems the model was sent back with,
 * and the reply itself (control characters stripped, cut at
 * MAX_REJECTED_REPLY_CHARS), so the evidence of a miss is never lost. */
export interface RejectedReply {
  readonly problems: readonly string[];
  readonly reply: string;
}

/** One model call as the transcript keeps it: the provider's stop reason,
 * usage and thinking, plus the query it ran or the error it produced
 * (malformed: a reply the adapter could not read as one tool call or text).
 * Absent when the adapter did not report a record (the scripted double). */
export interface RecordedModelCall {
  readonly record: ModelCallRecord;
  readonly kind: 'query' | 'answer' | 'rejected' | 'cut' | 'malformed';
  readonly query: ExecutedQuery | null;
  readonly error: string | null;
}

export interface TurnOutcome {
  /** The answer with the trust word the harness computed for it. */
  readonly answer: CheckedAnswer;
  readonly queries: readonly ExecutedQuery[];
  readonly rejectedReplies: number;
  /** The rejections in order, one per rejected reply. */
  readonly rejections: readonly RejectedReply[];
  /** Replies the provider cut at its cap and the turn asked for again. */
  readonly truncatedReplies: number;
  /** Every model call of the turn that reported a record, in order. */
  readonly modelCalls: readonly RecordedModelCall[];
}

/** How many times one call is made again after a cut reply: once with the
 * same request, once with the changed request (his order of 2026-10-20; a
 * third cut is the error). */
export const CAP_RETRIES = 2;
/** The request made after the identical resample was cut too: the same
 * request with the cut note and no task budget. */
export const CHANGED_REQUEST_AFTER_CUTS = 1;
/** The note the changed request carries, as a system block. */
export const CUT_NOTE =
  'Your last reply ran past the output cap before it ended. Do not plan at length. If no query has run this turn, run one query now; otherwise answer now from the rows you already have.';

/** The tools the turn registers on every request, the query tool's
 * description carrying this turn's budget. */
function turnToolsOf(maxQueries: number) {
  return [queryToolOf(maxQueries, MAX_RESULT_ROWS), RECOMMEND_TOOL, ANSWER_TOOL];
}

/** Raised when the provider cut the reply at its cap on every try of the
 * cap policy: the turn ends with no answer, and the cuts are counted. */
export class CutTurnError extends Error {
  readonly truncatedReplies: number;
  readonly queries: readonly ExecutedQuery[];
  readonly rejections: readonly RejectedReply[];
  readonly modelCalls: readonly RecordedModelCall[];

  constructor(
    cause: LlmError,
    truncatedReplies: number,
    queries: readonly ExecutedQuery[],
    rejections: readonly RejectedReply[],
    modelCalls: readonly RecordedModelCall[] = [],
  ) {
    super(cause.message);
    this.name = 'CutTurnError';
    this.truncatedReplies = truncatedReplies;
    this.queries = queries;
    this.rejections = rejections;
    this.modelCalls = modelCalls;
  }
}

/** A provider error with what the turn had gathered by then: the queries,
 * the rejections, the cuts and the recorded calls (a cut's or a malformed
 * reply's thinking) survive the failure. Still an LlmError of the cause's
 * kind, with the cause attached, so the chat treats it as a provider
 * failure and does not spend query ids. */
export class RecordedProviderError extends LlmError {
  readonly queries: readonly ExecutedQuery[];
  readonly rejections: readonly RejectedReply[];
  readonly truncatedReplies: number;
  readonly modelCalls: readonly RecordedModelCall[];

  constructor(
    cause: LlmError,
    queries: readonly ExecutedQuery[],
    rejections: readonly RejectedReply[],
    truncatedReplies: number,
    modelCalls: readonly RecordedModelCall[],
  ) {
    super(cause.kind, cause.message, cause.record, { cause });
    this.name = 'RecordedProviderError';
    this.queries = queries;
    this.rejections = rejections;
    this.truncatedReplies = truncatedReplies;
    this.modelCalls = modelCalls;
  }
}

/** Raised when the model still has no accepted answer at the attempt limit. */
export class TurnError extends Error {
  readonly attempts: number;
  readonly problems: readonly string[];
  /** The queries the turn ran before giving up, so their ids stay spent. */
  readonly queries: readonly ExecutedQuery[];
  /** Replies cut at the cap and asked for again before the turn failed. */
  readonly truncatedReplies: number;
  /** Every rejection of the turn, in order; `problems` is the last one's. */
  readonly rejections: readonly RejectedReply[];
  readonly modelCalls: readonly RecordedModelCall[];

  constructor(
    rejections: readonly RejectedReply[],
    queries: readonly ExecutedQuery[],
    truncatedReplies = 0,
    modelCalls: readonly RecordedModelCall[] = [],
  ) {
    const problems = rejections.at(-1)?.problems ?? [];
    super(`no accepted answer after ${String(rejections.length)} attempts: ${problems.join('; ')}`);
    this.name = 'TurnError';
    this.attempts = rejections.length;
    this.problems = problems;
    this.queries = queries;
    this.truncatedReplies = truncatedReplies;
    this.rejections = rejections;
    this.modelCalls = modelCalls;
  }
}

/** What the harness decided about one reply. */
type Verdict =
  | { readonly kind: 'answer'; readonly answer: CheckedAnswer }
  | { readonly kind: 'executed'; readonly query: ExecutedQuery }
  | { readonly kind: 'rejected'; readonly problems: readonly string[] };

interface TurnState {
  readonly messages: readonly AdapterMessage[];
  readonly queries: readonly ExecutedQuery[];
  readonly rejections: readonly RejectedReply[];
  readonly truncated: number;
  readonly modelCalls: readonly RecordedModelCall[];
}

function isCutReply(error: unknown): boolean {
  return error instanceof LlmError && error.kind === 'truncated';
}

function maxQueriesOf(options: TurnOptions): number {
  return options.maxQueries ?? MAX_QUERIES_PER_TURN;
}

/** The request for the try after `cuts` cut replies: the turn's request
 * for the first resample, the changed request (the cut note) after that. */
function requestAfterCuts(cuts: number, options: TurnOptions): ToolRequest {
  const tools = turnToolsOf(maxQueriesOf(options));
  return cuts <= CHANGED_REQUEST_AFTER_CUTS ? { tools } : { tools, cutNote: CUT_NOTE };
}

function recordedCuts(records: readonly ModelCallRecord[]): RecordedModelCall[] {
  return records.map((record) => ({ record, kind: 'cut', query: null, error: null }));
}

/** The record of a failed call that was not a cut (a malformed reply), as
 * the transcript keeps it; [] when the failure carried no record. */
function recordedFailure(error: LlmError): RecordedModelCall[] {
  if (error.record === null || isCutReply(error)) return [];
  return [{ record: error.record, kind: 'malformed', query: null, error: error.message }];
}

/** The call's record joined to what the harness did with the reply.
 * Null when the adapter reported no record. */
function recordedCall(completion: Completion, verdict: Verdict): RecordedModelCall | null {
  const record = completion.record;
  if (record === undefined) return null;
  if (verdict.kind === 'executed') {
    const error = verdict.query.result.ok ? null : verdict.query.result.message;
    return { record, kind: 'query', query: verdict.query, error };
  }
  if (verdict.kind === 'answer') return { record, kind: 'answer', query: null, error: null };
  return { record, kind: 'rejected', query: null, error: verdict.problems.join('; ') };
}

/** What the cap policy ended with: the reply, or the provider error that
 * stopped it (a cut on the last try, or any other failure). Both carry the
 * cuts taken and the record of each cut that had one, so no thinking is
 * dropped. Anything that is not a provider error propagates as thrown. */
type CapRetryResult =
  | {
      readonly kind: 'reply';
      readonly completion: Completion;
      readonly cuts: number;
      readonly cutRecords: readonly ModelCallRecord[];
    }
  | {
      readonly kind: 'failed';
      readonly error: LlmError;
      readonly cuts: number;
      readonly cutRecords: readonly ModelCallRecord[];
    };

/** The model's reply to the messages under the cap policy. */
async function completeWithCapRetry(
  state: TurnState,
  options: TurnOptions,
): Promise<CapRetryResult> {
  let cutRecords: readonly ModelCallRecord[] = [];
  for (let cuts = 0; ; cuts += 1) {
    try {
      const completion = await options.adapter.completeWithTools(
        options.system,
        state.messages,
        requestAfterCuts(cuts, options),
      );
      return { kind: 'reply', completion, cuts, cutRecords };
    } catch (error: unknown) {
      if (!(error instanceof LlmError)) throw error;
      if (!isCutReply(error)) return { kind: 'failed', error, cuts, cutRecords };
      if (error.record !== null) cutRecords = [...cutRecords, error.record];
      if (cuts >= CAP_RETRIES) return { kind: 'failed', error, cuts: cuts + 1, cutRecords };
    }
  }
}

/** The refusal of a query or a recommendation past the turn's budget;
 * null while there is budget left. */
function spentBudget(state: TurnState, options: TurnOptions): Verdict | null {
  const maxQueries = maxQueriesOf(options);
  if (state.queries.length < maxQueries) return null;
  return {
    kind: 'rejected',
    problems: [`query budget of ${String(maxQueries)} queries per turn is spent; answer now`],
  };
}

/** A recommend call: the recommendation code works out for the day, kept
 * as one of the turn's results under the next id. */
function judgeRecommend(call: ToolCall, state: TurnState, options: TurnOptions): Verdict {
  const id = `q${String((options.firstQueryNumber ?? 1) + state.queries.length)}`;
  const outcome = runRecommendCall(call.input, options.db, options.now ?? (() => new Date()), id);
  return outcome.ok
    ? { kind: 'executed', query: outcome.query }
    : { kind: 'rejected', problems: outcome.problems };
}

function judgeCall(call: ToolCall, state: TurnState, options: TurnOptions): Verdict {
  if (call.name === RECOMMEND_TOOL_NAME) {
    return spentBudget(state, options) ?? judgeRecommend(call, state, options);
  }
  const read = readToolCall(call);
  if (!read.ok) return { kind: 'rejected', problems: read.problems };
  if (read.action === 'answer') {
    const check = checkAnswer(read.answer, state.queries, options.question);
    return check.ok
      ? { kind: 'answer', answer: check.answer }
      : { kind: 'rejected', problems: check.problems };
  }
  const spent = spentBudget(state, options);
  if (spent !== null) return spent;
  const untimed = untimedDaysOf(options.db);
  const refusal = untimedRefusalOf(read.sql, untimed);
  if (refusal !== null) return { kind: 'rejected', problems: [refusal] };
  const id = `q${String((options.firstQueryNumber ?? 1) + state.queries.length)}`;
  const guarded = guardSampleSize(read.sql, options.db.runQuery(read.sql));
  const result = withUntimedNote(read.sql, guarded, untimed);
  return { kind: 'executed', query: { id, sql: read.sql, result } };
}

function judgeCompletion(completion: Completion, state: TurnState, options: TurnOptions): Verdict {
  if (completion.kind === 'text') return { kind: 'rejected', problems: [TEXT_REPLY_PROBLEM] };
  return judgeCall(completion.call, state, options);
}

/** The reply as the record keeps it: the tool call as JSON, or the text. */
function recordedReplyOf(completion: Completion): string {
  const text =
    completion.kind === 'tool_call'
      ? `${completion.call.name}(${JSON.stringify(completion.call.input)})`
      : completion.text;
  return boundedModelText(text, MAX_REJECTED_REPLY_CHARS, true);
}

/** What goes back to the model: a tool result for a tool call (the
 * provider expects one per call), a plain user turn for a text reply. */
function replyTo(completion: Completion, content: string, isError: boolean): AdapterMessage {
  if (completion.kind === 'tool_call') {
    return {
      role: 'user',
      text: '',
      toolResult: { callId: completion.call.id, content, isError },
    };
  }
  return { role: 'user', text: content };
}

/** The state after a reply that did not end the turn. */
function advance(
  state: TurnState,
  completion: Completion,
  verdict: Exclude<Verdict, { kind: 'answer' }>,
): TurnState {
  if (verdict.kind === 'executed') {
    return {
      ...state,
      messages: [
        ...state.messages,
        completion.message,
        replyTo(completion, renderToolResult(verdict.query), !verdict.query.result.ok),
      ],
      queries: [...state.queries, verdict.query],
    };
  }
  return {
    ...state,
    messages: [
      ...state.messages,
      completion.message,
      replyTo(completion, buildRetryFeedback(verdict.problems), true),
    ],
    rejections: [
      ...state.rejections,
      { problems: verdict.problems, reply: recordedReplyOf(completion) },
    ],
  };
}

/** Run one turn: ask, judge, feed back, until an accepted answer or the
 * attempt limit. */
export async function runTurn(options: TurnOptions): Promise<TurnOutcome> {
  const maxAttempts = options.maxAttempts ?? MAX_REPLY_ATTEMPTS;
  let state: TurnState = {
    messages: [...options.history, { role: 'user', text: options.question }],
    queries: [],
    rejections: [],
    truncated: 0,
    modelCalls: [],
  };
  while (state.rejections.length < maxAttempts) {
    const result = await completeWithCapRetry(state, options);
    if (result.kind === 'failed') {
      const { error, cuts, cutRecords } = result;
      const modelCalls = [
        ...state.modelCalls,
        ...recordedCuts(cutRecords),
        ...recordedFailure(error),
      ];
      if (isCutReply(error)) {
        throw new CutTurnError(
          error,
          state.truncated + cuts,
          state.queries,
          state.rejections,
          modelCalls,
        );
      }
      throw new RecordedProviderError(
        error,
        state.queries,
        state.rejections,
        state.truncated + cuts,
        modelCalls,
      );
    }
    const { completion, cuts, cutRecords } = result;
    state = {
      ...state,
      truncated: state.truncated + cuts,
      modelCalls: [...state.modelCalls, ...recordedCuts(cutRecords)],
    };
    const verdict = judgeCompletion(completion, state, options);
    const recorded = recordedCall(completion, verdict);
    if (recorded !== null) state = { ...state, modelCalls: [...state.modelCalls, recorded] };
    if (verdict.kind === 'answer') {
      return {
        answer: verdict.answer,
        queries: state.queries,
        rejectedReplies: state.rejections.length,
        rejections: state.rejections,
        truncatedReplies: state.truncated,
        modelCalls: state.modelCalls,
      };
    }
    state = advance(state, completion, verdict);
  }
  throw new TurnError(state.rejections, state.queries, state.truncated, state.modelCalls);
}

// --- rendering ---

export const UNGROUNDED_LINE = 'UNGROUNDED: no query backs this answer';
const PROMPT = '> ';
const EXIT_COMMAND = 'exit';
const WHY_COMMAND = 'why';
const NO_ANSWER_YET_LINE = 'nothing to explain: no answer in this session yet';
const LAST_TURN_FAILED_LINE = 'nothing to explain: the last question got no answer';

function oneLine(sql: string): string {
  return stripControlCharacters(sql.replace(/\s+/g, ' ')).trim();
}

function rowCountOf(count: number): string {
  return `${String(count)} ${count === 1 ? 'row' : 'rows'}`;
}

/** The evidence footer line of one cited query: id, row count, the guard's
 * verdicts (truncated, thin rows by 1-based position), and the SQL. */
export function evidenceLineOf(query: ExecutedQuery): string {
  const { id, result } = query;
  if (!result.ok) return `${id} failed: ${stripControlCharacters(result.message)}`;
  const notes = [rowCountOf(result.rows.length)];
  if (result.truncated) notes.push('truncated');
  if (result.thinRows.length > 0) {
    notes.push(`thin: ${result.thinRows.map((index) => String(index + 1)).join(', ')}`);
  }
  return `${id} (${notes.join(', ')}): ${oneLine(query.sql)}`;
}

function citedQueriesOf(outcome: TurnOutcome): ExecutedQuery[] {
  return [...new Set(outcome.answer.evidence)].flatMap((id) => {
    const query = outcome.queries.find((candidate) => candidate.id === id);
    return query === undefined ? [] : [query];
  });
}

function rankedLabelOf(group: string | number | null): string {
  return group === null ? 'not known (NULL)' : stripControlCharacters(String(group));
}

/** The answer as the driver reads it: the ungrounded line when no query
 * backs it, the text, the trust line with the sample size. */
export function renderAnswer(outcome: TurnOutcome): string {
  const { answer } = outcome;
  return [
    ...(isUngrounded(answer) ? [UNGROUNDED_LINE] : []),
    stripControlCharacters(answer.answer, true),
    ...renderTrustLines(answer),
  ].join('\n');
}

/** What the answer rests on, for `why`: the caveats, the evidence footer
 * (cited queries with their guard verdicts), the ranking. */
export function renderDetails(outcome: TurnOutcome): string {
  const { answer } = outcome;
  const cited = citedQueriesOf(outcome);
  const caveats =
    answer.caveats.length === 0
      ? ['Caveats: none']
      : ['Caveats:', ...answer.caveats.map((caveat) => `- ${stripControlCharacters(caveat)}`)];
  const evidence =
    cited.length === 0 ? ['Evidence: none'] : ['Evidence:', ...cited.map(evidenceLineOf)];
  const ranked =
    answer.ranked.length === 0
      ? []
      : [
          'Ranked:',
          ...answer.ranked.map((entry) => `- ${rankedLabelOf(entry.group)} (n ${String(entry.n)})`),
        ];
  return [...caveats, ...evidence, ...ranked].join('\n');
}

/** What one finished turn adds to the session history: the question, then
 * the answer as prose with its trust line and the SQL it cited - never the
 * result rows, never an envelope. */
export function carryForward(question: string, outcome: TurnOutcome): readonly AdapterMessage[] {
  const { answer } = outcome;
  const citedSql = citedQueriesOf(outcome).map((query) => `${query.id}: ${oneLine(query.sql)}`);
  const prose = [stripControlCharacters(answer.answer, true), ...renderTrustLines(answer)].join(
    '\n',
  );
  const text = citedSql.length === 0 ? prose : `${prose}\n\n${citedSql.join('\n')}`;
  return [
    { role: 'user', text: question },
    { role: 'assistant', text },
  ];
}

// --- the session ---

export interface ChatOptions {
  readonly adapter: LlmAdapter;
  readonly db: QueryDb;
  readonly system: string;
  /** Lines; 'exit' or the end of the stream ends the session. */
  readonly input: Readable;
  /** Everything the session prints. */
  readonly output: Writable;
  readonly startupBanner?: string;
}

interface SessionState {
  readonly history: readonly AdapterMessage[];
  readonly nextQueryNumber: number;
  /** What `why` explains: the last accepted answer, or why there is none. */
  readonly last: TurnOutcome | 'none' | 'failed';
}

/** The errors a turn reports and survives; anything else propagates. */
function isReportedError(error: unknown): error is TurnError | CutTurnError | LlmError {
  return error instanceof TurnError || error instanceof CutTurnError || error instanceof LlmError;
}

async function askOnce(
  question: string,
  state: SessionState,
  options: ChatOptions,
): Promise<SessionState> {
  try {
    const outcome = await runTurn({
      adapter: options.adapter,
      db: options.db,
      system: options.system,
      history: state.history,
      question,
      firstQueryNumber: state.nextQueryNumber,
    });
    options.output.write(`${renderAnswer(outcome)}\n`);
    return {
      history: [...state.history, ...carryForward(question, outcome)],
      nextQueryNumber: state.nextQueryNumber + outcome.queries.length,
      last: outcome,
    };
  } catch (error: unknown) {
    if (!isReportedError(error)) throw error;
    options.output.write(`error: ${stripControlCharacters(error.message)}\n`);
    const spent = error instanceof LlmError ? 0 : error.queries.length;
    return { ...state, nextQueryNumber: state.nextQueryNumber + spent, last: 'failed' };
  }
}

/** The `why` command: the details of the last accepted answer, or one line
 * saying why there is none. Never a model call. */
function explainLast(state: SessionState): string {
  if (state.last === 'none') return NO_ANSWER_YET_LINE;
  if (state.last === 'failed') return LAST_TURN_FAILED_LINE;
  return renderDetails(state.last);
}

/** Run the session to completion: a prompt, a line, a turn (or `why`),
 * until 'exit' or the end of input. Provider and turn errors are printed
 * and the loop goes on; anything else propagates with the input released,
 * never a hang. */
export async function runChat(options: ChatOptions): Promise<void> {
  const { input, output } = options;
  if (options.startupBanner !== undefined) output.write(`${options.startupBanner}\n`);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    let state: SessionState = { history: [], nextQueryNumber: 1, last: 'none' };
    output.write(PROMPT);
    for await (const raw of lines) {
      const line = raw.trim();
      if (line === EXIT_COMMAND) return;
      if (line === WHY_COMMAND) output.write(`${explainLast(state)}\n`);
      else if (line !== '') state = await askOnce(line, state, options);
      output.write(PROMPT);
    }
    output.write('\n');
  } finally {
    lines.close();
  }
}
