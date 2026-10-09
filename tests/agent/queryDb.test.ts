import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildDataset, type Dataset } from '../../src/agent/dataset.js';
import {
  MAX_RESULT_ROWS,
  openQueryDb,
  type QueryDb,
  type QueryResult,
  type QueryRow,
} from '../../src/agent/queryDb.js';
import {
  columnNamesOf,
  ddlOf,
  RUNS_TABLE,
  schemaTextOf,
  TABLES,
  type TableSpec,
} from '../../src/agent/tables.js';
import { GOLDEN_DATA_DIR } from '../../src/config.js';
import { loadDataStore } from '../../src/store/csv.js';
import { loadWeather } from '../../src/store/weather.js';

// The read-only query database (M4 Task 5): the dataset's run, day, and week
// rows in an in-memory SQLite the model may only read. One declaration
// (tables.ts) drives both the DDL and the schema text the model reads, so the
// two can never list different columns. A query that writes, attaches,
// changes a pragma, or carries a second statement is refused and nothing
// runs; a bad query comes back as a tool result, never a crash; a result over
// the cap is cut with a visible note. Not known is SQL NULL, so = and !=
// never match it - only IS NULL does (driver, 2026-10-09).

const GOLDEN_RUN_COUNT = 61;

let golden: Dataset;

beforeAll(async () => {
  const store = await loadDataStore(GOLDEN_DATA_DIR);
  const weather = await loadWeather(GOLDEN_DATA_DIR);
  golden = buildDataset([{ label: 'golden', store, weather }]);
});

/** The rows of a query that must succeed. */
function rowsOf(result: QueryResult): readonly QueryRow[] {
  if (!result.ok) throw new Error(`query failed (${result.kind}): ${result.message}`);
  return result.rows;
}

/** The single value of a one-row, one-column query that must succeed. */
function scalarOf(db: QueryDb, sql: string): unknown {
  const rows = rowsOf(db.runQuery(sql));
  expect(rows).toHaveLength(1);
  const values = Object.values(rows[0] ?? {});
  expect(values).toHaveLength(1);
  return values[0];
}

function runCountOf(db: QueryDb): unknown {
  return scalarOf(db, 'SELECT COUNT(*) AS n FROM runs');
}

/** The column names between the parentheses of a CREATE TABLE statement. */
function ddlColumnsOf(ddl: string): { name: string; type: string }[] {
  const open = ddl.indexOf('(');
  const close = ddl.lastIndexOf(')');
  return ddl
    .slice(open + 1, close)
    .split(',')
    .map((column) => {
      const [name = '', type = ''] = column.trim().split(/\s+/);
      return { name, type };
    });
}

/** The schema text's block for one table: from its header line (the line
 * naming the table and its grain) to the next table's header line. */
function schemaBlockOf(text: string, table: TableSpec<unknown>): string {
  const lines = text.split('\n');
  const isHeaderOf = (spec: TableSpec<unknown>, line: string): boolean =>
    line.includes(spec.name) && line.includes(spec.grain);
  const start = lines.findIndex((line) => isHeaderOf(table, line));
  if (start === -1) throw new Error(`no header line naming ${table.name} and its grain`);
  const others = TABLES.filter((spec) => spec.name !== table.name) as TableSpec<unknown>[];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => others.some((spec) => isHeaderOf(spec, line)));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

describe('a write is refused and the data is unchanged', () => {
  let db: QueryDb;

  beforeEach(() => {
    db = openQueryDb(golden);
  });

  afterEach(() => {
    db.close();
  });

  it.each([
    ['INSERT', 'INSERT INTO runs (run_id) VALUES (999)'],
    ['DELETE', 'DELETE FROM runs'],
    ['UPDATE', 'UPDATE runs SET total_cents = 0'],
  ])('integration: a write statement (%s) is refused and the data is unchanged', (_, sql) => {
    // Act
    const result = db.runQuery(sql);

    // Assert
    expect(result).toMatchObject({ ok: false, kind: 'not-authorized' });
    expect(runCountOf(db)).toBe(GOLDEN_RUN_COUNT);
    expect(scalarOf(db, 'SELECT COUNT(*) AS n FROM runs WHERE total_cents = 0')).toBe(
      golden.runs.filter((run) => run.total_cents === 0).length,
    );
  });

  it('refuses PRAGMA query_only = OFF, and the write after it is refused too', () => {
    // Act
    const pragma = db.runQuery('PRAGMA query_only = OFF');
    const insert = db.runQuery('INSERT INTO runs (run_id) VALUES (999)');

    // Assert
    expect(pragma).toMatchObject({ ok: false, kind: 'not-authorized' });
    expect(insert).toMatchObject({ ok: false, kind: 'not-authorized' });
    expect(runCountOf(db)).toBe(GOLDEN_RUN_COUNT);
  });

  it('refuses PRAGMA query_only = OFF and a write sent as one string, running neither', () => {
    // Act
    const result = db.runQuery('PRAGMA query_only = OFF; INSERT INTO runs (run_id) VALUES (999)');

    // Assert
    expect(result).toMatchObject({ ok: false, kind: 'multiple-statements' });
    expect(runCountOf(db)).toBe(GOLDEN_RUN_COUNT);
    expect(db.runQuery('INSERT INTO runs (run_id) VALUES (999)')).toMatchObject({
      ok: false,
      kind: 'not-authorized',
    });
  });

  it.each([
    ['ATTACH', "ATTACH DATABASE ':memory:' AS x"],
    ['CREATE TEMP TABLE', 'CREATE TEMP TABLE z (a)'],
    ['DROP TABLE', 'DROP TABLE runs'],
  ])('refuses %s', (_, sql) => {
    // Act
    const result = db.runQuery(sql);

    // Assert
    expect(result).toMatchObject({ ok: false, kind: 'not-authorized' });
    expect(runCountOf(db)).toBe(GOLDEN_RUN_COUNT);
  });
});

describe('reading the golden dataset', () => {
  let db: QueryDb;

  beforeAll(() => {
    db = openQueryDb(golden);
  });

  afterAll(() => {
    db.close();
  });

  it('a window function + median() + CTE query still runs under the allow-list', () => {
    // Arrange
    const sql = `
      WITH by_day AS (
        SELECT earnings_date, SUM(total_cents) AS cents, COUNT(*) AS n
        FROM runs GROUP BY earnings_date
      )
      SELECT earnings_date, cents, n, SUM(cents) OVER (ORDER BY earnings_date) AS running
      FROM by_day`;

    // Act
    const rows = rowsOf(db.runQuery(sql));
    const allCents = scalarOf(db, 'SELECT SUM(total_cents) AS s FROM runs');
    const median = scalarOf(db, 'SELECT median(total_cents) AS m FROM runs');

    // Assert: the running total over the 6 earnings days ends at every run's payout
    expect(rows).toHaveLength(6);
    expect(rows.at(-1)?.running).toBe(allCents);
    expect(rows.reduce((sum, row) => sum + Number(row.n), 0)).toBe(GOLDEN_RUN_COUNT);
    expect(typeof median).toBe('number');
  });

  it('runs a recursive CTE', () => {
    const rows = rowsOf(
      db.runQuery(
        'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3) SELECT x FROM c',
      ),
    );

    expect(rows.map((row) => row.x)).toStrictEqual([1, 2, 3]);
  });

  it('lets the model read sqlite_master: the three tables, runs, days, and weeks', () => {
    const rows = rowsOf(
      db.runQuery("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"),
    );

    expect(rows.map((row) => row.name)).toStrictEqual(['days', 'runs', 'weeks']);
  });

  it.each([
    ['an unknown column', 'SELECT nope FROM runs', 'nope'],
    ['a syntax error', 'SELEC 1', 'syntax error'],
  ])('a SQL error (%s) comes back as a tool result, not a crash', (_, sql, inMessage) => {
    // Act + Assert: never throws
    expect(() => db.runQuery(sql)).not.toThrow();
    const result = db.runQuery(sql);

    // Assert: SQLite's own message, for the model to correct its query
    expect(result).toMatchObject({ ok: false, kind: 'sql-error' });
    expect(result.ok ? '' : result.message).toContain(inMessage);
  });

  it('an over-cap result is truncated with a visible note', () => {
    // Act
    const result = db.runQuery('SELECT run_id FROM runs ORDER BY run_id');

    // Assert: the first 50 of the 61 rows, and a note the model can read
    expect(result).toMatchObject({ ok: true, truncated: true });
    expect(rowsOf(result).map((row) => row.run_id)).toStrictEqual(
      Array.from({ length: MAX_RESULT_ROWS }, (_, index) => index + 1),
    );
    const note = result.ok ? result.note : null;
    expect(note).toMatch(/50/);
    expect(note).toMatch(/aggregat|GROUP BY|COUNT|SUM/i);
  });

  it.each([
    ['exactly the cap', 'SELECT run_id FROM runs LIMIT 50', 50],
    ['under the cap', 'SELECT run_id FROM runs WHERE run_id <= 10', 10],
  ])('a result at or under the cap (%s) is whole, with no note', (_, sql, length) => {
    const result = db.runQuery(sql);

    expect(result).toMatchObject({ ok: true, truncated: false, note: null });
    expect(rowsOf(result)).toHaveLength(length);
  });

  it('refuses a binary value rather than rendering bytes, and stays usable', () => {
    const result = db.runQuery('SELECT randomblob(4) AS b');

    expect(result).toMatchObject({ ok: false, kind: 'sql-error' });
    expect(result.ok ? '' : result.message).toContain('binary');
    expect(runCountOf(db)).toBe(GOLDEN_RUN_COUNT);
  });

  it('refuses VACUUM INTO a file as not authorized (the authorizer, not query_only, is the guard)', () => {
    const result = db.runQuery("VACUUM INTO '/nonexistent-dir/never-written.db'");

    expect(result).toMatchObject({ ok: false, kind: 'not-authorized' });
  });

  it('names the result columns even when no row matched', () => {
    const result = db.runQuery(
      "SELECT dropoff_zone, COUNT(*) AS n FROM runs WHERE dropoff_zone = 'Nowhere' GROUP BY dropoff_zone",
    );

    expect(result).toMatchObject({ ok: true, columns: ['dropoff_zone', 'n'], rows: [] });
  });

  it('a second statement after the first is refused and nothing runs', () => {
    expect(db.runQuery('SELECT 1; SELECT 2')).toMatchObject({
      ok: false,
      kind: 'multiple-statements',
    });
  });

  it.each([
    ['a trailing semicolon', 'SELECT 1;'],
    ['trailing whitespace and a semicolon', '  SELECT 1 ;  \n'],
    ['a trailing line comment', 'SELECT 1 -- comment'],
    ['a semicolon inside a string literal', "SELECT 'a;b' AS s"],
    ['a semicolon inside a quoted identifier', 'SELECT run_id AS "a;b" FROM runs LIMIT 1'],
    ['an escaped quote before a semicolon', "SELECT 'it''s; here' AS s"],
    ['a semicolon inside a block comment', 'SELECT 1 /* ; DROP TABLE runs */'],
  ])('one statement with %s runs', (_, sql) => {
    const result = db.runQuery(sql);

    expect(result.ok).toBe(true);
    expect(rowsOf(result)).toHaveLength(1);
  });

  it('unit: a != filter on a nullable column neither matches nor counts the NULL rows, IS NULL finds every one of them', () => {
    // Arrange
    const countWhere = (where: string): unknown =>
      scalarOf(db, `SELECT COUNT(*) AS n FROM runs WHERE ${where}`);

    // Act
    const notBrooklyn = countWhere("dropoff_zone != 'Brooklyn'");
    const brooklyn = countWhere("dropoff_zone = 'Brooklyn'");
    const unknown = countWhere('dropoff_zone IS NULL');
    const known = countWhere('dropoff_zone IS NOT NULL');

    // Assert: 34 not 44 - the 10 unknown zones are in neither = nor !=, and
    // only IS NULL accounts for them
    expect(notBrooklyn).toBe(34);
    expect(brooklyn).toBe(17);
    expect(unknown).toBe(10);
    expect(known).toBe(51);
    expect(34 + 17 + 10).toBe(GOLDEN_RUN_COUNT);
  });

  it('round-trips a not-known zone as SQL NULL, read back as null, never the string "none"', () => {
    const rows = rowsOf(
      db.runQuery('SELECT dropoff_zone, zone_quality FROM runs WHERE dropoff_zone IS NULL LIMIT 1'),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ dropoff_zone: null, zone_quality: null });
    expect(scalarOf(db, "SELECT COUNT(*) AS n FROM runs WHERE zone_quality = 'none'")).toBe(0);
  });

  it('has the declared columns: SELECT * returns exactly the run columns', () => {
    const rows = rowsOf(db.runQuery('SELECT * FROM runs LIMIT 1'));

    expect(Object.keys(rows[0] ?? {})).toStrictEqual([...columnNamesOf(RUNS_TABLE)]);
  });
});

describe('tables', () => {
  it.each(TABLES.map((table) => [table.name, table] as const))(
    'DDL and prompt schema list the same columns (%s)',
    (_, table) => {
      // Arrange
      const spec = table as TableSpec<unknown>;
      const columns = columnNamesOf(spec);
      const declared = spec.columns as Readonly<Record<string, { type: string; meaning: string }>>;

      // Act
      const ddl = ddlOf(spec);
      const block = schemaBlockOf(schemaTextOf(TABLES as readonly TableSpec<unknown>[]), spec);

      // Assert: the DDL creates the table with every column, in order, typed
      // as declared
      expect(ddl).toMatch(new RegExp(`^CREATE TABLE ${spec.name} \\(`));
      expect(ddlColumnsOf(ddl)).toStrictEqual(
        columns.map((name) => ({ name, type: declared[name]?.type })),
      );
      // Assert: the schema text gives every column one "name TYPE - meaning"
      // line under its table
      for (const name of columns) {
        const column = declared[name];
        const line = block
          .split('\n')
          .find((text) => text.includes(`${name} ${column?.type ?? ''}`));
        expect(line, `${spec.name}.${name} in the schema text`).toBeDefined();
        expect(line).toContain(column?.meaning);
      }
    },
  );

  it('gives every column a one-line meaning for the model', () => {
    for (const table of TABLES as readonly TableSpec<unknown>[]) {
      const declared = table.columns as Readonly<Record<string, { meaning: string }>>;
      for (const [name, { meaning }] of Object.entries(declared)) {
        expect(meaning.trim(), `${table.name}.${name}`).not.toBe('');
        expect(meaning, `${table.name}.${name}`).not.toContain('\n');
      }
    }
  });

  it('declares SQL types the golden values really have', () => {
    // INTEGER: whole numbers; REAL: any number; TEXT: strings; null anywhere
    const fits: Record<string, (value: unknown) => boolean> = {
      INTEGER: (value) => Number.isInteger(value),
      REAL: (value) => typeof value === 'number',
      TEXT: (value) => typeof value === 'string',
    };
    const [runs, days, weeks] = TABLES;
    const pairs = [
      [runs, golden.runs],
      [days, golden.days],
      [weeks, golden.weeks],
    ] as const;

    for (const [table, rows] of pairs) {
      const declared = table.columns as Readonly<Record<string, { type: string }>>;
      for (const row of rows) {
        const record: Readonly<Record<string, unknown>> = { ...row };
        for (const [name, { type }] of Object.entries(declared)) {
          const value = record[name];
          expect(
            value === null || (fits[type]?.(value) ?? false),
            `${table.name}.${name} ${type}`,
          ).toBe(true);
        }
      }
    }
  });

  it('the schema text carries the NULL rule, cents, and dead time as MAX(gap, 0)', () => {
    const text = schemaTextOf(TABLES as readonly TableSpec<unknown>[]);

    // Not known is NULL; only IS NULL / IS NOT NULL test it; = and != never match it
    expect(text).toMatch(/not known is NULL/i);
    expect(text).toMatch(/IS NULL/);
    expect(text).toMatch(/IS NOT NULL/);
    expect(text).toMatch(/=\s*and\s*!=\s*never match\s*NULL/i);
    // Money is integer cents
    expect(text).toMatch(/cents/i);
    expect(text).toMatch(/integer/i);
    // A stacked offer makes the gap negative, so dead time is MAX(gap, 0)
    expect(text).toMatch(/gap_to_next_min[^\n]*negative|negative[^\n]*gap_to_next_min/i);
    expect(text).toMatch(/MAX\(\s*gap_to_next_min\s*,\s*0\s*\)/i);
    // Double-quoted strings are identifiers in this build (DQS off)
    expect(text).toMatch(/single quotes/i);
  });
});

describe('an empty dataset', () => {
  it('opens with empty tables and closes without throwing', () => {
    // Arrange
    const db = openQueryDb(buildDataset([]));

    // Act + Assert
    expect(runCountOf(db)).toBe(0);
    expect(() => {
      db.close();
    }).not.toThrow();
  });
});
