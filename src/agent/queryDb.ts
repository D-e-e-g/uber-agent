import { constants, DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type { Dataset } from './dataset.js';
import { MEANING_VIEWS, viewDdlOf } from './meaning.js';
import {
  DAYS_TABLE,
  RUNS_TABLE,
  WEEKS_TABLE,
  columnNamesOf,
  ddlOf,
  type TableSpec,
} from './tables.js';

// The read-only query database: the dataset's rows in an in-memory SQLite the
// model may only read, plus the meaning layer's views (meaning.ts), created
// after the rows are loaded and before the lock. The only module that
// imports node:sqlite.
//
// Enforcement (model proposes, harness decides)
// - authorizer allow-list: after the rows and views are in, every statement is
//   authorized action by action; SELECT, READ, FUNCTION and RECURSIVE pass,
//   everything else (writes, DDL, ATTACH, every PRAGMA - including the one
//   that would switch query_only back off) is refused at prepare time.
//   `PRAGMA query_only = ON` stays set as a second layer.
// - one statement: text holding a second statement is refused before SQLite
//   sees it, so nothing of it runs.
// - bounded results: rows past MAX_RESULT_ROWS are cut and the result says so.
// - no crash: a bad query is a result the model can read and correct.
//
// Known limit: nothing bounds a query's CPU time. node:sqlite exposes no
// interrupt or progress handler, so an unbounded recursive CTE or a many-way
// cross join blocks the process until it finishes; the row cap bounds memory,
// not time. (Bare REINDEX is the one statement the authorizer never sees; it
// is a no-op here, there are no indexes.)

/** Under half the stored runs, so the model aggregates rather than dumping
 * the table, while a full day of runs still fits. */
export const MAX_RESULT_ROWS = 50;

const ALLOWED_ACTIONS: ReadonlySet<number> = new Set([
  constants.SQLITE_SELECT,
  constants.SQLITE_READ,
  constants.SQLITE_FUNCTION,
  constants.SQLITE_RECURSIVE,
]);
/** sqlite3.h SQLITE_AUTH, the errcode of every authorizer denial;
 * node:sqlite's constants do not export it. */
const SQLITE_AUTH = 23;
const TRUNCATION_NOTE = `Showing the first ${String(MAX_RESULT_ROWS)} rows of more; aggregate (GROUP BY, COUNT, SUM) or add a LIMIT instead of reading rows.`;

export type SqlValue = string | number | null;
export type QueryRow = Readonly<Record<string, SqlValue>>;

export type QueryResult =
  | {
      readonly ok: true;
      /** The result's column names, in order, known even when no row matched. */
      readonly columns: readonly string[];
      readonly rows: readonly QueryRow[];
      readonly truncated: boolean;
      readonly note: string | null;
    }
  | {
      readonly ok: false;
      readonly kind: 'not-authorized' | 'multiple-statements' | 'sql-error';
      readonly message: string;
    };

export interface QueryDb {
  runQuery(sql: string): QueryResult;
  close(): void;
}

// --- one statement ---

/** SQL split on the semicolons outside quotes and comments, comments
 * dropped, so a second statement is found wherever it hides. SQLite would
 * compile only the first statement anyway; the split makes the refusal
 * explicit instead of silently dropping the rest. Bracket and backtick
 * identifiers are not quote-aware, so a semicolon inside one over-refuses
 * (fails closed). */
function statementsOf(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let index = 0;
  while (index < sql.length) {
    const char = sql[index] ?? '';
    const pair = sql.slice(index, index + 2);
    if (pair === '--') {
      const end = sql.indexOf('\n', index);
      index = end === -1 ? sql.length : end;
    } else if (pair === '/*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
    } else if (char === "'" || char === '"') {
      const end = sql.indexOf(char, index + 1);
      const stop = end === -1 ? sql.length : end + 1;
      current += sql.slice(index, stop);
      index = stop;
    } else if (char === ';') {
      statements.push(current);
      current = '';
      index += 1;
    } else {
      current += char;
      index += 1;
    }
  }
  return [...statements, current].filter((statement) => statement.trim() !== '');
}

// --- loading ---

/** A row value bound for insert. NaN would bind as NULL, which means "not
 * known" here, so a non-finite number is refused instead of stored. */
function toSqlValue(value: unknown, column: string): SqlValue {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error(`${column}: cannot store ${String(value)} in SQLite`);
}

function loadTable(db: DatabaseSync, table: TableSpec<unknown>, rows: readonly unknown[]): void {
  const names = columnNamesOf(table);
  const insert = db.prepare(
    `INSERT INTO ${table.name} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
  );
  for (const row of rows) {
    const record = row as Readonly<Record<string, unknown>>;
    insert.run(...names.map((name) => toSqlValue(record[name], `${table.name}.${name}`)));
  }
}

function lockReadOnly(db: DatabaseSync): void {
  db.exec('PRAGMA query_only = ON');
  db.setAuthorizer((action) =>
    ALLOWED_ACTIONS.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY,
  );
}

// --- querying ---

/** A result value as the model sees it. Integers arrive as numbers (an
 * integer past 2^53 throws inside node:sqlite and comes back as a
 * sql-error); a blob is refused rather than rendered as bytes. */
function fromSqlValue(value: SQLOutputValue, column: string): SqlValue {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  throw new Error(`${column}: binary values cannot be shown`);
}

function toQueryRow(row: Readonly<Record<string, SQLOutputValue>>): QueryRow {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => [column, fromSqlValue(value, column)]),
  );
}

/** Up to one row past the cap, so "more rows exist" is known without
 * materializing an unbounded result. */
function readRows(db: DatabaseSync, sql: string): { columns: string[]; rows: QueryRow[] } {
  const statement = db.prepare(sql);
  const columns = statement.columns().map((column) => column.name);
  const rows: QueryRow[] = [];
  for (const row of statement.iterate()) {
    rows.push(toQueryRow(row));
    if (rows.length > MAX_RESULT_ROWS) break;
  }
  return { columns, rows };
}

function isAuthorizerDenial(error: unknown): boolean {
  return error instanceof Error && 'errcode' in error && error.errcode === SQLITE_AUTH;
}

function failureOf(error: unknown): QueryResult {
  const message = error instanceof Error ? error.message : String(error);
  const kind = isAuthorizerDenial(error) ? 'not-authorized' : 'sql-error';
  return { ok: false, kind, message };
}

function runQueryOn(db: DatabaseSync, sql: string): QueryResult {
  const statements = statementsOf(sql);
  if (statements.length === 0) {
    return { ok: false, kind: 'sql-error', message: 'empty query: nothing to run' };
  }
  if (statements.length > 1) {
    return {
      ok: false,
      kind: 'multiple-statements',
      message: `one statement per query, got ${String(statements.length)}; nothing ran`,
    };
  }
  try {
    const { columns, rows } = readRows(db, sql);
    const truncated = rows.length > MAX_RESULT_ROWS;
    return {
      ok: true,
      columns,
      rows: truncated ? rows.slice(0, MAX_RESULT_ROWS) : rows,
      truncated,
      note: truncated ? TRUNCATION_NOTE : null,
    };
  } catch (error: unknown) {
    return failureOf(error);
  }
}

/** Build the in-memory database from the dataset, then lock it read-only. */
export function openQueryDb(dataset: Dataset): QueryDb {
  const db = new DatabaseSync(':memory:');
  const rowsByTable = [
    [RUNS_TABLE, dataset.runs],
    [DAYS_TABLE, dataset.days],
    [WEEKS_TABLE, dataset.weeks],
  ] as const;
  for (const [table, rows] of rowsByTable) {
    db.exec(ddlOf(table));
    loadTable(db, table, rows);
  }
  for (const view of MEANING_VIEWS) db.exec(viewDdlOf(view));
  lockReadOnly(db);
  return {
    runQuery: (sql) => runQueryOn(db, sql),
    close: () => {
      db.close();
    },
  };
}
