import { z } from 'zod';
import { listZodIssues } from '../schemas.js';
import { ungroundedNumbers } from './numbersInText.js';
import type { SqlValue } from './queryDb.js';
import type { GuardedResult } from './sampleSize.js';
import { DAY_COUNT_COLUMN, RUN_COUNT_COLUMN } from './tables.js';
import { BREAK_GAP_MIN } from './waitRule.js';

// The tool protocol (D2): the model replies with one JSON envelope per turn,
// either a query for the harness to run or an answer for the driver, and the
// harness decides whether to run it, feed it back, or print it.
//
// Vocabulary
// - envelope: the one JSON object a reply must be. `query` carries SQL;
//   `answer` carries the text plus the fields the harness enforces: a
//   sample-size statement, a trust word, a caveats list, the ids of the
//   queries it rests on (evidence), and the groups it ranks.
// - evidence: query ids executed in THIS turn whose result was ok. An empty
//   list is allowed once the turn has run a query; the chat prints such an
//   answer under an UNGROUNDED banner, except a not-in-data answer
//   (isUngrounded). Before any query ran, an answer citing nothing is
//   refused and the model sent to query first (his ruling of 2026-10-16,
//   after Q7 of the second snapshot pass answered on its first call), with
//   not-in-data again the one exception: there is no query to run for a
//   measurement that was never captured.
// - cited cell: every number the answer text prints must be a cell of a
//   cited result (as shown, or cents shown in dollars, at the printed
//   precision; numbersInText's rule) or a number the question printed. A
//   count the model made by counting rows, a rate it rounded, a share it
//   computed: refused, with the numbers named, so the model queries the
//   figure and cites it, or leaves it out (his ruling of 2026-10-19: the
//   prompt rule alone held on about half the passes). The one number the
//   rules themselves hand the model, the wait rule's break cutoff, is
//   given with its unit ("60 minutes"): naming the cutoff is not a claim
//   about the data (the fourth snapshot pass refused Q8 three times over
//   it), while a bare 60 ($60 an hour, 60 runs) still is. The thin
//   thresholds are not given: the prompt keeps them out of the answer.
// - ranked entry: `{ group, n }`. The group is the value of the FIRST column
//   that is not the count column in some row of a cited result, and n is
//   that row's count (driver ruling 2026-10-10). A row the guard marked
//   thin may not be ranked.
// - trust word: the answer's one-word honesty tag (M5 D3), one of four:
//   solid (rests on thick cited rows only), thin (some cited rows are thin,
//   reported not ranked), too-thin (no claim; the data cannot carry it yet),
//   not-in-data (the measurement was never captured; the answer names it).
//   The loop enforces only that the word is one of the four; whether it is
//   honest against the cited rows is the capability report's check, so that
//   check can fail (M5 D2).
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

/** The four trust words, in the order the contract lists them. */
export const TRUST_WORDS = ['solid', 'thin', 'too-thin', 'not-in-data'] as const;
export type Trust = (typeof TRUST_WORDS)[number];

const AnswerEnvelopeSchema = z.object({
  action: z.literal('answer'),
  answer: nonemptyText,
  sampleSize: nonemptyText,
  trust: z.enum(TRUST_WORDS),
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

/** Whether an answer stands on nothing: no evidence and not the one honest
 * ungrounded word, not-in-data (there is no query to run for a measurement
 * that was never captured). The chat's banner and the eval's grounded check
 * both read this. */
export function isUngrounded(answer: AnswerEnvelope): boolean {
  return answer.evidence.length === 0 && answer.trust !== 'not-in-data';
}

export type ParsedReply =
  | { readonly ok: true; readonly reply: ModelReply }
  | { readonly ok: false; readonly problems: readonly string[] };

/** The contract as the model reads it (the system prompt quotes it, the
 * feedback restates it). */
export const ENVELOPE_CONTRACT = [
  'Reply with exactly one JSON object and nothing else.',
  'To run a query: {"action":"query","sql":"<one SELECT statement>"}.',
  'To answer: {"action":"answer","answer":"<text for the driver>","sampleSize":"<how many runs or days the answer rests on>","trust":"<solid | thin | too-thin | not-in-data>","caveats":["<each caveat>"],"evidence":["<id of every query of THIS turn the answer rests on, e.g. q1>"],"ranked":[{"group":<the value in a cited result\'s first column that is not n or n_days, exactly as shown: numbers unquoted, null for NULL>,"n":<that row\'s n or n_days>}]}.',
  'trust is one word about how far the data carries the answer: solid when every cited result has rows and none of them is thin; thin when any cited result has a thin row (report it, never rank it); too-thin when the data cannot carry the claim yet (a cited result is empty, or the rows are too few for the claim), so you make none; not-in-data when the measurement the question needs was never captured, in which case name that measurement in the answer and cite nothing if no query bears on it. Every other answer comes after at least one query: an answer citing nothing when no query ran this turn is refused, and you are sent to query first.',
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

type JsonObjectParse =
  { readonly object: Record<string, unknown> } | { readonly object: null; readonly reason: string };

/** One candidate parsed, or why it is not a JSON object (the parser's own
 * message, which names the position, so a transcript tells prose from two
 * objects from one broken one). */
function parseJsonObject(text: string): JsonObjectParse {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? { object: value as Record<string, unknown> }
      : { object: null, reason: 'the JSON is not an object' };
  } catch (error: unknown) {
    return { object: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Tolerant: bare JSON, a ```json fence, or prose around one object. Two
 * objects in one reply are refused, never "the first one". */
export function parseReply(text: string): ParsedReply {
  const parses = jsonCandidatesOf(text).map(parseJsonObject);
  const object = parses.find((parse) => parse.object !== null)?.object ?? null;
  if (object === null) {
    const reasons = parses.flatMap((parse) => (parse.object === null ? [parse.reason] : []));
    const reason = reasons.at(-1) ?? 'no text';
    return { ok: false, problems: [`reply is not one JSON object (${quoteModelText(reason)})`] };
  }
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

/** Model-written text made safe and bounded: control characters stripped
 * (newlines kept only when asked), cut at `max` characters with an
 * ellipsis, so a hostile or runaway value cannot flood what it lands in. */
export function boundedModelText(text: string, max: number, keepNewlines = false): string {
  const clean = stripControlCharacters(text, keepNewlines);
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/** Model-written text quoted back into a message. */
function quoteModelText(text: string): string {
  return boundedModelText(text, MAX_QUOTED_MODEL_TEXT);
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

/** An answer before any query ran, citing nothing, is refused unless its
 * trust word is not-in-data: the model is sent to query first. A failed
 * query still counts as run (its failure went back as the tool result). */
function noQueryProblems(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]): string[] {
  if (executed.length > 0 || !isUngrounded(answer)) return [];
  return [
    'no query was run this turn and the answer cites none: query first, then answer citing the query (only a not-in-data answer, naming the measurement that was never captured, may cite nothing)',
  ];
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

const COUNT_COLUMNS: ReadonlySet<string> = new Set([RUN_COUNT_COLUMN, DAY_COUNT_COLUMN]);

export interface CitedCells {
  readonly values: readonly SqlValue[];
  /** The count columns (n, n_days) apart, so a percentage is never grounded
   * by a count. */
  readonly counts: readonly SqlValue[];
}

/** The cells of the cited results that ran and succeeded. */
export function citedCellsOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): CitedCells {
  const entries = executed
    .filter((query) => answer.evidence.includes(query.id))
    .flatMap((query) => (query.result.ok ? query.result.rows : []))
    .flatMap((row) => Object.entries(row));
  return {
    values: entries.filter(([column]) => !COUNT_COLUMNS.has(column)).map(([, value]) => value),
    counts: entries.filter(([column]) => COUNT_COLUMNS.has(column)).map(([, value]) => value),
  };
}

/** The rule constants the system prompt hands the model, bound to their
 * unit, so an answer may name them without a cell: the wait rule's break
 * cutoff in minutes. */
const GIVEN_SPANS: readonly RegExp[] = [
  new RegExp(String.raw`\b${String(BREAK_GAP_MIN)}[\s-]?(?:min|mins|minutes?)\b`, 'gi'),
];

/** The numbers of one field (the answer text, or the sample size the
 * driver reads on the trust line) that no cited cell carries and the
 * question does not print, as one problem naming them; [] when none. */
function ungroundedProblemOf(
  field: 'answer' | 'sample size',
  text: string,
  questionText: string,
  cells: CitedCells,
): string[] {
  const ungrounded = ungroundedNumbers(text, questionText, cells.values, cells.counts, GIVEN_SPANS);
  const named = [...new Set(ungrounded.map((number) => `"${quoteModelText(number.raw)}"`))];
  if (named.length === 0) return [];
  const pronoun = named.length === 1 ? 'it' : 'them';
  return [
    `the ${field} states ${named.join(', ')}: no cell of a cited result carries ${pronoun} and the question does not print ${pronoun}. Never count rows or compute in prose: query the figure itself (a COUNT for a count, the rate or share as a column), cite that query, and write the cell as it rounds; or leave the number out`,
  ];
}

/** Every number the answer prints, in its text or its sample size, must be
 * a cited cell or in the question. */
function numberProblems(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
  questionText: string,
): string[] {
  const cells = citedCellsOf(answer, executed);
  return [
    ...ungroundedProblemOf('answer', answer.answer, questionText, cells),
    ...ungroundedProblemOf('sample size', answer.sampleSize, questionText, cells),
  ];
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

/** The harness's checks on an answer: a query ran before an answer citing
 * nothing (not-in-data apart); every cited query ran this turn and
 * succeeded; every number in the answer is a cited cell or in the
 * question; every ranked group is a thick row of a cited result. */
export function checkAnswer(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
  questionText: string,
): AnswerCheck {
  const problems = [
    ...noQueryProblems(answer, executed),
    ...evidenceProblems(answer, executed),
    ...numberProblems(answer, executed, questionText),
    ...rankedProblems(answer, executed),
  ];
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
