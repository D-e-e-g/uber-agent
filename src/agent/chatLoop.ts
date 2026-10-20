import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { LlmError, type AdapterMessage, type LlmAdapter } from '../llm/adapter.js';
import {
  MAX_QUERIES_PER_TURN,
  MAX_REPLY_ATTEMPTS,
  buildRetryFeedback,
  checkAnswer,
  isUngrounded,
  parseReply,
  renderToolResult,
  stripControlCharacters,
  type AnswerEnvelope,
  type ExecutedQuery,
} from './protocol.js';
import type { QueryDb } from './queryDb.js';
import { guardSampleSize } from './sampleSize.js';

// The chat: a session of turns over one read-only database. One turn is the
// model and the query tool going back and forth until the model answers or
// the turn runs out of patience. Mirrors the extraction retry
// loop: every reply is replayed as an assistant turn, and what the
// harness has to say about it (a tool result or a refusal) follows as a
// user turn, so the model sees its own history.
//
// Vocabulary
// - rejected reply: a reply the harness would not act on - not an envelope,
//   an answer that failed its checks, or a query past the budget. Each one
//   costs an attempt; at the limit the turn fails loudly. Every rejection's
//   problems are kept on the outcome (and on the error), so a transcript
//   can say what the model was sent back for: the pass of 2026-10-17 lost
//   that evidence to a bare count.
// - executed query: a query reply within budget, run through the read-only
//   database and the sample-size guard. A failing query is still executed:
//   its failure goes back as the tool result and costs no attempt.
// - query budget: the most queries one turn may run (MAX_QUERIES_PER_TURN).
// - cut reply: a reply the provider cut at its output cap (LlmError kind
//   truncated): a thinking runaway, sporadic (about 4% of calls in the
//   paid passes of 2026-10-16) and bound to no budget. The same call is
//   made again, with the same messages, up to CAP_RETRIES times; the cut
//   after the last retry is the provider error. Counted apart from
//   rejected replies: it costs no attempt, since the model never answered.
// - query id: `q<number>`, numbered from firstQueryNumber so ids stay unique
//   across a session (an answer may cite only its own turn's queries). A
//   provider error loses its turn's queries, so the next turn may reuse
//   their numbers; harmless, since evidence never reaches across turns.
// - session memory: each finished turn is carried forward as the question
//   and the answer envelope plus the SQL of the queries it cited - never
//   result rows - so follow-ups resolve and each carried turn is small (the
//   session itself is unbounded; MVP). Nothing is written to disk; a new
//   process starts empty.
// - ungrounded line: the line an answer citing no query is printed under -
//   except a not-in-data answer, the one honest ungrounded answer
//   (protocol's isUngrounded).
// - trust line: `Trust: <word> - <sampleSize>`, right after the answer text.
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

function recordedReplyOf(reply: string): string {
  const clean = stripControlCharacters(reply, true);
  return clean.length > MAX_REJECTED_REPLY_CHARS
    ? `${clean.slice(0, MAX_REJECTED_REPLY_CHARS)}...`
    : clean;
}

export interface TurnOutcome {
  readonly answer: AnswerEnvelope;
  readonly queries: readonly ExecutedQuery[];
  readonly rejectedReplies: number;
  /** The rejections in order, one per rejected reply. */
  readonly rejections: readonly RejectedReply[];
  /** Replies the provider cut at its cap and the turn asked for again. */
  readonly truncatedReplies: number;
}

/** How many times one call is made again after a cut reply: two, his
 * ruling of 2026-10-16 after a question was cut twice in a row (a third
 * cut is the error). */
export const CAP_RETRIES = 2;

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

  constructor(
    rejections: readonly RejectedReply[],
    queries: readonly ExecutedQuery[],
    truncatedReplies = 0,
  ) {
    const problems = rejections.at(-1)?.problems ?? [];
    super(`no accepted answer after ${String(rejections.length)} attempts: ${problems.join('; ')}`);
    this.name = 'TurnError';
    this.attempts = rejections.length;
    this.problems = problems;
    this.queries = queries;
    this.truncatedReplies = truncatedReplies;
    this.rejections = rejections;
  }
}

/** What the harness decided about one reply. */
type Verdict =
  | { readonly kind: 'answer'; readonly answer: AnswerEnvelope }
  | { readonly kind: 'executed'; readonly query: ExecutedQuery }
  | { readonly kind: 'rejected'; readonly problems: readonly string[] };

interface TurnState {
  readonly messages: readonly AdapterMessage[];
  readonly queries: readonly ExecutedQuery[];
  readonly rejections: readonly RejectedReply[];
  readonly truncated: number;
}

function isCutReply(error: unknown): boolean {
  return error instanceof LlmError && error.kind === 'truncated';
}

/** The model's reply to the messages, the call made again after a cut
 * reply up to CAP_RETRIES times; returns the cuts it took. */
async function completeWithCapRetry(
  options: TurnOptions,
  messages: readonly AdapterMessage[],
): Promise<{ readonly reply: string; readonly cuts: number }> {
  for (let cuts = 0; ; cuts += 1) {
    try {
      return { reply: await options.adapter.complete(options.system, messages), cuts };
    } catch (error: unknown) {
      if (!isCutReply(error) || cuts >= CAP_RETRIES) throw error;
    }
  }
}

function judgeReply(reply: string, state: TurnState, options: TurnOptions): Verdict {
  const parsed = parseReply(reply);
  if (!parsed.ok) return { kind: 'rejected', problems: parsed.problems };
  if (parsed.reply.action === 'answer') {
    const check = checkAnswer(parsed.reply, state.queries, options.question);
    return check.ok
      ? { kind: 'answer', answer: parsed.reply }
      : { kind: 'rejected', problems: check.problems };
  }
  const maxQueries = options.maxQueries ?? MAX_QUERIES_PER_TURN;
  if (state.queries.length >= maxQueries) {
    return {
      kind: 'rejected',
      problems: [`query budget of ${String(maxQueries)} queries per turn is spent; answer now`],
    };
  }
  const id = `q${String((options.firstQueryNumber ?? 1) + state.queries.length)}`;
  const sql = parsed.reply.sql;
  const result = guardSampleSize(sql, options.db.runQuery(sql));
  return { kind: 'executed', query: { id, sql, result } };
}

/** The state after a reply that did not end the turn. */
function advance(
  state: TurnState,
  reply: string,
  verdict: Exclude<Verdict, { kind: 'answer' }>,
): TurnState {
  const assistant: AdapterMessage = { role: 'assistant', text: reply };
  if (verdict.kind === 'executed') {
    return {
      ...state,
      messages: [
        ...state.messages,
        assistant,
        { role: 'user', text: renderToolResult(verdict.query) },
      ],
      queries: [...state.queries, verdict.query],
    };
  }
  return {
    ...state,
    messages: [
      ...state.messages,
      assistant,
      { role: 'user', text: buildRetryFeedback(verdict.problems) },
    ],
    rejections: [
      ...state.rejections,
      { problems: verdict.problems, reply: recordedReplyOf(reply) },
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
  };
  while (state.rejections.length < maxAttempts) {
    const { reply, cuts } = await completeWithCapRetry(options, state.messages);
    state = { ...state, truncated: state.truncated + cuts };
    const verdict = judgeReply(reply, state, options);
    if (verdict.kind === 'answer') {
      return {
        answer: verdict.answer,
        queries: state.queries,
        rejectedReplies: state.rejections.length,
        rejections: state.rejections,
        truncatedReplies: state.truncated,
      };
    }
    state = advance(state, reply, verdict);
  }
  throw new TurnError(state.rejections, state.queries, state.truncated);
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
    `Trust: ${answer.trust} - ${stripControlCharacters(answer.sampleSize)}`,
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
 * the answer envelope and the SQL it cited - never the result rows. */
export function carryForward(question: string, outcome: TurnOutcome): readonly AdapterMessage[] {
  const citedSql = citedQueriesOf(outcome).map((query) => `${query.id}: ${oneLine(query.sql)}`);
  const envelope = JSON.stringify(outcome.answer);
  const text = citedSql.length === 0 ? envelope : `${envelope}\n\n${citedSql.join('\n')}`;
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
function isReportedError(error: unknown): error is TurnError | LlmError {
  return error instanceof TurnError || error instanceof LlmError;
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
    const spent = error instanceof TurnError ? error.queries.length : 0;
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
