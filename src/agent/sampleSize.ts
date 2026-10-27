import type { QueryResult, QueryRow } from './queryDb.js';
import { DAY_COUNT_COLUMN, RUN_COUNT_COLUMN } from './tables.js';

// The sample-size guard (D5): the model proposes an aggregate, the harness
// decides whether its groups are big enough to rank.
//
// Vocabulary
// - count column: `n` (runs) or `n_days` (days) - the column an aggregate
//   query must return so every group carries its own sample size. `n` wins
//   when both are present.
// - thin: a group whose count is below the minimum for its unit, or whose
//   count is not a whole number at all. May be reported, never ranked.
// - no-ranking note: the sentence added to a result with any thin group. It
//   names the thin rows by their 1-based position, so the model reads which
//   groups are thin from the note alone; thinRows carries the same rows as
//   0-based indices for the harness's own check on the answer (PR 3).
// - aggregate query: SQL using GROUP BY or an aggregate function call. A
//   text check: it can be dodged, and the driver's grading is the last line.
// - totals: the whole behind the groups (the sum of the counts, how many
//   groups, how many thin), carried as cells so the model may state them
//   without adding rows up in prose (diagnosis step 4). Only where the
//   rows ARE the whole: a truncated result and a row-level listing whose
//   count is COUNT(*) OVER () (the same n on every row) carry none.

/** Driver-picked starting values (D5), tuned only on evidence. */
export const MIN_RUNS_PER_SLICE = 5;
export const MIN_DAYS_PER_SLICE = 3;

export type CountColumn = typeof RUN_COUNT_COLUMN | typeof DAY_COUNT_COLUMN;

interface SliceRule {
  readonly minimum: number;
  readonly unit: 'runs' | 'days';
}

const SLICE_RULE_BY_COLUMN: Readonly<Record<CountColumn, SliceRule>> = {
  [RUN_COUNT_COLUMN]: { minimum: MIN_RUNS_PER_SLICE, unit: 'runs' },
  [DAY_COUNT_COLUMN]: { minimum: MIN_DAYS_PER_SLICE, unit: 'days' },
};

/** The aggregate calls the model is expected to write, matched as `name(`
 * anywhere in the text - inside a string or comment too, which over-flags
 * (fails closed). */
const AGGREGATE_CALL_PATTERN =
  /\b(?:count|sum|avg|min|max|total|group_concat|string_agg|json_group_array|json_group_object|median|percentile|percentile_cont|percentile_disc)\s*\(/i;
const GROUP_BY_PATTERN = /\bgroup\s+by\b/i;

/** The whole behind a grouped result, as cells the answer may cite. */
export interface ResultTotals {
  /** The sum of the numeric counts over every row. */
  readonly n_total: number;
  /** How many rows (groups) the result has. */
  readonly groups: number;
  /** How many of them are thin. */
  readonly thin_groups: number;
}

export type GuardedResult =
  | (Extract<QueryResult, { ok: true }> & {
      /** Which count column was read; null for a non-aggregate query. */
      readonly countColumn: CountColumn | null;
      /** 0-based indices into rows of the thin groups, ascending. */
      readonly thinRows: readonly number[];
      /** The totals of an aggregate result; null for a non-aggregate query. */
      readonly totals: ResultTotals | null;
    })
  | Extract<QueryResult, { ok: false }>
  | { readonly ok: false; readonly kind: 'missing-n'; readonly message: string };

/** Whether the SQL aggregates: GROUP BY, or any aggregate function call. */
export function isAggregateQuery(sql: string): boolean {
  return GROUP_BY_PATTERN.test(sql) || AGGREGATE_CALL_PATTERN.test(sql);
}

/** Read from the statement's column list, so a GROUP BY that matched no row
 * still shows whether it carried its count. */
function countColumnOf(columns: readonly string[]): CountColumn | null {
  if (columns.includes(RUN_COUNT_COLUMN)) return RUN_COUNT_COLUMN;
  if (columns.includes(DAY_COUNT_COLUMN)) return DAY_COUNT_COLUMN;
  return null;
}

function isThin(row: QueryRow, column: CountColumn): boolean {
  const count = row[column];
  return !Number.isInteger(count) || (count as number) < SLICE_RULE_BY_COLUMN[column].minimum;
}

/** Names the thin rows by 1-based position so the note stands on its own. */
function noRankingNoteFor(
  column: CountColumn,
  thinRows: readonly number[],
  rowCount: number,
): string {
  const { minimum, unit } = SLICE_RULE_BY_COLUMN[column];
  const positions = thinRows.map((index) => String(index + 1)).join(', ');
  return `Thin groups (under ${String(minimum)} ${unit}; rows ${positions} of ${String(rowCount)}): they may be reported, but not ranked and not called best or worst.`;
}

function joinNotes(notes: readonly (string | null)[]): string | null {
  const present = notes.filter((note): note is string => note !== null);
  return present.length === 0 ? null : present.join(' ');
}

const MISSING_COUNT_MESSAGE = `an aggregate query must return its sample size: COUNT(*) AS ${RUN_COUNT_COLUMN} per group (runs), COUNT(*) AS ${DAY_COUNT_COLUMN} at day grain, or COUNT(*) OVER () AS ${RUN_COUNT_COLUMN} on a row-level query that uses an aggregate or window`;

/** A row-level listing's count, the same on every row: summing it would
 * multiply it. */
const WINDOW_COUNT_PATTERN = /\bcount\s*\(\s*\*\s*\)\s*over\s*\(/i;

/** Pure: the totals of an aggregate result read from its count column; a
 * count that is not a number adds nothing. null without a count column,
 * and null when the rows are not the whole (`isWhole` false: truncated,
 * or counted by a window). */
export function totalsOf(
  rows: readonly QueryRow[],
  countColumn: CountColumn | null,
  thinRows: readonly number[],
  isWhole = true,
): ResultTotals | null {
  if (countColumn === null || !isWhole) return null;
  const n_total = rows.reduce((sum, row) => {
    const count = row[countColumn];
    return typeof count === 'number' ? sum + count : sum;
  }, 0);
  return { n_total, groups: rows.length, thin_groups: thinRows.length };
}

/** Pure: wraps a query result with the sample-size rule. A failed result and
 * a non-aggregate query pass through; an aggregate without its count column
 * is refused; thin groups are marked, the no-ranking note added and the
 * totals carried. */
export function guardSampleSize(sql: string, result: QueryResult): GuardedResult {
  if (!result.ok) return result;
  if (!isAggregateQuery(sql)) {
    return { ...result, countColumn: null, thinRows: [], totals: null };
  }
  const countColumn = countColumnOf(result.columns);
  if (countColumn === null) {
    return { ok: false, kind: 'missing-n', message: MISSING_COUNT_MESSAGE };
  }
  const thinRows = result.rows.flatMap((row, index) => (isThin(row, countColumn) ? [index] : []));
  const note = joinNotes([
    result.note,
    thinRows.length > 0 ? noRankingNoteFor(countColumn, thinRows, result.rows.length) : null,
  ]);
  const isWhole = !result.truncated && !WINDOW_COUNT_PATTERN.test(sql);
  return {
    ...result,
    note,
    countColumn,
    thinRows,
    totals: totalsOf(result.rows, countColumn, thinRows, isWhole),
  };
}
