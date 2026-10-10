import { z } from 'zod';
import { listZodIssues } from '../schemas.js';
import type { SqlValue } from './queryDb.js';
import type { GuardedResult } from './sampleSize.js';
import { DAY_COUNT_COLUMN, RUN_COUNT_COLUMN } from './tables.js';

// The tool protocol (D2): the model replies with one JSON envelope per turn,
// either a query for the harness to run or an answer for the driver, and the
// harness decides whether to run it, feed it back, or print it.
//
// Vocabulary
// - envelope: the one JSON object a reply must be. `query` carries SQL;
//   `answer` carries the text plus the fields the harness enforces: a
//   sample-size statement, a caveats list, the ids of the queries it rests
//   on (evidence), and the groups it ranks.
// - evidence: query ids executed in THIS turn whose result was ok. An empty
//   list is allowed here; the chat prints such an answer under an
//   UNGROUNDED banner.
// - ranked entry: `{ group, n }`. The group is the value of the FIRST column
//   that is not the count column in some row of a cited result, and n is
//   that row's count (driver ruling 2026-10-10). A row the guard marked
//   thin may not be ranked.
// - feedback: the user turn sent back after a rejected reply, listing every
//   problem and restating the contract - the extraction retry loop's shape.
// - tool result: the user turn carrying a query's result back to the model.

/** Starting values (plan Task 7), tuned only on evidence from the capability run. */
export const MAX_QUERIES_PER_TURN = 8;
export const MAX_REPLY_ATTEMPTS = 3;

const nonemptyText = z.string().trim().min(1);
const groupLabel = z.union([z.string(), z.number(), z.null()]);

const QueryEnvelopeSchema = z.object({
  action: z.literal('query'),
  sql: nonemptyText,
});

const RankedEntrySchema = z.object({
  group: groupLabel,
  n: z.number().int().nonnegative(),
});

const AnswerEnvelopeSchema = z.object({
  action: z.literal('answer'),
  answer: nonemptyText,
  sampleSize: nonemptyText,
  caveats: z.array(z.string()),
  evidence: z.array(z.string()),
  ranked: z.array(RankedEntrySchema),
});

const ModelReplySchema = z.discriminatedUnion('action', [
  QueryEnvelopeSchema,
  AnswerEnvelopeSchema,
]);

export type AnswerEnvelope = z.infer<typeof AnswerEnvelopeSchema>;
export type RankedEntry = z.infer<typeof RankedEntrySchema>;
export type ModelReply = z.infer<typeof ModelReplySchema>;

export type ParsedReply =
  | { readonly ok: true; readonly reply: ModelReply }
  | { readonly ok: false; readonly problems: readonly string[] };

/** The contract as the model reads it (the system prompt quotes it, the
 * feedback restates it). */
export const ENVELOPE_CONTRACT = [
  'Reply with exactly one JSON object and nothing else.',
  'To run a query: {"action":"query","sql":"<one SELECT statement>"}.',
  'To answer: {"action":"answer","answer":"<text for the driver>","sampleSize":"<how many runs or days the answer rests on>","caveats":["<each caveat>"],"evidence":["<id of every query of THIS turn the answer rests on, e.g. q1>"],"ranked":[{"group":<the value in a cited result\'s first column that is not n or n_days, exactly as shown: numbers unquoted, null for NULL>,"n":<that row\'s n or n_days>}]}.',
  "A tool result names its thin groups by 1-based row position (thinRowPositions) and in its note. ranked lists the groups you call best, worst, or in order, in rank order; leave it empty when you rank nothing. group is the value of the FIRST non-count column of a row in a cited aggregate result, with its type kept (a number stays a number), and n is that row's n or n_days; put the group column first in your SELECT. A group the tool marked thin may be reported but never ranked.",
].join(' ');

// --- parsing ---

/** A reply that is exactly one fenced block. */
const FENCED_REPLY_PATTERN = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i;

/** The texts that might be the reply's JSON object, tried in order: the whole
 * reply, the content of a single fence, the outermost braces. */
function jsonCandidatesOf(text: string): string[] {
  const trimmed = text.trim();
  const fenced = FENCED_REPLY_PATTERN.exec(text)?.[1];
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const braces = start !== -1 && end > start ? trimmed.slice(start, end + 1) : undefined;
  return [trimmed, fenced, braces].filter(
    (candidate): candidate is string => candidate !== undefined,
  );
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Tolerant: bare JSON, a ```json fence, or prose around one object. Two
 * objects in one reply are refused, never "the first one". */
export function parseReply(text: string): ParsedReply {
  const object =
    jsonCandidatesOf(text)
      .map(parseJsonObject)
      .find((c) => c !== null) ?? null;
  if (object === null) return { ok: false, problems: ['reply is not one JSON object'] };
  const parsed = ModelReplySchema.safeParse(object);
  if (!parsed.success) return { ok: false, problems: listZodIssues(parsed.error) };
  return { ok: true, reply: parsed.data };
}

// --- checking an answer ---

export interface ExecutedQuery {
  readonly id: string;
  readonly sql: string;
  readonly result: GuardedResult;
}

export type AnswerCheck =
  { readonly ok: true } | { readonly ok: false; readonly problems: readonly string[] };

type OkResult = Extract<GuardedResult, { ok: true }>;

const MAX_QUOTED_MODEL_TEXT = 80;
// eslint-disable-next-line no-control-regex -- the point is to strip control characters
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/g;

/** Model-written text made safe to print: control characters stripped
 * (ANSI escapes included), newlines kept only when asked, so a hostile
 * value cannot restyle the terminal. */
export function stripControlCharacters(text: string, keepNewlines = false): string {
  const kept = keepNewlines ? text.split('\n') : [text];
  return kept.map((part) => part.replace(CONTROL_CHARACTER_PATTERN, '')).join('\n');
}

/** Model-written text quoted back into a message: cleaned and bounded, so
 * a hostile value cannot flood the feedback either. */
function quoteModelText(text: string): string {
  const clean = stripControlCharacters(text);
  return clean.length > MAX_QUOTED_MODEL_TEXT
    ? `${clean.slice(0, MAX_QUOTED_MODEL_TEXT)}...`
    : clean;
}

/** A group value as JSON, so null, 17 and "17" stay distinguishable. */
function groupLabelOf(value: SqlValue): string {
  return quoteModelText(JSON.stringify(value));
}

/** The column a result's groups are read from: its first column that is
 * not the count column; null when the result has no count column. */
function groupColumnOf(result: OkResult): string | null {
  if (result.countColumn === null) return null;
  return (
    result.columns.find((name) => name !== RUN_COUNT_COLUMN && name !== DAY_COUNT_COLUMN) ?? null
  );
}

function evidenceProblems(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]): string[] {
  return answer.evidence.flatMap((id) => {
    const query = executed.find((candidate) => candidate.id === id);
    if (query === undefined) return [`evidence "${quoteModelText(id)}" was not run in this turn`];
    if (!query.result.ok) {
      return [`evidence "${id}" failed: ${quoteModelText(query.result.message)}`];
    }
    return [];
  });
}

type Backing = 'thick' | 'thin' | 'missing';

/** How one cited result backs a ranked entry: by a row the guard accepted,
 * by a row it marked thin, or not at all. */
function backingIn(entry: RankedEntry, result: OkResult): Backing {
  const countColumn = result.countColumn;
  const groupColumn = groupColumnOf(result);
  if (countColumn === null || groupColumn === null) return 'missing';
  const index = result.rows.findIndex(
    (row) => row[groupColumn] === entry.group && row[countColumn] === entry.n,
  );
  if (index === -1) return 'missing';
  return result.thinRows.includes(index) ? 'thin' : 'thick';
}

/** Across every cited result, thin wins over thick (the harness fails
 * closed), thick over missing. */
function backingOf(entry: RankedEntry, cited: readonly OkResult[]): Backing {
  const backings = cited.map((result) => backingIn(entry, result));
  if (backings.includes('thin')) return 'thin';
  return backings.includes('thick') ? 'thick' : 'missing';
}

/** The columns the cited results read groups from, for the refusal text. */
function groupColumnsOf(cited: readonly OkResult[]): string {
  const columns = [...new Set(cited.map(groupColumnOf).filter((c): c is string => c !== null))];
  return columns.length === 0 ? 'none: no cited result has a count column' : columns.join(', ');
}

function rankedProblems(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]): string[] {
  const cited = executed
    .filter((query) => answer.evidence.includes(query.id))
    .map((query) => query.result)
    .filter((result): result is OkResult => result.ok);
  return answer.ranked.flatMap((entry) => {
    const backing = backingOf(entry, cited);
    const label = `ranked group ${groupLabelOf(entry.group)} with n ${String(entry.n)}`;
    if (backing === 'thick') return [];
    if (backing === 'thin') return [`${label} is thin: it may be reported, not ranked`];
    return [
      `${label} is not in the cited results (groups are read from the first non-count column: ${groupColumnsOf(cited)}; the value must match exactly, numbers unquoted, NULL as null)`,
    ];
  });
}

/** The harness's checks on an answer: every cited query ran this turn and
 * succeeded; every ranked group is a thick row of a cited result. */
export function checkAnswer(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): AnswerCheck {
  const problems = [...evidenceProblems(answer, executed), ...rankedProblems(answer, executed)];
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

// --- text sent back to the model ---

export function buildRetryFeedback(problems: readonly string[]): string {
  const list = problems.map((problem) => `- ${problem}`).join('\n');
  return `Your reply was not accepted:\n${list}\n\n${ENVELOPE_CONTRACT}`;
}

/** The query's result as the model reads it: the rows and the guard's
 * annotations for an ok result, the kind and message for a failure. */
export function renderToolResult(query: ExecutedQuery): string {
  const { id, result } = query;
  if (!result.ok) {
    return JSON.stringify({ id, ok: false, kind: result.kind, message: result.message });
  }
  return JSON.stringify({
    id,
    ok: true,
    columns: result.columns,
    rows: result.rows,
    truncated: result.truncated,
    note: result.note,
    countColumn: result.countColumn,
    groupColumn: groupColumnOf(result),
    thinRowPositions: result.thinRows.map((index) => index + 1),
  });
}
