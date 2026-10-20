import { z } from 'zod';
import type { ToolCall, ToolSpec } from '../llm/adapter.js';
import { listZodIssues } from '../schemas.js';
import { ungroundedNumbers } from './numbersInText.js';
import type { SqlValue } from './queryDb.js';
import type { GuardedResult } from './sampleSize.js';
import { DAY_COUNT_COLUMN, RUN_COUNT_COLUMN } from './tables.js';
import { BREAK_GAP_MIN } from './waitRule.js';

// The tool protocol (D2, redrawn on his order of 2026-10-20): the model
// replies with one tool call per turn, `query` for the harness to run or
// `answer` for the driver, and the harness decides whether to run it, feed
// it back, or print it. The tools are registered on the provider request
// (adapter.ts), so the model emits its native tool call instead of
// describing one in prose: the text-envelope protocol before it leaked the
// model's own tool markup in 7 of 39 calls of the fifth snapshot pass.
//
// Vocabulary
// - query tool: `query({ sql })`, one read-only SELECT the harness runs
//   through the database and the sample-size guard; its result, or its
//   failure, goes back as the tool's result.
// - answer tool: `answer({...})`, the envelope for the driver: the text plus
//   the fields the harness enforces: a sample-size statement, a trust word,
//   a caveats list, the ids of the queries it rests on (evidence), and the
//   groups it ranks. Its input schema is strict, so a schema-valid answer
//   still passes every check below: the schema cannot see the rows.
// - text reply: a reply with no tool call. Rejected, whatever it says (a
//   JSON envelope in prose included): the tool call is the channel.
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
// - feedback: what goes back after a rejected reply, listing every problem
//   and restating the contract - the extraction retry loop's shape. For a
//   rejected tool call it is that call's result, flagged as an error, so
//   the model reads the refusal where it expects the tool's reply.
// - tool result: the user turn carrying a query's result back to the model,
//   matched to the call by the provider's id.

/** Starting values (plan Task 7), tuned only on evidence from the capability run. */
export const MAX_QUERIES_PER_TURN = 8;
export const MAX_REPLY_ATTEMPTS = 3;

const nonemptyText = z.string().trim().min(1);
const groupLabel = z.union([z.string(), z.number(), z.null()]);

/** The query tool's input. */
const QueryInputSchema = z.object({ sql: nonemptyText });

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

/** The answer tool's input: the envelope without its action tag. */
const AnswerInputSchema = AnswerEnvelopeSchema.omit({ action: true });

export type AnswerEnvelope = z.infer<typeof AnswerEnvelopeSchema>;
export type RankedEntry = z.infer<typeof RankedEntrySchema>;

/** Whether an answer stands on nothing: no evidence and not the one honest
 * ungrounded word, not-in-data (there is no query to run for a measurement
 * that was never captured). The chat's banner and the eval's grounded check
 * both read this. */
export function isUngrounded(answer: AnswerEnvelope): boolean {
  return answer.evidence.length === 0 && answer.trust !== 'not-in-data';
}

/** The JSON Schema keywords strict tool use does not accept (per
 * platform.claude.com/docs/en/build-with-claude/structured-outputs, read
 * 2026-10-20): the zod schema still enforces them when the call is read
 * back, so the request-side schema goes without. */
const UNSUPPORTED_STRICT_KEYWORDS: ReadonlySet<string> = new Set([
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
]);

function withoutUnsupportedKeywords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUnsupportedKeywords);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !UNSUPPORTED_STRICT_KEYWORDS.has(key))
      .map(([key, entry]) => [key, withoutUnsupportedKeywords(entry)]),
  );
}

/** A JSON Schema for a strict tool input, from the zod schema that
 * validates the same input on the way back (one declaration, two sides):
 * the draft header and the keywords strict mode refuses are left out. */
function toolInputSchemaOf(schema: z.ZodType): Readonly<Record<string, unknown>> {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return withoutUnsupportedKeywords(rest) as Record<string, unknown>;
}

export const QUERY_TOOL_NAME = 'query';
export const ANSWER_TOOL_NAME = 'answer';

/** The query tool as the model reads it: the read-only SQL rule lives in
 * its description, where both APIs say the model looks. */
export function queryToolOf(maxQueries: number, maxResultRows: number): ToolSpec {
  return {
    name: QUERY_TOOL_NAME,
    description: `Run one read-only SQL SELECT over the driver's tables (SQLite). You may run up to ${String(maxQueries)} queries per question, then you must answer. Results are cut at ${String(maxResultRows)} rows, so aggregate; median() and window functions are available. The result names its thin groups by 1-based row position (thinRowPositions) and in its note; a thin group may be reported but never ranked. Put the group column first in your SELECT and name counts n or n_days.`,
    inputSchema: toolInputSchemaOf(QueryInputSchema),
  };
}

export const ANSWER_TOOL: ToolSpec = {
  name: ANSWER_TOOL_NAME,
  description:
    "Deliver the answer to the driver. answer: one to three plain sentences. sampleSize: how many runs or days the answer rests on. trust: solid | thin | too-thin | not-in-data. caveats: each caveat as one entry. evidence: the id of every query of THIS question the answer rests on (e.g. q1). ranked: the groups you call best, worst, or in order, in rank order, each as {group, n} read from a cited result (group is the value of the first non-count column exactly as shown, numbers unquoted, null for NULL; n is that row's n or n_days); empty when you rank nothing.",
  inputSchema: toolInputSchemaOf(AnswerInputSchema),
};

/** The contract as the model reads it (the system prompt quotes it, the
 * feedback restates it). */
export const TOOL_CONTRACT = [
  `Reply with exactly one tool call: ${QUERY_TOOL_NAME} to run one SELECT, or ${ANSWER_TOOL_NAME} to answer. A reply with no tool call is not accepted, whatever it says.`,
  'trust is one word about how far the data carries the answer: solid when every cited result has rows and none of them is thin; thin when any cited result has a thin row (report it, never rank it); too-thin when the data cannot carry the claim yet (a cited result is empty, or the rows are too few for the claim), so you make none; not-in-data when the measurement the question needs was never captured, in which case name that measurement in the answer and cite nothing if no query bears on it. Every other answer comes after at least one query: an answer citing nothing when no query ran this turn is refused, and you are sent to query first.',
  'Every number in the answer and the sample size must be a cell of a cited result or a number the question printed; a group the tool marked thin may be reported but never ranked.',
].join(' ');

/** What the harness read out of one tool call: the query to run, the
 * answer to check, or why the call is refused. */
export type ReadToolCall =
  | { readonly ok: true; readonly action: 'query'; readonly sql: string }
  | { readonly ok: true; readonly action: 'answer'; readonly answer: AnswerEnvelope }
  | { readonly ok: false; readonly problems: readonly string[] };

/** The tool call read against the two tools' schemas (strict on the
 * request, checked again here: the harness trusts no provider). */
export function readToolCall(call: ToolCall): ReadToolCall {
  if (call.name === QUERY_TOOL_NAME) {
    const parsed = QueryInputSchema.safeParse(call.input);
    return parsed.success
      ? { ok: true, action: 'query', sql: parsed.data.sql }
      : { ok: false, problems: listZodIssues(parsed.error) };
  }
  if (call.name === ANSWER_TOOL_NAME) {
    const parsed = AnswerInputSchema.safeParse(call.input);
    return parsed.success
      ? { ok: true, action: 'answer', answer: { action: 'answer', ...parsed.data } }
      : { ok: false, problems: listZodIssues(parsed.error) };
  }
  return {
    ok: false,
    problems: [
      `tool "${quoteModelText(call.name)}" does not exist: call ${QUERY_TOOL_NAME} or ${ANSWER_TOOL_NAME}`,
    ],
  };
}

/** The one rejection of a reply that made no tool call. */
export const TEXT_REPLY_PROBLEM = `reply is text with no tool call: call ${QUERY_TOOL_NAME} to run SQL or ${ANSWER_TOOL_NAME} to answer`;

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
  return `Your reply was not accepted:\n${list}\n\n${TOOL_CONTRACT}`;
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
