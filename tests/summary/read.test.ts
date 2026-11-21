import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDataset } from '../../src/agent/dataset.js';
import { MAX_RESULT_ROWS, openQueryDb, type QueryDb } from '../../src/agent/queryDb.js';
import { allRowsOf, dateLiteral } from '../../src/summary/read.js';
import { loadGoldenSource } from '../agent/goldenSource.js';

describe('reading the read model for the summary', () => {
  let db: QueryDb;
  beforeAll(async () => {
    db = openQueryDb(buildDataset([await loadGoldenSource()]));
  });
  afterAll(() => {
    db.close();
  });

  it('reads every row of a result longer than the database row cap, in order, none twice', () => {
    const capped = db.runQuery('SELECT run_id FROM runs ORDER BY run_id');
    if (!capped.ok) throw new Error(capped.message);
    // The golden week holds more runs than one result may carry.
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(MAX_RESULT_ROWS);

    const ids = allRowsOf(db, 'SELECT run_id FROM runs ORDER BY run_id').map((row) => row.run_id);

    expect(ids).toHaveLength(61);
    expect(ids).toStrictEqual([...ids].sort((a, b) => Number(a) - Number(b)));
    expect(new Set(ids).size).toBe(61);
  });

  it('lets only a date into the SQL', () => {
    expect(dateLiteral('2026-06-01')).toBe("'2026-06-01'");
    expect(() => dateLiteral("2026-06-01' OR 1=1 --")).toThrow('not a date');
  });
});
