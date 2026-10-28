import { z } from 'zod';
import type { ToolCall, ToolSpec } from '../llm/adapter.js';
import { listZodIssues } from '../schemas.js';
import {
  claimedNumbers,
  matchesCell,
  numericValueOf,
  ungroundedNumbers,
  type PrintedNumber,
} from './numbersInText.js';
import { NOT_CAPTURED_IDS, notCapturedOf } from './notCaptured.js';
import type { QueryRow, SqlValue } from './queryDb.js';
import { MIN_DAYS_PER_SLICE, MIN_RUNS_PER_SLICE, type GuardedResult } from './sampleSize.js';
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
//   the missing measurement (the id of a never-captured measurement from
//   notCaptured.ts, exactly when the word is not-in-data; null otherwise),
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
//   prompt rule alone held on about half the passes). The numbers the
//   rules themselves hand the model are given, each bound to its unit
//   (GIVEN_SPANS, diagnosis step 4): the wait rule's break cutoff ("60
//   minutes") and the completed filter ("duration_min > 0") in the answer
//   and the sample size, the two thin minimums ("5 runs", "3 days") in the
//   answer only, since in the sample size they read as a sample size.
//   Naming a rule is not a claim about the data, while a bare 60 ($60 an
//   hour, 60 runs) still is. The prompt still steers the thresholds into
//   caveats; the gate only stops refusing them. The totals the guard reads
//   off an aggregate result (n_total, groups, and thin_groups when any) are
//   cells too, so the whole behind a grouped table need not be added up
//   in prose.
// - ranked entry: `{ group, n }`. The group is the value of the FIRST column
//   that is not the count column in some row of a cited result, and n is
//   that row's count (driver ruling 2026-10-10). A row the guard marked
//   thin may not be ranked.
// - trust word: the answer's one-word honesty tag (M5 D3), one of four:
//   solid (the rows the answer uses are thick), thin (some cited rows are
//   thin, reported not ranked), too-thin (no claim; the data cannot carry
//   it yet), not-in-data (the measurement was never captured; `missing`
//   names it by id, graded as a field, never as prose: his order of
//   2026-10-27). The loop enforces the solid rule and the missing rule
//   below; whether the other words are honest against the cited rows is
//   the capability report's check, so that check can fail (M5 D2).
// - used row: a row of a cited result that the answer rests on: a non-count
//   cell of it matches a figure the answer text prints (read the way the
//   numbers rule reads it: the results' own labels and the rule constants
//   set aside), or a ranked entry names it (group and count). Count cells
//   (n, n_days) never make a row used, and the sample size field is not
//   read: it is where counts live, so reading it would only add
//   collisions. A figure two rows share makes both used, so a thin row
//   that shares it refuses solid (fail closed). solid is judged on the
//   used rows (his decision 1 of 2026-10-21, after Q4 was failed for a
//   thin third row its answer never touched): a used thin row refuses
//   solid; when no row is used, every cited row must be thick, as before.
//   The turn and the eval share the one function.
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

/** The never-captured measurement an answer names, by id, or null. */
const MissingSchema = z.enum(NOT_CAPTURED_IDS).nullable();

const AnswerEnvelopeSchema = z.object({
  action: z.literal('answer'),
  answer: nonemptyText,
  sampleSize: nonemptyText,
  trust: z.enum(TRUST_WORDS),
  missing: MissingSchema,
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
  description: `Deliver the answer to the driver. answer: one to three plain sentences. sampleSize: how many runs or days the answer rests on. trust: solid | thin | too-thin | not-in-data. missing: the id of the never-captured measurement the question needs (${NOT_CAPTURED_IDS.join(' | ')}), set exactly when trust is not-in-data, null otherwise. caveats: each caveat as one entry. evidence: the id of every query of THIS question the answer rests on (e.g. q1). ranked: the groups you call best, worst, or in order, in rank order, each as {group, n} read from a cited result (group is the value of the first non-count column exactly as shown, numbers unquoted, null for NULL; n is that row's n or n_days); empty when you rank nothing.`,
  inputSchema: toolInputSchemaOf(AnswerInputSchema),
};

/** The contract as the model reads it (the system prompt quotes it, the
 * feedback restates it). */
export const TOOL_CONTRACT = [
  `Reply with exactly one tool call: ${QUERY_TOOL_NAME} to run one SELECT, or ${ANSWER_TOOL_NAME} to answer. A reply with no tool call is not accepted, whatever it says.`,
  `trust is one word about how far the data carries the answer: solid when every row your answer uses (a row whose figure you print, or whose group you rank; a count n or n_days is not such a figure) is thick, so a thin row you neither print nor rank does not stop solid, but when you print no figure and rank nothing every cited row must be thick; thin when any cited result has a thin row (report it, never rank it); too-thin when the data cannot carry the claim yet (a cited result is empty, or the rows are too few for the claim), so you make none; not-in-data when the measurement the question needs was never captured, in which case set missing to its id (${NOT_CAPTURED_IDS.join(', ')}), name it in the answer, and cite nothing if no query bears on it; missing is null under every other word. Every other answer comes after at least one query: an answer citing nothing when no query ran this turn is refused, and you are sent to query first.`,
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

/** The missing field and the trust word name the same thing: a never-captured
 * measurement is named by id exactly when the word is not-in-data. Shared
 * by the turn and the eval's trust check, like the solid rule. */
export function missingProblems(answer: AnswerEnvelope): string[] {
  if (answer.trust === 'not-in-data' && answer.missing === null) {
    return [
      `trust not-in-data needs missing: the id of the measurement that was never captured, one of ${NOT_CAPTURED_IDS.join(', ')}`,
    ];
  }
  if (answer.trust !== 'not-in-data' && answer.missing !== null) {
    return [
      `missing names ${answer.missing} but trust is ${answer.trust}: a never-captured measurement makes the trust word not-in-data; otherwise leave missing null`,
    ];
  }
  return [];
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
  /** The count columns (n, n_days) and the totals of an aggregate result
   * (n_total, groups, thin_groups) apart, so a percentage is never grounded
   * by a count. */
  readonly counts: readonly SqlValue[];
}

/** The cells of the cited results that ran and succeeded: every row's
 * cells, and the totals the guard read off an aggregate result. */
export function citedCellsOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): CitedCells {
  const results = executed
    .filter((query) => answer.evidence.includes(query.id))
    .flatMap((query) => (query.result.ok ? [query.result] : []));
  const entries = results.flatMap((result) => result.rows).flatMap((row) => Object.entries(row));
  // A zero thin count is never something an answer needs to state, and
  // would ground a bare 0 ($0 in tips) on nearly every answer.
  const totals = results.flatMap((result) =>
    result.totals === null
      ? []
      : [
          result.totals.n_total,
          result.totals.groups,
          ...(result.totals.thin_groups > 0 ? [result.totals.thin_groups] : []),
        ],
  );
  return {
    values: entries.filter(([column]) => !COUNT_COLUMNS.has(column)).map(([, value]) => value),
    counts: [
      ...entries.filter(([column]) => COUNT_COLUMNS.has(column)).map(([, value]) => value),
      ...totals,
    ],
  };
}

/** A rule constant with its unit, as a pattern over the answer text; a
 * decimal tail (5.5 runs) is not the constant. */
function givenSpan(constant: number, units: string): RegExp {
  return new RegExp(String.raw`\b${String(constant)}(?![.,]?\d)[\s-]?(?:${units})\b`, 'gi');
}

type AnswerField = 'answer' | 'sample size';

interface GivenSpan {
  readonly pattern: RegExp;
  /** The fields the constant is given in. */
  readonly fields: readonly AnswerField[];
}

const BOTH_FIELDS: readonly AnswerField[] = ['answer', 'sample size'];
const ANSWER_ONLY: readonly AnswerField[] = ['answer'];

/** The rule constants the system prompt hands the model, each bound to its
 * unit, so naming one needs no cell: the wait rule's break cutoff in
 * minutes and the completed filter's zero-minute floor, in either field;
 * the two thin minimums in the answer only, because "5 runs" or "3 days"
 * in the sample size reads as a sample size. The one declared list
 * (diagnosis step 4). */
const GIVEN_SPANS: readonly GivenSpan[] = [
  { pattern: givenSpan(BREAK_GAP_MIN, 'min|mins|minutes?'), fields: BOTH_FIELDS },
  { pattern: /\bduration(?:_min)?\s*>\s*0(?![.,]?\d)\b/gi, fields: BOTH_FIELDS },
  { pattern: givenSpan(MIN_RUNS_PER_SLICE, 'runs?'), fields: ANSWER_ONLY },
  { pattern: givenSpan(MIN_DAYS_PER_SLICE, 'days?'), fields: ANSWER_ONLY },
];

function givenSpansOf(field: AnswerField): readonly RegExp[] {
  return GIVEN_SPANS.filter((span) => span.fields.includes(field)).map((span) => span.pattern);
}

/** The numbers of one field (the answer text, or the sample size the
 * driver reads on the trust line) that no cited cell carries and the
 * question does not print, as one problem naming them; [] when none. */
function ungroundedProblemOf(
  field: AnswerField,
  text: string,
  questionText: string,
  cells: CitedCells,
): string[] {
  const ungrounded = ungroundedNumbers(
    text,
    questionText,
    cells.values,
    cells.counts,
    givenSpansOf(field),
  );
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
/** Whether a ranked entry names this row: the group column's value and the
 * count both match. False when the result has no count or group column. */
function isRowOfEntry(row: QueryRow, result: OkResult, entry: RankedEntry): boolean {
  const countColumn = result.countColumn;
  const groupColumn = groupColumnOf(result);
  if (countColumn === null || groupColumn === null) return false;
  return row[groupColumn] === entry.group && row[countColumn] === entry.n;
}

function backingIn(entry: RankedEntry, result: OkResult): Backing {
  const index = result.rows.findIndex((row) => isRowOfEntry(row, result, entry));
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
  const cited = citedOkOf(answer, executed).map((query) => query.result);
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

// --- the rows the answer uses ---

/** A cited query whose result was ok: the only kind that backs anything. */
export type CitedOkQuery = ExecutedQuery & { readonly result: OkResult };

/** One row of a cited result, by its 0-based position. */
export interface UsedRow {
  readonly query: CitedOkQuery;
  readonly index: number;
}

/** The cited queries whose result was ok, in query order. */
export function citedOkOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): readonly CitedOkQuery[] {
  return executed.filter(
    (query): query is CitedOkQuery => answer.evidence.includes(query.id) && query.result.ok,
  );
}

function isRowPrinted(row: QueryRow, printed: readonly PrintedNumber[]): boolean {
  return Object.entries(row).some(([column, cell]) => {
    if (COUNT_COLUMNS.has(column)) return false;
    const value = numericValueOf(cell);
    return value !== null && printed.some((number) => matchesCell(number, value));
  });
}

function isRowRanked(row: QueryRow, result: OkResult, ranked: readonly RankedEntry[]): boolean {
  return ranked.some((entry) => isRowOfEntry(row, result, entry));
}

/** The rows of the cited results the answer uses: a non-count cell matches
 * a figure the answer prints, or a ranked entry names the row. */
export function usedRowsOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): readonly UsedRow[] {
  const cells = citedCellsOf(answer, executed);
  const printed = claimedNumbers(
    answer.answer,
    [...cells.values, ...cells.counts],
    givenSpansOf('answer'),
  );
  return citedOkOf(answer, executed).flatMap((query) =>
    query.result.rows.flatMap((row, index) =>
      isRowPrinted(row, printed) || isRowRanked(row, query.result, answer.ranked)
        ? [{ query, index }]
        : [],
    ),
  );
}

/** "q1 row 3; q2 rows 1, 4": rows by query, 1-based. */
function rowsLabelOf(rows: readonly UsedRow[]): string {
  const ids = [...new Set(rows.map(({ query }) => query.id))];
  return ids
    .map((id) => {
      const positions = rows
        .filter(({ query }) => query.id === id)
        .map(({ index }) => String(index + 1));
      return `${id} ${positions.length === 1 ? 'row' : 'rows'} ${positions.join(', ')}`;
    })
    .join('; ');
}

/** The solid rule, shared by the turn and the eval's trust check: a thin
 * row the answer uses refuses solid; when the answer uses no row, every
 * cited row must be thick. [] for any other trust word, and when nothing
 * is cited (the chat prints that answer ungrounded; the eval has its own
 * check for it). */
export function solidRowProblems(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): string[] {
  if (answer.trust !== 'solid') return [];
  const used = usedRowsOf(answer, executed);
  if (used.length > 0) {
    const thinUsed = used.filter(({ query, index }) => query.result.thinRows.includes(index));
    if (thinUsed.length === 0) return [];
    return [
      `trust solid over thin rows the answer uses: ${rowsLabelOf(thinUsed)} (a figure two rows share counts for both). A thin row may be reported with the word thin, never as solid; unrank it, or leave its figures out`,
    ];
  }
  const thin = citedOkOf(answer, executed).flatMap((query) =>
    query.result.thinRows.map((index) => ({ query, index })),
  );
  if (thin.length === 0) return [];
  return [
    `trust solid over thin rows: ${rowsLabelOf(thin)}. The answer prints no figure beyond counts (n, n_days) and ranks nothing, so every cited row must be thick for solid; say thin, or print the thick rows' figures`,
  ];
}

/** The harness's checks on an answer: a query ran before an answer citing
 * nothing (not-in-data apart); missing and the trust word agree; every
 * cited query ran this turn and
 * succeeded; every number in the answer is a cited cell or in the
 * question; solid rests on the rows the answer uses; every ranked group is
 * a thick row of a cited result. */
export function checkAnswer(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
  questionText: string,
): AnswerCheck {
  const problems = [
    ...noQueryProblems(answer, executed),
    ...missingProblems(answer),
    ...evidenceProblems(answer, executed),
    ...numberProblems(answer, executed, questionText),
    ...solidRowProblems(answer, executed),
    ...rankedProblems(answer, executed),
  ];
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

// --- the trust line ---

/** The trust line the driver reads under every answer, and the line naming
 * what is not in the data when the answer rests on nothing captured. The
 * chat, the session history and the eval transcript print these, so the
 * line is rendered once. */
export function renderTrustLines(answer: AnswerEnvelope): readonly string[] {
  return [
    `Trust: ${answer.trust} - ${stripControlCharacters(answer.sampleSize)}`,
    ...(answer.missing === null ? [] : [`Not in the data: ${notCapturedOf(answer.missing).name}`]),
  ];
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
    totals: result.totals,
  });
}
