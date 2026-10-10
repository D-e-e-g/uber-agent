import type { AdapterMessage, LlmAdapter } from '../llm/adapter.js';
import {
  MAX_QUERIES_PER_TURN,
  MAX_REPLY_ATTEMPTS,
  buildRetryFeedback,
  checkAnswer,
  parseReply,
  renderToolResult,
  type AnswerEnvelope,
  type ExecutedQuery,
} from './protocol.js';
import type { QueryDb } from './queryDb.js';
import { guardSampleSize } from './sampleSize.js';

// One turn of the chat: the model and the query tool go back and forth until
// the model answers or the turn runs out of patience. Mirrors the extraction
// retry loop: every reply is replayed as an assistant turn, and what the
// harness has to say about it (a tool result or a refusal) follows as a
// user turn, so the model sees its own history.
//
// Vocabulary
// - rejected reply: a reply the harness would not act on - not an envelope,
//   an answer that failed its checks, or a query past the budget. Each one
//   costs an attempt; at the limit the turn fails loudly.
// - executed query: a query reply within budget, run through the read-only
//   database and the sample-size guard. A failing query is still executed:
//   its failure goes back as the tool result and costs no attempt.
// - query budget: the most queries one turn may run (MAX_QUERIES_PER_TURN).
// - query id: `q<number>`, numbered from firstQueryNumber so ids stay unique
//   across a session (an answer may cite only its own turn's queries).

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

export interface TurnOutcome {
  readonly answer: AnswerEnvelope;
  readonly queries: readonly ExecutedQuery[];
  readonly rejectedReplies: number;
}

/** Raised when the model still has no accepted answer at the attempt limit. */
export class TurnError extends Error {
  readonly attempts: number;
  readonly problems: readonly string[];

  constructor(attempts: number, problems: readonly string[]) {
    super(`no accepted answer after ${String(attempts)} attempts: ${problems.join('; ')}`);
    this.name = 'TurnError';
    this.attempts = attempts;
    this.problems = problems;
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
  readonly rejected: number;
  readonly lastProblems: readonly string[];
}

function judgeReply(reply: string, state: TurnState, options: TurnOptions): Verdict {
  const parsed = parseReply(reply);
  if (!parsed.ok) return { kind: 'rejected', problems: parsed.problems };
  if (parsed.reply.action === 'answer') {
    const check = checkAnswer(parsed.reply, state.queries);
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
    rejected: state.rejected + 1,
    lastProblems: verdict.problems,
  };
}

/** Run one turn: ask, judge, feed back, until an accepted answer or the
 * attempt limit. */
export async function runTurn(options: TurnOptions): Promise<TurnOutcome> {
  const maxAttempts = options.maxAttempts ?? MAX_REPLY_ATTEMPTS;
  let state: TurnState = {
    messages: [...options.history, { role: 'user', text: options.question }],
    queries: [],
    rejected: 0,
    lastProblems: [],
  };
  while (state.rejected < maxAttempts) {
    const reply = await options.adapter.complete(options.system, state.messages);
    const verdict = judgeReply(reply, state, options);
    if (verdict.kind === 'answer') {
      return { answer: verdict.answer, queries: state.queries, rejectedReplies: state.rejected };
    }
    state = advance(state, reply, verdict);
  }
  throw new TurnError(state.rejected, state.lastProblems);
}
