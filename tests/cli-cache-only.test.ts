import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cli.js';
import { GOLDEN_CAPTURES_DIR, GOLDEN_DATA_DIR } from '../src/config.js';

// The cache-only CLI surface (CI's golden-eval mode) plus the committed
// golden-captures default. Lives apart from cli.test.ts: this file pins the
// keyless CI contract, which must stay readable on its own.

describe('parseArgs cache-only and golden-captures defaults', () => {
  it('eval-golden accepts --cache-only', () => {
    expect(parseArgs(['eval-golden', '--cache-only'])).toStrictEqual({
      command: 'eval-golden',
      capturesDir: GOLDEN_CAPTURES_DIR,
      dataDir: GOLDEN_DATA_DIR,
      cacheDir: path.resolve('.cache/extractions'),
      cacheOnly: true,
    });
  });

  it('eval-golden defaults to cacheOnly false and the committed captures', () => {
    expect(parseArgs(['eval-golden'])).toMatchObject({
      capturesDir: GOLDEN_CAPTURES_DIR,
      cacheOnly: false,
    });
  });

  it('show-cache defaults to the committed golden captures', () => {
    expect(parseArgs(['show-cache'])).toMatchObject({
      capturesDir: GOLDEN_CAPTURES_DIR,
    });
  });

  it('refuses --cache-only on every other command', () => {
    expect(() => parseArgs(['ingest', 'golden-week', '--cache-only'])).toThrow(/usage/);
    expect(() => parseArgs(['extract', './shot.png', '--cache-only'])).toThrow(/usage/);
    expect(() => parseArgs(['show-cache', '--cache-only'])).toThrow(/usage/);
  });
});
