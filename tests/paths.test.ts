import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GOLDEN_DATA_DIR } from '../src/config.js';
import { assertOutsideGoldenDir, isSameOrInside } from '../src/paths.js';

// The predicate behind all three refusal guards (ingest data-in-golden,
// ingest cache-in-data/golden, eval cache-in-data). Its acceptance direction
// matters as much as its refusals: a regression to bare startsWith would
// wrongly refuse siblings like golden2/ and survive the cli tests, which all
// use tmpdir paths that never share the golden prefix.

const IS_CASE_FOLDING_PLATFORM = process.platform === 'darwin' || process.platform === 'win32';

describe('isSameOrInside', () => {
  it('accepts the same directory under any spelling', () => {
    expect(isSameOrInside('/a/b', '/a/b')).toBe(true);
    expect(isSameOrInside('/a/b/', '/a/b')).toBe(true);
    expect(isSameOrInside('./x/../golden', 'golden')).toBe(true);
  });

  it('accepts nested children at any depth', () => {
    expect(isSameOrInside('/a/b/c', '/a/b')).toBe(true);
    expect(isSameOrInside('/a/b/c/d/e', '/a/b')).toBe(true);
  });

  it('rejects a sibling whose name merely shares the prefix', () => {
    expect(isSameOrInside('/a/golden2', '/a/golden')).toBe(false);
    expect(isSameOrInside('/a/golden-backup', '/a/golden')).toBe(false);
  });

  it('rejects an unrelated dir and the parent of the fence itself', () => {
    expect(isSameOrInside('/a/other', '/a/golden')).toBe(false);
    expect(isSameOrInside('/a', '/a/golden')).toBe(false);
  });

  it.runIf(IS_CASE_FOLDING_PLATFORM)(
    'folds case on case-insensitive platforms - ./GOLDEN cannot slip past the guard',
    () => {
      expect(isSameOrInside('/a/GOLDEN', '/a/golden')).toBe(true);
      expect(isSameOrInside('/a/Golden/sub', '/a/golden')).toBe(true);
    },
  );
});

describe('assertOutsideGoldenDir', () => {
  it('refuses the golden dir and anything inside it, naming the action', () => {
    expect(() => assertOutsideGoldenDir(GOLDEN_DATA_DIR, 'type minutes')).toThrow(
      /golden.*type minutes into the live store/,
    );
    expect(() => assertOutsideGoldenDir(path.join(GOLDEN_DATA_DIR, 'sub'), 'ingest')).toThrow(
      /ingest into the live store/,
    );
  });

  it('lets golden-web through: a sibling fixture the web commands build themselves (M5 Task 10)', () => {
    expect(() => assertOutsideGoldenDir(path.resolve('golden-web'), 'type minutes')).not.toThrow();
    expect(() => assertOutsideGoldenDir(path.resolve('data'), 'ingest')).not.toThrow();
  });
});
