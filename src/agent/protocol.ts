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
import { THIN_LIMITS, type GuardedResult } from './sampleSize.js';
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
//   the fields the harness enforces: the sample (n, a cited count cell;
//   unit; slice, what n counts), the missing measurement (the id of a
//   never-captured measurement from notCaptured.ts, or null), a caveats
//   list, the ids of the queries it rests on (evidence), and the groups it
//   ranks. The model picks no trust word: the harness computes it (below).
//   Its input schema is strict, so a schema-valid answer still passes every
//   check below: the schema cannot see the rows.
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
//   minutes"), the completed filter ("duration_min > 0") and the two thin
//   limits ("5 runs", "3 days"), in the answer text (the sample is a
//   number field now, so it carries no constants). Naming a rule is not a
//   claim about the data, while a bare 60 ($60 an hour, 60 runs) still is.
//   The prompt still steers the thresholds into caveats; the gate only
//   stops refusing them. The totals the guard reads
//   off an aggregate result (n_total, groups, and thin_groups when any) are
//   cells too, so the whole behind a grouped table need not be added up
//   in prose.
// - ranked entry: `{ group, n }`. The group is the value of the FIRST column
//   that is not the count column in some row of a cited result, and n is
//   that row's count (driver ruling 2026-10-10). A row the guard marked
//   thin may not be ranked.
// - trust word: how far the data carries the answer (M5 D3), one of four,
//   computed by the harness, never picked by the model (his ruling of
//   2026-10-27 after Kun), and from the data by default (his decision of
//   2026-11-07: "deterministic code for what's countable, the model only
//   for judgment"): not-in-data when `missing` names a never-captured
//   measurement; no call when the answer declines (`declined`), or when
//   nothing cited succeeded; otherwise, over the used rows (or every cited
//   row when none is used), solid when all are thick and partly thin when
//   some are. A plain answer on thick rows is solid whether or not it
//   gives advice. A checked answer carries the word and, under partly
//   thin, its share (CheckedAnswer).
// - declined: the one judgment the model adds, as a field: true when the
//   answer says the data cannot answer the question asked (too few rows,
//   or none of the slice asked about) and draws no conclusion. The
//   harness checks it against the rows, so the label and the answer
//   cannot disagree: a decline must cite a thin row or an empty result
//   that shows it, and an answer whose rows are all thin, or that cites
//   an empty result, must decline.
// - thin share: under partly thin, how many of the rows the word was read
//   from are thin, as `N of M`, printed on the trust line so the driver
//   and the grader read the same count instead of arguing an adjective.
// - sample: `{ n, unit, slice }`, the trust line's figure: n a cited count
//   cell (n or n_days, a COUNT queried under one of those names, or a
//   totals cell), unit what it counts,
//   slice which rows in his words ("Shop and pay", "days with online
//   time"). null exactly when nothing is cited. Rendered by code, graded
//   as a field: a count pin is carried by n (his ruling (b) of 2026-10-27).
// - used row: a row of a cited result that the answer rests on: a non-count
//   cell of it matches a figure the answer text prints (read the way the
//   numbers rule reads it: the results' own labels and the rule constants
//   set aside), or a ranked entry names it (group and count). Count cells
//   (n, n_days) never make a row used, and the sample's n is not read: it
//   is a count. A figure two rows share makes both used, so a thin row
//   that shares it makes the word thin (fail closed). A row of a listing
//   (no count column) carries no sample size, so it reads as thin. The word is read
//   off the used rows (his decision 1 of 2026-10-21, after Q4 was failed
//   for a thin third row its answer never touched); when no row is used,
//   off every cited row. The turn and the eval share the one function.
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

/** The four trust words, in the order the contract lists them: how far the
 * data carries the answer, from the rows by default (his decision of
 * 2026-11-07 after Kun; the vocabulary above). */
export const TRUST_WORDS = ['solid', 'partly thin', 'no call', 'not-in-data'] as const;
export type Trust = (typeof TRUST_WORDS)[number];

/** Under partly thin: the thin rows among the rows the word was read from. */
export interface ThinShare {
  readonly thin: number;
  readonly of: number;
}

/** What a sample's n counts. */
export const SAMPLE_UNITS = ['trips', 'runs', 'days', 'waits', 'weeks', 'zones'] as const;
export type SampleUnit = (typeof SAMPLE_UNITS)[number];

const SampleSchema = z.object({
  n: z.number().int().nonnegative(),
  unit: z.enum(SAMPLE_UNITS),
  slice: z.string(),
});

/** The never-captured measurement an answer names, by id, or null. */
const MissingSchema = z.enum(NOT_CAPTURED_IDS).nullable();

const AnswerEnvelopeSchema = z.object({
  action: z.literal('answer'),
  answer: nonemptyText,
  sample: SampleSchema.nullable(),
  missing: MissingSchema,
  declined: z.boolean(),
  caveats: z.array(z.string()),
  evidence: z.array(z.string()),
  ranked: z.array(RankedEntrySchema),
});

/** The answer tool's input: the envelope without its action tag. */
const AnswerInputSchema = AnswerEnvelopeSchema.omit({ action: true });

export type AnswerEnvelope = z.infer<typeof AnswerEnvelopeSchema>;
export type AnswerSample = z.infer<typeof SampleSchema>;
export type RankedEntry = z.infer<typeof RankedEntrySchema>;

/** The computed word with its share: a share exactly under partly thin,
 * null under every other word (the type holds the pairing, so a solid
 * answer cannot carry a share). */
export type TrustLabel =
  | { readonly trust: 'partly thin'; readonly thinShare: ThinShare }
  | { readonly trust: Exclude<Trust, 'partly thin'>; readonly thinShare: null };

/** An answer the harness accepted, with the trust label it computed. */
export type CheckedAnswer = AnswerEnvelope & TrustLabel;

/** Whether an answer stands on nothing: no evidence and no never-captured
 * measurement named (not-in-data is the one honest ungrounded answer:
 * there is no query to run for a measurement that was never captured).
 * The chat's banner and the eval's grounded check both read this. */
export function isUngrounded(answer: AnswerEnvelope): boolean {
  return answer.evidence.length === 0 && answer.missing === null;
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
export function toolInputSchemaOf(schema: z.ZodType): Readonly<Record<string, unknown>> {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return withoutUnsupportedKeywords(rest) as Record<string, unknown>;
}

export const QUERY_TOOL_NAME = 'query';
export const ANSWER_TOOL_NAME = 'answer';
/** The third tool, the recommendation for a day (recommend/chatTool.ts). */
export const RECOMMEND_TOOL_NAME = 'recommend';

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
  description: `Deliver the answer to the driver. answer: one to three plain sentences. sample: what the answer rests on, as {n, unit, slice}: n a count cell of a cited result (n or n_days, a COUNT you queried under one of those names, or n_total), unit one of ${SAMPLE_UNITS.join(' | ')}, slice which rows in plain words ("Shop and pay", "days with online time"); null only when you cite nothing. missing: the id of the never-captured measurement the question needs (${NOT_CAPTURED_IDS.join(' | ')}), or null when the data answers it. declined: true only when the answer says the data cannot answer the question asked (too few rows, or none of the slice asked about) and draws no conclusion; false for every other answer, a plain figure, a count or a description included. There is no trust field: the trust word is computed from the rows your answer uses, and is no call only when you decline. caveats: each caveat as one entry. evidence: the id of every query of THIS question the answer rests on (e.g. q1). ranked: the groups you call best, worst, or in order, in rank order, each as {group, n} read from a cited result (group is the value of the first non-count column exactly as shown, numbers unquoted, null for NULL; n is that row's n or n_days); empty when you rank nothing.`,
  inputSchema: toolInputSchemaOf(AnswerInputSchema),
};

/** The contract as the model reads it (the system prompt quotes it, the
 * feedback restates it). */
export const TOOL_CONTRACT = [
  `Reply with exactly one tool call: ${QUERY_TOOL_NAME} to run one SELECT, ${RECOMMEND_TOOL_NAME} for the recommendation for a day he means to go out on, or ${ANSWER_TOOL_NAME} to answer. A reply with no tool call is not accepted, whatever it says.`,
  `The trust word is computed, not written: it says how far the data carries the answer, read from the rows your answer uses (a row whose figure you print, or whose group you rank; a count n or n_days is not such a figure), or from every cited row when you print no figure and rank nothing. solid when every such row is thick; partly thin when some are thin (report the thin rows' figures, never rank them; the line prints how many of the rows are thin, as N of M); no call only when you set declined: the data cannot answer the question asked, so the answer says so, draws no conclusion, and reports the figures with the counts that show it. Decline only on a thin row or an empty result you cite; when every such row is thin or a cited result is empty, you must decline. A row with both n and n_days is thin when either is, so return n_days beside n where the days matter. not-in-data is yours to say: when the measurement the question needs was never captured, set missing to its id (${NOT_CAPTURED_IDS.join(', ')}), name it in the answer, and cite nothing if no query bears on it; missing is null under every other answer. sample is {n, unit, slice}: n a count cell of a cited result (n or n_days, a COUNT queried under one of those names, or n_total), unit what it counts, slice which rows; null only when you cite nothing. Every answer but not-in-data comes after at least one query: an answer citing nothing when no query ran this turn is refused, and you are sent to query first.`,
  "Every number in the answer must be a cell of a cited result or a number the question printed, and the sample's n a cited count cell; a group the tool marked thin may be reported but never ranked.",
].join(' ');

/** What the harness read out of one tool call: the query to run, the
 * answer to check, or why the call is refused. */
export type ReadToolCall =
  | { readonly ok: true; readonly action: 'query'; readonly sql: string }
  | { readonly ok: true; readonly action: 'answer'; readonly answer: AnswerEnvelope }
  | { readonly ok: false; readonly problems: readonly string[] };

/** A query or answer call read against its schema (strict on the request,
 * checked again here); a recommend call is read by recommend/chatTool.ts. */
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
      `tool "${quoteModelText(call.name)}" does not exist: call ${QUERY_TOOL_NAME}, ${RECOMMEND_TOOL_NAME} or ${ANSWER_TOOL_NAME}`,
    ],
  };
}

/** The one rejection of a reply that made no tool call. */
export const TEXT_REPLY_PROBLEM = `reply is text with no tool call: call ${QUERY_TOOL_NAME} to run SQL, ${RECOMMEND_TOOL_NAME} for a day he means to go out on, or ${ANSWER_TOOL_NAME} to answer`;

// --- checking an answer ---

export interface ExecutedQuery {
  readonly id: string;
  readonly sql: string;
  readonly result: GuardedResult;
}

export type AnswerCheck =
  | { readonly ok: true; readonly answer: CheckedAnswer }
  | { readonly ok: false; readonly problems: readonly string[] };

type OkResult = Extract<GuardedResult, { ok: true }>;

const MAX_QUOTED_MODEL_TEXT = 80;
const CONTROL_CHARACTER_PATTERN =
  // eslint-disable-next-line no-control-regex -- the point is to strip control characters
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Model-written text made safe to print: control characters stripped
 * (the C0 and C1 sets, so ANSI escapes in either form; the line and
 * paragraph separators; the bidi marks and overrides), newlines kept only
 * when asked, so a hostile value cannot restyle the terminal, reorder a
 * line or start a new one. */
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

/** An answer before any query ran, citing nothing, is refused unless it
 * names a never-captured measurement: the model is sent to query first. A
 * failed query still counts as run (its failure went back as the tool
 * result). */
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
  /** The count columns (n, n_days) and the totals of an aggregate result
   * (n_total, groups, thin_groups) apart, so a percentage is never grounded
   * by a count. */
  readonly counts: readonly SqlValue[];
  /** The value cells of money columns (a name saying cents, pay, tip, a
   * rate...): the only cells that ground "$0" (Q18 of the phase 4 run wrote
   * "$0 in money terms" off a zero median wait). */
  readonly money: readonly SqlValue[];
}

/** A column name that reads as money, by the words the model and the views
 * use for it; a miss here only makes "$0" need a better-named cell. Never
 * "hour": the schema's start_hour and shift_rain_hours are counts that read
 * 0 on most rows (code review of 2026-11-08). */
const MONEY_COLUMN_PATTERN =
  /cents|pay|fare|tip|promo|per_hr|hourly|\bhr\b|rate|earn|dollar|money|amount|offer|usd|revenue|income|net|gross|price|cost|total/i;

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
    money: entries
      .filter(([column]) => MONEY_COLUMN_PATTERN.test(column))
      .map(([, value]) => value),
    counts: [
      ...entries.filter(([column]) => COUNT_COLUMNS.has(column)).map(([, value]) => value),
      ...totals,
    ],
  };
}

/** A rule constant with its unit, as a pattern over the answer text ("5
 * runs", "5 or fewer runs", "3-day"); a decimal tail (5.5 runs) is not the
 * constant. */
function givenSpan(constant: number, units: string): RegExp {
  return new RegExp(
    String.raw`\b${String(constant)}(?![.,]?\d)(?:\s+or\s+(?:fewer|under|less))?[\s-]?(?:${units})\b`,
    'gi',
  );
}

/** The rule constants the system prompt hands the model, each bound to its
 * unit, so naming one in the answer needs no cell: the wait rule's break
 * cutoff in minutes, the completed filter's zero-minute floor, the two
 * thin limits. The one declared list (diagnosis step 4). */
const GIVEN_SPANS: readonly RegExp[] = [
  givenSpan(BREAK_GAP_MIN, 'min|mins|minutes?'),
  /\bduration(?:_min)?\s*>\s*0(?![.,]?\d)\b/gi,
  givenSpan(THIN_LIMITS.runs, 'runs?|trips?'),
  givenSpan(THIN_LIMITS.days, 'days?'),
];

/** Every number the answer text prints must be a cited cell or in the
 * question; one problem naming the rest, [] when none. */
function numberProblems(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
  questionText: string,
): string[] {
  const cells = citedCellsOf(answer, executed);
  const ungrounded = ungroundedNumbers(
    answer.answer,
    questionText,
    cells.values,
    cells.counts,
    GIVEN_SPANS,
    cells.money,
  );
  const named = [...new Set(ungrounded.map((number) => `"${quoteModelText(number.raw)}"`))];
  if (named.length === 0) return [];
  const pronoun = named.length === 1 ? 'it' : 'them';
  return [
    `the answer states ${named.join(', ')}: no cell of a cited result carries ${pronoun} and the question does not print ${pronoun}. Never count rows or compute in prose: query the figure itself (a COUNT for a count, the rate or share as a column), cite that query, and write the cell as it rounds; or leave the number out`,
  ];
}

/** The sample is null exactly when nothing is cited; otherwise its n is a
 * count cell of a cited result (n or n_days, a COUNT queried under one of
 * those names, or a total). */
function sampleProblems(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]): string[] {
  const cited = citedOkOf(answer, executed);
  if (answer.sample === null) {
    return cited.length === 0
      ? []
      : [
          'sample is null but the answer cites evidence: give the sample as {n, unit, slice}, n a count cell of a cited result (n or n_days, a COUNT queried as n, or n_total); query the count as n and cite it if no cited result carries one',
        ];
  }
  if (cited.length === 0) {
    return [
      `sample gives n ${String(answer.sample.n)} but nothing cited succeeded: a sample rests on cited rows, so cite the query it comes from, or set sample to null when nothing is cited`,
    ];
  }
  const counts = citedCellsOf(answer, executed).counts;
  if (counts.includes(answer.sample.n)) return [];
  return [
    `sample n ${String(answer.sample.n)} is not a count cell of a cited result (n or n_days, a COUNT queried as n, or n_total): query the count as n and cite it, or read n off the cited result`,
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
  const printed = claimedNumbers(answer.answer, [...cells.values, ...cells.counts], GIVEN_SPANS);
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

/** A used row is thin when the guard marked it, or when its result carries
 * no count column at all (a listing has no sample size to be thick by). */
function isThinUsedRow({ query, index }: UsedRow): boolean {
  return query.result.countColumn === null || query.result.thinRows.includes(index);
}

/** The rows the trust word is read from: the used rows, or every row of
 * the cited results when the answer uses none. */
function consideredRowsOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): readonly UsedRow[] {
  const used = usedRowsOf(answer, executed);
  if (used.length > 0) return used;
  return citedOkOf(answer, executed).flatMap((query) =>
    query.result.rows.map((_, index) => ({ query, index })),
  );
}

/** The trust word, computed from the rows the answer uses, or from every
 * cited row when it uses none (the vocabulary's rule). Shared by the turn
 * and the eval, so the word the driver reads and the word the eval
 * judges are one computation. */
export function trustOf(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]): Trust {
  return trustLabelOf(answer, executed).trust;
}

/** The thin share behind a partly thin word; null under every other word. */
export function thinShareOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): ThinShare | null {
  return trustLabelOf(answer, executed).thinShare;
}

const NO_CALL: TrustLabel = { trust: 'no call', thinShare: null };

/** The word and its share in one computation (the vocabulary's rule):
 * not-in-data off the missing field; no call when the answer declines or
 * nothing cited succeeded; solid or partly thin off the rows otherwise.
 * An undeclined answer on all-thin rows or an empty result never reaches
 * here accepted (declineProblems); the eval's drift check reads it fail
 * closed as no call. The turn (checkAnswer) and the eval share it. */
export function trustLabelOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): TrustLabel {
  if (answer.missing !== null) return { trust: 'not-in-data', thinShare: null };
  if (answer.declined) return NO_CALL;
  const cited = citedOkOf(answer, executed);
  if (cited.length === 0 || cited.some((query) => query.result.rows.length === 0)) return NO_CALL;
  const considered = consideredRowsOf(answer, executed);
  const thin = considered.filter(isThinUsedRow).length;
  if (thin === considered.length) return NO_CALL;
  if (thin === 0) return { trust: 'solid', thinShare: null };
  return { trust: 'partly thin', thinShare: { thin, of: considered.length } };
}

/** The decline checked against the rows, so the label and the answer
 * cannot disagree (his decision of 2026-11-07): a decline cites a thin row
 * or an empty result that shows the data cannot carry the answer; an
 * answer whose rows are all thin, or that cites an empty result, declines.
 * Not-in-data and an answer citing nothing are judged elsewhere. */
function declineProblems(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]): string[] {
  if (answer.missing !== null) return [];
  const cited = citedOkOf(answer, executed);
  if (cited.length === 0) return [];
  const empty = cited.some((query) => query.result.rows.length === 0);
  const considered = consideredRowsOf(answer, executed);
  const allThin = considered.length > 0 && considered.every(isThinUsedRow);
  const noCount = considered.some(({ query }) => query.result.countColumn === null);
  const anyThin = cited.some(
    (query) => query.result.countColumn === null || query.result.thinRows.length > 0,
  );
  if (answer.declined && !empty && !anyThin) {
    return [
      `declined is true but every cited row is thick (over ${String(THIN_LIMITS.runs)} runs or ${String(THIN_LIMITS.days)} days): state what the rows show and set declined false, or cite the count that shows the slice asked about is thin (a COUNT of 0 is thin)`,
    ];
  }
  if (!answer.declined && (empty || allThin)) {
    return [
      `${allThinCauseOf(empty, noCount)}: the data cannot answer it, so say so first with the counts that show it, report the figures without a conclusion, and set declined true`,
    ];
  }
  return [];
}

/** Why an undeclined answer must decline: the empty result, the listing
 * (a row with no count column has no sample size to be thick by: the fix is
 * a count beside it), or the thin counts. */
function allThinCauseOf(empty: boolean, noCount: boolean): string {
  if (empty) return 'a cited result is empty';
  if (noCount) {
    return 'a row the answer rests on comes from a result with no count column, so it has no sample size and reads as thin: add COUNT(*) AS n (or n_days) to that query, or cite a count beside it and rest the answer on that';
  }
  return 'every row the answer rests on is thin';
}

/** The rows the trust word was read from, for the eval's detail line. */
export function trustRowsLabelOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): string {
  const empty = citedOkOf(answer, executed).filter((query) => query.result.rows.length === 0);
  if (empty.length > 0) return `empty cited result: ${empty.map((query) => query.id).join(', ')}`;
  const used = usedRowsOf(answer, executed);
  const thin = consideredRowsOf(answer, executed).filter(isThinUsedRow);
  const which = used.length > 0 ? `used ${rowsLabelOf(used)}` : 'no row used, every cited row read';
  return `${which}${thin.length === 0 ? '' : `; thin: ${rowsLabelOf(thin)}`}`;
}

/** The harness's checks on an answer: a query ran before an answer citing
 * nothing (not-in-data apart); every cited query ran this turn and
 * succeeded; every number in the answer is a cited cell or in the
 * question; the sample's n is a cited count cell; every ranked group is a
 * thick row of a cited result. An accepted answer carries the trust word
 * computed from its rows. */
export function checkAnswer(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
  questionText: string,
): AnswerCheck {
  const problems = [
    ...noQueryProblems(answer, executed),
    ...evidenceProblems(answer, executed),
    ...numberProblems(answer, executed, questionText),
    ...sampleProblems(answer, executed),
    ...rankedProblems(answer, executed),
    ...declineProblems(answer, executed),
  ];
  return problems.length === 0
    ? { ok: true, answer: { ...answer, ...trustLabelOf(answer, executed) } }
    : { ok: false, problems };
}

// --- the trust line ---

/** The sample as the driver reads it: "41 trips (Shop and pay)". */
export function sampleTextOf(sample: AnswerSample | null): string {
  if (sample === null) return 'nothing cited';
  const slice = stripControlCharacters(sample.slice).trim();
  return `${String(sample.n)} ${unitTextOf(sample)}${slice === '' ? '' : ` (${slice})`}`;
}

/** The unit in the singular for a sample of one ("1 day", never "1 days":
 * Q8 of the phase 4 run); every unit is a plain English plural in s. */
function unitTextOf(sample: AnswerSample): string {
  return sample.n === 1 ? sample.unit.slice(0, -1) : sample.unit;
}

/** The trust line the driver reads under every answer, and the line naming
 * what is not in the data when the answer rests on nothing captured. The
 * chat, the session history and the eval transcript print these, so the
 * line is rendered once, by code, never by the model. */
export function renderTrustLines(answer: CheckedAnswer): readonly string[] {
  return [
    `Trust: ${trustTextOf(answer)} - ${sampleTextOf(answer.sample)}`,
    ...(answer.missing === null ? [] : [`Not in the data: ${notCapturedOf(answer.missing).name}`]),
  ];
}

/** The word as the driver reads it, with its share under partly thin:
 * "partly thin: 1 of 3". */
export function trustTextOf(answer: Pick<CheckedAnswer, 'trust' | 'thinShare'>): string {
  const { trust, thinShare } = answer;
  if (thinShare === null) return trust;
  return `${trust}: ${String(thinShare.thin)} of ${String(thinShare.of)}`;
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
