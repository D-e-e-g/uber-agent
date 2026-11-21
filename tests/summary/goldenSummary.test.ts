import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GOLDEN_WEB_DATA_DIR } from '../../src/config.js';
import { weeklySummaryCommand } from '../../src/summary/summaryCommand.js';

// The golden week's summary, held as text (M6 task 4, proof: golden). The
// file was shown to the driver before it was committed (his order of
// 2026-11-19) and committed on his word of 2026-11-21 ("Commit it"); a
// change to any line of the summary shows here as a diff of that text. To
// accept a deliberate change, rewrite the file with
// `node dist/cli.js weekly-summary --data golden-web` and show him.

const GOLDEN_SUMMARY_FILE = path.join(GOLDEN_WEB_DATA_DIR, 'weekly-summary.txt');

describe('the golden week summary (golden)', () => {
  it('prints the committed text for the committed web golden week', async () => {
    const expected = await readFile(GOLDEN_SUMMARY_FILE, 'utf8');

    const { report } = await weeklySummaryCommand({
      dataDir: { label: 'golden-web', dir: GOLDEN_WEB_DATA_DIR },
      weekStart: null,
    });

    expect(`${report}\n`).toBe(expected);
  });
});
