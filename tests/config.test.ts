import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAPTURE_ROOT } from '../src/config.js';

describe('CAPTURE_ROOT', () => {
  it('is an absolute path ending at the iCloud UberCaptures folder', () => {
    expect(path.isAbsolute(CAPTURE_ROOT)).toBe(true);
    expect(CAPTURE_ROOT.endsWith('UberCaptures')).toBe(true);
  });
});
