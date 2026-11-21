import { MAX_RESULT_ROWS, type QueryDb, type QueryRow } from '../agent/queryDb.js';
import { shiftIsoDate } from '../weather/localTime.js';

// Reading the read model for the weekly summary: the same read-only
// database and the same views the chat queries, read by fixed SQL. The
// only text that reaches the SQL from outside is a week's start date, and
// it is let in only as a date.

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAYS_PER_WEEK = 7;

/** A date as a SQL literal; anything that is not YYYY-MM-DD is a bug. */
export function dateLiteral(date: string): string {
  if (!ISO_DATE_PATTERN.test(date)) throw new Error(`not a date: ${JSON.stringify(date)}`);
  return `'${date}'`;
}

/** The Monday after `weekStart`: the first day that is not in that pay
 * week. A week is the seven days from its Monday, whatever end date its
 * week row carries, so the heading and every figure cut it the same way. */
export function weekEndOf(weekStart: string): string {
  return shiftIsoDate(weekStart, DAYS_PER_WEEK);
}

/** The earnings days of the pay week that starts on `weekStart`. */
export function inWeekSql(column: string, weekStart: string): string {
  const end = weekEndOf(weekStart);
  return `${column} >= ${dateLiteral(weekStart)} AND ${column} < ${dateLiteral(end)}`;
}

/** Every earnings day up to the end of that week: the record as it stood
 * when the week closed, so an older week's summary never reads a later one. */
export function throughWeekSql(column: string, weekStart: string): string {
  return `${column} < ${dateLiteral(weekEndOf(weekStart))}`;
}

/** Every earnings day before that week: what was usual when it began. */
export function beforeWeekSql(column: string, weekStart: string): string {
  return `${column} < ${dateLiteral(weekStart)}`;
}

function pageOf(db: QueryDb, sql: string): readonly QueryRow[] {
  const result = db.runQuery(sql);
  if (!result.ok) throw new Error(`summary SQL failed (${result.kind}): ${result.message}`);
  if (result.truncated) throw new Error(`summary SQL was cut at ${String(MAX_RESULT_ROWS)} rows`);
  return result.rows;
}

/** Every row of an ORDER BY query, read a page at a time: the database
 * cuts any one result at its row cap, and a ranking cut short would drop
 * groups without a word. `orderedSql` ends with its ORDER BY and no LIMIT. */
export function allRowsOf(db: QueryDb, orderedSql: string): readonly QueryRow[] {
  const rows: QueryRow[] = [];
  for (;;) {
    const page = pageOf(
      db,
      `${orderedSql} LIMIT ${String(MAX_RESULT_ROWS)} OFFSET ${String(rows.length)}`,
    );
    rows.push(...page);
    if (page.length < MAX_RESULT_ROWS) return rows;
  }
}

/** The one row of an aggregate query. */
export function rowOf(db: QueryDb, sql: string): QueryRow {
  const [row] = pageOf(db, sql);
  if (row === undefined) throw new Error(`summary SQL returned no row: ${sql}`);
  return row;
}

export function numberOf(row: QueryRow, column: string): number | null {
  const value = row[column];
  return typeof value === 'number' ? value : null;
}

/** A count or sum that is always there; NULL (no rows summed) reads 0. */
export function wholeOf(row: QueryRow, column: string): number {
  return numberOf(row, column) ?? 0;
}

export function textOf(row: QueryRow, column: string): string | null {
  const value = row[column];
  return typeof value === 'string' ? value : null;
}
