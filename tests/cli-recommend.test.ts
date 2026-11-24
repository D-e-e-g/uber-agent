import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCli, keylessEnv, runCli } from './cliProcess.js';

// `recommend` as he runs it: the built CLI as a real subprocess, with no
// key in the environment (M7 PR 1: code prints every line, no model call).
// Kept apart from cli-e2e.test.ts, which is at its size limit.

const BUILD_TIMEOUT_MS = 120_000;
const SUBPROCESS_TEST_TIMEOUT_MS = 30_000;
vi.setConfig({ testTimeout: SUBPROCESS_TEST_TIMEOUT_MS });

beforeAll(async () => {
  await buildCli();
}, BUILD_TIMEOUT_MS);

describe('recommend, as a subprocess', () => {
  it('prints the recommendation for a day with no key, the same text each time', async () => {
    const args = ['recommend', '--for', '2026-06-20', '--data', 'golden-web'];

    const first = await runCli(args, keylessEnv());
    const again = await runCli(args, keylessEnv());

    expect(first.stderr).toBe('');
    expect(first.code).toBe(0);
    expect(first.stdout).toBe(again.stdout);
    // The whole page but its last line: a line the record does not carry
    // out would show here (code review of 2026-11-23).
    expect(first.stdout.trimEnd()).toBe(
      [
        'Going out Saturday 2026-06-20? Your record stops 2026-06-07, 13 days before.',
        '',
        'THE DAY',
        '  1 Saturday on your record. That is too few to rate (more than 3 are needed).',
        '  All days: $27.71 for each hour online, promotions left out.',
        '',
        'WHEN',
        '  The times of day you drive now, over every day (too few Saturdays to split):',
        '  1. dinner (17-20): $33.56 an hour on a trip, 15 trips. Of 14 waits after a trip, half were 1 minute or less.',
        '  2. late (21-3): $29.96 an hour on a trip, 25 trips. Of 19 waits after a trip, half were 1 minute or less.',
        '  Left out, 5 trips or fewer in your last week: morning (4-10), 2 trips, 2 in that week; lunch (11-13), 2 trips, 2 in that week; afternoon (14-16), 4 trips, 4 in that week.',
        '  No time is picked for you yet. Your record is too short to check a pick.',
        '',
        'WHERE ORDERS WENT',
        '  No zone ranking yet: it takes two zones with more than 5 trips.',
        '',
        'RAIN',
        '  4 trips on 1 day in rain and 37 trips on 5 days dry on your record. That is too few to compare.',
        '  No forecast here. Check yours.',
        '',
        'HOW SURE',
        '  Your record is 6 days and 48 trips, 2026-06-02 to 2026-06-07.',
        '  It stops 13 days before this day. Land the weeks since to keep this current.',
        '  Not on record: online time by hour, where you waited, offers you declined.',
      ].join('\n'),
    );
  });

  it('refuses a day that is not a date and a flag it does not take, exit code 1, nothing on stdout', async () => {
    const notADate = await runCli(
      ['recommend', '--for', '2026-02-30', '--data', 'golden-web'],
      keylessEnv(),
    );
    const notADay = await runCli(['recommend', '--for', 'saturday'], keylessEnv());
    const unknownFlag = await runCli(['recommend', '--week', '2026-06-01'], keylessEnv());

    expect(notADate.code).toBe(1);
    expect(notADate.stdout).toBe('');
    expect(notADate.stderr).toContain('not a date: "2026-02-30"');
    expect(notADay.code).toBe(1);
    expect(notADay.stderr).toContain('--for saturday: expected a date, YYYY-MM-DD');
    expect(unknownFlag.code).toBe(1);
    expect(unknownFlag.stderr).toContain('usage: node dist/cli.js capture-week');
  });
});
