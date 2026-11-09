import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import { buildDataset, type Dataset } from '../../src/agent/dataset.js';
import {
  openQueryDb,
  type QueryDb,
  type QueryResult,
  type QueryRow,
} from '../../src/agent/queryDb.js';
import {
  guardSampleSize,
  isAggregateQuery,
  THIN_LIMITS,
  isThinCount,
  totalsOf,
  type GuardedResult,
} from '../../src/agent/sampleSize.js';

// The sample-size guard (M4 Task 6, plan D5): the model proposes, the harness
// decides. An aggregate query must carry its own count - `n` (runs) or
// `n_days` (days) - or it is refused back to the model. A group at or under
// the limit (5 runs, 3 days; thin = n <= limit, one shape everywhere, his
// ruling of 2026-10-27) is thin: it may be reported, never ranked, and the
// result says so.

const GROUP_BY_ZONE_SQL =
  'SELECT dropoff_zone, AVG(total_cents) AS avg_cents FROM runs GROUP BY dropoff_zone';
/** Stands in for the query's own note: the guard carries it through unread. */
const QUERY_NOTE = 'TRUNCATED';

/** An ok result as queryDb would return it; columns default to the first
 * row's keys, so a zero-row result must name its columns. */
function okResult(
  rows: readonly QueryRow[],
  truncated = false,
  note: string | null = null,
  columns: readonly string[] = Object.keys(rows[0] ?? {}),
) {
  return { ok: true, columns, rows, truncated, note } as const satisfies QueryResult;
}

type GuardedOk = Extract<GuardedResult, { ok: true }>;

/** The guarded result of a query that must pass the guard. */
function passed(result: GuardedResult): GuardedOk {
  if (!result.ok) throw new Error(`guard refused (${result.kind}): ${result.message}`);
  return result;
}

/** Row indices whose count column is at or under the limit. */
function thinIndicesOf(rows: readonly QueryRow[], column: string, limit: number): number[] {
  return rows.flatMap((row, index) => {
    const count = row[column];
    return typeof count === 'number' && count > limit ? [] : [index];
  });
}

describe('an aggregate query must carry its count', () => {
  it('unit: an aggregate query without n is refused', () => {
    // Arrange
    const result = okResult([{ dropoff_zone: 'Astoria', avg_cents: 1200 }]);

    // Act
    const guarded = guardSampleSize(GROUP_BY_ZONE_SQL, result);

    // Assert: refused back to the model, telling it which column to add
    expect(guarded).toMatchObject({ ok: false, kind: 'missing-n' });
    const message = guarded.ok ? '' : guarded.message;
    expect(message).toMatch(/\bn\b/);
    expect(message).toMatch(/n_days/);
    expect(message).toMatch(/COUNT\(\*\) AS n/);
  });

  it('unit: an aggregate without GROUP BY and without n is refused', () => {
    const guarded = guardSampleSize(
      'SELECT AVG(total_cents) AS avg_cents FROM runs',
      okResult([{ avg_cents: 1850 }]),
    );

    expect(guarded).toMatchObject({ ok: false, kind: 'missing-n' });
  });

  it('unit: a GROUP BY that matched no row still passes when it carried n: no groups, nothing thin', () => {
    const sql =
      "SELECT dropoff_zone, COUNT(*) AS n FROM runs WHERE dropoff_zone = 'Nowhere' GROUP BY dropoff_zone";

    const guarded = passed(guardSampleSize(sql, okResult([], false, null, ['dropoff_zone', 'n'])));

    expect(guarded.countColumn).toBe('n');
    expect(guarded.rows).toStrictEqual([]);
    expect(guarded.thinRows).toStrictEqual([]);
    expect(guarded.note).toBeNull();
  });

  it('unit: a GROUP BY that matched no row and carried no count column is refused', () => {
    const guarded = guardSampleSize(
      GROUP_BY_ZONE_SQL,
      okResult([], false, null, ['dropoff_zone', 'avg_cents']),
    );

    expect(guarded).toMatchObject({ ok: false, kind: 'missing-n' });
  });
});

describe('thin groups', () => {
  const sql =
    'SELECT dropoff_zone, COUNT(*) AS n, AVG(total_cents) AS avg_cents FROM runs GROUP BY dropoff_zone';

  it('unit: isThinCount is the one thin test: at or under the limit is thin, one over is thick, a non-integer is thin', () => {
    // Assert
    expect(THIN_LIMITS).toEqual({ runs: 5, days: 3 });
    expect(isThinCount(5, 'runs')).toBe(true);
    expect(isThinCount(6, 'runs')).toBe(false);
    expect(isThinCount(3, 'days')).toBe(true);
    expect(isThinCount(4, 'days')).toBe(false);
    expect(isThinCount(0, 'runs')).toBe(true);
    expect(isThinCount(5.5, 'runs')).toBe(true);
    expect(isThinCount(null, 'runs')).toBe(true);
    expect(isThinCount('12', 'runs')).toBe(true);
  });

  it('unit: a group at or under the limit is marked thin and the result carries the no-ranking note', () => {
    // Arrange: 5 is the limit, so it is thin (his ruling: 5 trips is thin); a NULL count is thin
    const rows: QueryRow[] = [
      { dropoff_zone: 'Brooklyn', n: 17 },
      { dropoff_zone: 'Astoria', n: 5 },
      { dropoff_zone: 'Harlem', n: 4 },
      { dropoff_zone: 'Midtown', n: 1 },
      { dropoff_zone: 'Queens', n: null },
    ];

    // Act
    const guarded = passed(guardSampleSize(sql, okResult(rows)));

    // Assert
    expect(guarded.countColumn).toBe('n');
    expect(guarded.thinRows).toStrictEqual([1, 2, 3, 4]);
    expect(guarded.rows).toStrictEqual(rows);
    expect(guarded.note).toMatch(/thin/i);
    expect(guarded.note).toContain('5 or fewer runs');
    expect(guarded.note).toMatch(/report/i);
    expect(guarded.note).toMatch(/rank/i);
  });

  it('unit: a count that is not a number is thin', () => {
    const guarded = passed(guardSampleSize(sql, okResult([{ dropoff_zone: 'Astoria', n: '12' }])));

    expect(guarded.thinRows).toStrictEqual([0]);
  });

  it('unit: when no group is thin there is no note', () => {
    const guarded = passed(
      guardSampleSize(
        sql,
        okResult([
          { dropoff_zone: 'Brooklyn', n: 17 },
          { dropoff_zone: 'Astoria', n: 6 },
        ]),
      ),
    );

    expect(guarded.countColumn).toBe('n');
    expect(guarded.thinRows).toStrictEqual([]);
    expect(guarded.note).toBeNull();
  });

  it('unit: n_days takes the day limit: 3 days is thin, 4 is thick', () => {
    // Arrange
    const daySql = 'SELECT day_of_week, COUNT(*) AS n_days FROM days GROUP BY day_of_week';
    const rows: QueryRow[] = [
      { day_of_week: 'Fri', n_days: 4 },
      { day_of_week: 'Tue', n_days: 3 },
      { day_of_week: 'Sat', n_days: 2 },
    ];

    // Act
    const guarded = passed(guardSampleSize(daySql, okResult(rows)));

    // Assert
    expect(guarded.countColumn).toBe('n_days');
    expect(guarded.thinRows).toStrictEqual([1, 2]);
    expect(guarded.note).toMatch(/thin/i);
    expect(guarded.note).toContain('3 or fewer days');
  });

  it('unit: when both n and n_days are present, n stays the count column and the row is thin when either is (rain on one day)', () => {
    const guarded = passed(
      guardSampleSize(
        'SELECT day_of_week, COUNT(*) AS n, COUNT(DISTINCT earnings_date) AS n_days FROM runs GROUP BY day_of_week',
        okResult([
          { day_of_week: 'Fri', n: 10, n_days: 1 },
          { day_of_week: 'Sat', n: 10, n_days: 4 },
        ]),
      ),
    );

    expect(guarded.countColumn).toBe('n');
    expect(guarded.thinRows).toStrictEqual([0]);
    expect(guarded.note).toContain('5 or fewer runs or 3 or fewer days');
  });

  it('unit: the truncation note survives beside the no-ranking note', () => {
    // Arrange
    const rows: QueryRow[] = [
      { dropoff_zone: 'Brooklyn', n: 17 },
      { dropoff_zone: 'Midtown', n: 1 },
    ];

    // Act
    const guarded = passed(guardSampleSize(sql, okResult(rows, true, QUERY_NOTE)));

    // Assert: the query's note first, then the thin row named by position
    expect(guarded.truncated).toBe(true);
    expect(guarded.thinRows).toStrictEqual([1]);
    expect(guarded.note).toContain(QUERY_NOTE);
    expect(guarded.note).toMatch(/thin/i);
    expect(guarded.note).toMatch(/rows 2 of 2/);
    expect(guarded.note).toMatch(/rank/i);
  });
});

describe('totals: the whole behind the groups, as cells (diagnosis step 4)', () => {
  const sql =
    'SELECT dropoff_zone, COUNT(*) AS n, AVG(total_cents) AS avg_cents FROM runs GROUP BY dropoff_zone';

  it('unit: an aggregate result carries the sum of its counts, its group count and its thin-group count', () => {
    // Arrange: 17 + 5 + 4 + 1 runs over four groups, three of them thin (5 is thin)
    const rows: QueryRow[] = [
      { dropoff_zone: 'Brooklyn', n: 17 },
      { dropoff_zone: 'Astoria', n: 5 },
      { dropoff_zone: 'Harlem', n: 4 },
      { dropoff_zone: 'Midtown', n: 1 },
    ];

    // Act
    const guarded = passed(guardSampleSize(sql, okResult(rows)));

    // Assert
    expect(guarded.totals).toStrictEqual({ n_total: 27, groups: 4, thin_groups: 3 });
  });

  it('unit: a count that is not a number adds nothing to n_total but is a group, and a thin one', () => {
    const guarded = passed(
      guardSampleSize(
        sql,
        okResult([
          { dropoff_zone: 'Brooklyn', n: 17 },
          { dropoff_zone: 'Queens', n: null },
        ]),
      ),
    );

    expect(guarded.totals).toStrictEqual({ n_total: 17, groups: 2, thin_groups: 1 });
  });

  it('unit: n_days totals the same way', () => {
    const guarded = passed(
      guardSampleSize(
        'SELECT day_of_week, COUNT(*) AS n_days FROM days GROUP BY day_of_week',
        okResult([
          { day_of_week: 'Mon', n_days: 3 },
          { day_of_week: 'Tue', n_days: 1 },
        ]),
      ),
    );

    expect(guarded.totals).toStrictEqual({ n_total: 4, groups: 2, thin_groups: 2 });
  });

  it('unit: an aggregate that matched no row totals to zero everywhere', () => {
    const guarded = passed(guardSampleSize(sql, okResult([], false, null, ['dropoff_zone', 'n'])));

    expect(guarded.totals).toStrictEqual({ n_total: 0, groups: 0, thin_groups: 0 });
  });

  it('unit: a truncated result carries no totals: its rows are not the whole', () => {
    const guarded = passed(
      guardSampleSize(sql, okResult([{ dropoff_zone: 'Brooklyn', n: 17 }], true, QUERY_NOTE)),
    );

    expect(guarded.totals).toBeNull();
    expect(guarded.note).toContain(QUERY_NOTE);
  });

  it('unit: a row-level listing counted by COUNT(*) OVER () carries no totals: the same n on every row', () => {
    const guarded = passed(
      guardSampleSize(
        'SELECT run_id, total_cents, COUNT(*) OVER () AS n FROM runs WHERE miles >= 15',
        okResult([
          { run_id: 1, total_cents: 2500, n: 3 },
          { run_id: 2, total_cents: 3100, n: 3 },
          { run_id: 3, total_cents: 2800, n: 3 },
        ]),
      ),
    );

    expect(guarded.countColumn).toBe('n');
    expect(guarded.totals).toBeNull();
  });

  it('unit: a non-aggregate result has no totals', () => {
    const guarded = passed(
      guardSampleSize('SELECT run_id FROM runs', okResult([{ run_id: 1 }, { run_id: 2 }])),
    );

    expect(guarded.totals).toBeNull();
  });

  it('unit: totalsOf is the one computation, exported for fixtures: null without a count column', () => {
    expect(totalsOf([{ run_id: 1 }], null, [])).toBeNull();
    expect(totalsOf([{ n: 2 }, { n: 3 }], 'n', [0, 1])).toStrictEqual({
      n_total: 5,
      groups: 2,
      thin_groups: 2,
    });
  });
});

describe('pass-through', () => {
  it('unit: a non-aggregate query passes through untouched', () => {
    // Arrange
    const rows: QueryRow[] = [
      { run_id: 1, total_cents: 1200 },
      { run_id: 2, total_cents: 0 },
      { run_id: 3, total_cents: 845 },
    ];

    // Act
    const guarded = passed(
      guardSampleSize('SELECT run_id, total_cents FROM runs WHERE run_id <= 3', okResult(rows)),
    );

    // Assert
    expect(guarded.countColumn).toBeNull();
    expect(guarded.thinRows).toStrictEqual([]);
    expect(guarded.totals).toBeNull();
    expect(guarded.rows).toStrictEqual(rows);
    expect(guarded.truncated).toBe(false);
    expect(guarded.note).toBeNull();
  });

  it.each([
    ['sql-error', 'near "SELEC": syntax error'],
    ['not-authorized', 'not authorized'],
    ['multiple-statements', 'one statement per query, got 2; nothing ran'],
  ] as const)('unit: a failed query (%s) passes through unchanged', (kind, message) => {
    const failed: QueryResult = { ok: false, kind, message };

    expect(guardSampleSize('SELEC 1', failed)).toStrictEqual({ ok: false, kind, message });
  });
});

describe('isAggregateQuery', () => {
  it.each([
    ['SELECT COUNT(*) AS n FROM runs', true],
    ['SELECT run_id FROM runs', false],
    ['select dropoff_zone, avg(total_cents) from runs group by dropoff_zone', true],
    ['SELECT dropoff_zone FROM runs GROUP BY dropoff_zone', true],
    ['SELECT median(total_cents) AS m FROM runs', true],
    ['SELECT merchant FROM runs WHERE merchant LIKE "%count%"', false],
    ['SELECT MAX(total_cents) AS top FROM runs', true],
  ])('unit: %s -> %s', (sql, expected) => {
    expect(isAggregateQuery(sql)).toBe(expected);
  });
});

describe('golden: the guard over real queries', () => {
  let golden: Dataset;
  let db: QueryDb;

  beforeAll(async () => {
    golden = buildDataset([await loadGoldenSource()]);
    db = openQueryDb(golden);
  });

  afterAll(() => {
    db.close();
  });

  it('integration: runs grouped by drop-off zone mark the 1-run zones thin, never Brooklyn or the unknown zone', () => {
    // Arrange
    const sql =
      'SELECT dropoff_zone, COUNT(*) AS n, AVG(total_cents) AS avg_cents FROM runs GROUP BY dropoff_zone ORDER BY n DESC';

    // Act
    const guarded = passed(guardSampleSize(sql, db.runQuery(sql)));

    // Assert
    const { rows, thinRows } = guarded;
    const brooklyn = rows.findIndex((row) => row.dropoff_zone === 'Brooklyn');
    const unknownZone = rows.findIndex((row) => row.dropoff_zone === null);
    expect(guarded.countColumn).toBe('n');
    expect(rows[brooklyn]?.n).toBe(17);
    expect(rows[unknownZone]?.n).toBe(10);
    expect(thinRows).not.toContain(brooklyn);
    expect(thinRows).not.toContain(unknownZone);
    expect(thinRows.length).toBeGreaterThan(0);
    expect(thinRows).toStrictEqual(thinIndicesOf(rows, 'n', THIN_LIMITS.runs));
    // Only Brooklyn (17) and the unknown zone (10) are over the limit; Astoria (5) is thin
    const notThin = rows
      .filter((_, index) => !thinRows.includes(index))
      .map((row) => row.dropoff_zone);
    expect(notThin).toStrictEqual(['Brooklyn', null]);
    expect(guarded.note).toMatch(/thin/i);
    expect(guarded.note).toMatch(/rank/i);
  });

  it('integration: a truncated aggregate keeps the truncation note beside the no-ranking note', () => {
    // Arrange: 61 one-run groups, cut to 50, every one thin
    const sql = 'SELECT run_id, COUNT(*) AS n FROM runs GROUP BY run_id ORDER BY run_id';

    // Act
    const guarded = passed(guardSampleSize(sql, db.runQuery(sql)));

    // Assert
    expect(guarded.truncated).toBe(true);
    expect(guarded.rows).toHaveLength(50);
    expect(guarded.thinRows).toStrictEqual(guarded.rows.map((_, index) => index));
    expect(guarded.note).toMatch(/first 50/);
    expect(guarded.note).toMatch(/thin/i);
    expect(guarded.note).toMatch(/rank/i);
  });

  it('integration: days grouped by day of week are all thin (one earnings day per date)', () => {
    // Arrange
    const sql = 'SELECT day_of_week, COUNT(*) AS n_days FROM days GROUP BY day_of_week';

    // Act
    const guarded = passed(guardSampleSize(sql, db.runQuery(sql)));

    // Assert
    expect(guarded.countColumn).toBe('n_days');
    expect(guarded.rows.length).toBeGreaterThan(0);
    expect(guarded.rows.every((row) => row.n_days === 1)).toBe(true);
    expect(guarded.thinRows).toStrictEqual(guarded.rows.map((_, index) => index));
    expect(guarded.note).toMatch(/thin/i);
    expect(guarded.note).toMatch(/3/);
  });
});
