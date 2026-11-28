import { access, mkdtemp, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCli, keylessEnv, REPO_ROOT, runCli } from './cliProcess.js';
import {
  SYNTHETIC_DAY,
  SYNTHETIC_QUEST_MARKER_UUID,
  writeSyntheticWeek,
} from './web/syntheticWeek.js';
import {
  CANCEL_UUID,
  EXPECTED_DAYS_CSV,
  EXPECTED_RUNS_CSV,
  EXPECTED_WEEKS_CSV,
} from './web/syntheticWeekStore.js';

// The one E2E that runs the shipped artifact exactly the way the driver does:
// `node dist/cli.js <command>` as a real subprocess - real argv, real exit
// codes, real stdio (I10). Everything else in tests/ imports src/ directly;
// only this file proves the built entry point wires together and that its
// observable contracts hold: the exit-code mapping, the keyless guarantee of
// show-cache, eval-golden --cache-only and fetch-weather, and the key-first
// refusal of every model command (chat, eval-capability) before any file is
// read or written - contracts that otherwise exist only as statement
// ordering inside main().

const BUILD_TIMEOUT_MS = 120_000;
/** A subprocess that loads a store and opens the read model takes seconds
 * when the whole suite runs beside it; the default 5 s flaked once
 * (2026-10-15) on `chat ... exit`. */
const SUBPROCESS_TEST_TIMEOUT_MS = 30_000;
vi.setConfig({ testTimeout: SUBPROCESS_TEST_TIMEOUT_MS });

// Build the real artifact under test once for every describe below; dist/
// may be stale or absent.
beforeAll(async () => {
  await buildCli();
}, BUILD_TIMEOUT_MS);

describe('cli subprocess E2E', () => {
  it('exits 1 and prints usage on stderr for an unknown command', async () => {
    // Act
    const result = await runCli(['frobnicate'], keylessEnv());

    // Assert - a typo at the terminal must fail loudly, never exit 0.
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('usage: node dist/cli.js capture-week');
    expect(result.stderr).toContain('fallback path (screenshots):');
  });

  it('eval-golden --cache-only refuses a miss keyless, never reaching for a key', async () => {
    // Arrange - one uncached fake screenshot; keyless env. cwd is the repo
    // root, so the default --data finds the committed golden CSVs.
    const capturesDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-captures-'));
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-cache-'));
    await writeFile(path.join(capturesDir, 'IMG_0001.png'), 'not-a-real-png');

    // Act
    const result = await runCli(
      ['eval-golden', capturesDir, '--cache', cacheDir, '--cache-only'],
      keylessEnv(),
    );

    // Assert - loud refusal naming the file and remedy; no key error means
    // no adapter was ever constructed, so no LLM call was even possible.
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/cache miss for .*IMG_0001\.png/);
    expect(result.stderr).toContain('regenerate the golden cache locally');
    expect(result.stderr).not.toMatch(/XAI_API_KEY|ANTHROPIC_API_KEY/);
  });

  it('eval-golden --cache-only passes on the committed golden set keyless, weather included', async () => {
    // Act - CI's exact command: the committed captures, cache, CSVs, and
    // golden/weather.csv, with no key in the environment.
    const result = await runCli(['eval-golden', '--cache-only'], keylessEnv());

    // Assert - the M2 gate and the M3 exit test in one verdict.
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('cache hits 64, misses 0');
    expect(result.stdout).toContain('LLM calls 0');
    expect(result.stdout).toContain(
      'Weather: 216 stored hours; runs joined 61/61 (15 spillover -> next calendar date); days fully covered 6/6',
    );
    expect(result.stdout).toMatch(/VERDICT: PASS/);
  });

  it('eval-golden WITHOUT --cache-only still demands a real adapter keyless', async () => {
    // Arrange - the inverse pin of the cache-only e2e: plain eval-golden must
    // construct a real adapter (so a warm-cache regeneration run can fill
    // misses), which keyless fails as a key error before any pipeline work.
    const capturesDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-captures-'));
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-cache-'));
    await writeFile(path.join(capturesDir, 'IMG_0001.png'), 'not-a-real-png');

    // Act
    const result = await runCli(['eval-golden', capturesDir, '--cache', cacheDir], keylessEnv());

    // Assert - a mutant that hardcodes the cache-only stub would exit with
    // the stub's message instead of the key error; this pin kills it.
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/XAI_API_KEY/);
    expect(result.stderr).not.toContain('cache-only mode never calls the LLM');
  });

  it('fetch-weather refuses an empty store without a range, before any network call', async () => {
    // Arrange - a fresh, empty data dir: there are no days to default from.
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-data-'));

    // Act
    const result = await runCli(['fetch-weather', '--data', dataDir], keylessEnv());

    // Assert - the refusal fires ahead of the archive request, so this e2e
    // never touches the network; nothing is written.
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`no days in ${dataDir}`);
    expect(result.stderr).toContain('--from');
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('fetch-weather refuses an impossible date before any network call, writing nothing', async () => {
    // Arrange
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-data-'));

    // Act - date validity is the archive client's check; this pins that it
    // still runs ahead of the request and the store write.
    const result = await runCli(
      ['fetch-weather', '--from', '2026-13-45', '--to', '2026-06-02', '--data', dataDir],
      keylessEnv(),
    );

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('weather range rejected: from: not a real calendar date');
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('fetch-weather with half a range exits 1 with usage naming the command', async () => {
    // Act
    const result = await runCli(['fetch-weather', '--from', '2026-06-01'], keylessEnv());

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('node dist/cli.js fetch-weather [--from <YYYY-MM-DD> --to');
  });

  it('show-cache exits 0 with no API key in the environment', async () => {
    // Arrange - one fake screenshot (show-cache only hashes bytes, never
    // decodes pixels) and an empty cache dir, both in temp space.
    const capturesDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-captures-'));
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-cache-'));
    await writeFile(path.join(capturesDir, 'IMG_0001.png'), 'not-a-real-png');

    // Act
    const result = await runCli(['show-cache', capturesDir, '--cache', cacheDir], keylessEnv());

    // Assert - keyless success plus the honest empty-cache report line.
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('0/1 files have cache entries.');
  });
});

describe('chat command', () => {
  /** A key that is present but never used: stdin closes before any turn, so
   * no request is ever sent. */
  function placeholderKeyEnv(): NodeJS.ProcessEnv {
    const keyVariable = 'XAI_API_KEY';
    return { ...keylessEnv(), [keyVariable]: 'placeholder' };
  }

  it('a missing API key refuses with the env var named', async () => {
    // Act - the default model is grok-4.6, so the key is XAI_API_KEY
    const result = await runCli(['chat', '--data', 'golden'], keylessEnv());

    // Assert - refused before any store is loaded
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('XAI_API_KEY');
    expect(result.stdout).not.toContain('Loaded:');
  });

  it('chat over golden prints the startup banner and ends cleanly at EOF', async () => {
    // Act
    const result = await runCli(['chat', '--data', 'golden'], placeholderKeyEnv());

    // Assert
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^Loaded: .*golden/m);
    expect(result.stdout).toContain('Runs: 61 (48 completed, 13 cancels)');
    expect(result.stdout).toContain('Worked days: 6, 2026-06-02 to 2026-06-07');
    expect(result.stdout).toContain('> ');
    expect(result.stdout.indexOf('Loaded:')).toBeLessThan(result.stdout.indexOf('> '));
  });

  it('chat exits on the exit line', async () => {
    // Act
    const result = await runCli(['chat', '--data', 'golden'], placeholderKeyEnv(), 'exit\n');

    // Assert
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Type why after an answer');
    expect(result.stdout).not.toContain('error:');
    expect(result.stderr).not.toContain('error:');
  });

  it('chat reads every --data dir, in the order given', async () => {
    // Arrange - an empty dir holds no store files: an empty source
    const emptyDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-chat-empty-'));

    // Act
    const result = await runCli(
      ['chat', '--data', 'golden', '--data', emptyDir],
      placeholderKeyEnv(),
    );

    // Assert
    expect(result.code).toBe(0);
    const loaded = result.stdout.split('\n').find((line) => line.startsWith('Loaded:')) ?? '';
    expect(loaded).toMatch(/golden, .*uber-agent-e2e-chat-empty-/);
    expect(result.stdout).toContain('Runs: 61 (48 completed, 13 cancels)');
  });

  it('chat refuses a --data dir given twice, before any turn', async () => {
    // Act
    const result = await runCli(
      ['chat', '--data', 'golden', '--data', 'golden'],
      placeholderKeyEnv(),
    );

    // Assert - buildDataset refuses an earnings day held by two sources
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('is in both');
    expect(result.stdout).not.toContain('Loaded:');
  });

  it('chat with an unknown flag exits 1 with usage, and usage names the chat command', async () => {
    // Act
    const bogus = await runCli(['chat', '--bogus'], keylessEnv());
    const unknown = await runCli(['frobnicate'], keylessEnv());

    // Assert
    expect(bogus.code).toBe(1);
    expect(bogus.stderr).toContain('usage');
    expect(unknown.stderr).toContain('node dist/cli.js chat [--data <data-dir>]');
  });
});

describe('eval-capability command', () => {
  it('a --report path inside the repo is refused, before the key is checked', async () => {
    const result = await runCli(['eval-capability', '--report', 'notes/run.md'], keylessEnv());

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('inside the repo');
    expect(result.stderr).not.toContain('XAI_API_KEY');
  });

  it('a missing API key refuses with the env var named, before any file is read or written', async () => {
    // Arrange - the report would land in a directory that does not exist yet
    const outDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-capability-'));
    const reportPath = path.join(outDir, 'reports', 'capability-run.md');

    // Act - the default model is grok-4.6, so the key is XAI_API_KEY
    const result = await runCli(
      ['eval-capability', '--data', 'golden', '--report', reportPath],
      keylessEnv(),
    );

    // Assert - refused before any question ran and before the report (or
    // its directory) was written
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('XAI_API_KEY');
    expect(result.stdout).not.toContain('Q1');
    expect(await readdir(outDir)).toEqual([]);
  });

  it('eval-capability with an unknown flag or a valueless --report exits 1 with usage', async () => {
    // Act
    const bogus = await runCli(['eval-capability', '--bogus'], keylessEnv());
    const valueless = await runCli(['eval-capability', '--report'], keylessEnv());

    // Assert
    expect(bogus.code).toBe(1);
    expect(bogus.stderr).toContain('usage');
    expect(valueless.code).toBe(1);
    expect(valueless.stderr).toContain('usage');
  });

  it('usage names the eval-capability command', async () => {
    // Act
    const unknown = await runCli(['frobnicate'], keylessEnv());

    // Assert
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain(
      'node dist/cli.js eval-capability [--data <data-dir>]... [--report <file>] [--set capability|meaning] [--question <n>]...',
    );
  });

  it('--question names a fixed question by number; an unknown number is refused before the key is checked', async () => {
    // Act
    const unknown = await runCli(['eval-capability', '--question', '99'], keylessEnv());
    const known = await runCli(['eval-capability', '--question', '3'], keylessEnv());

    // Assert: 99 fails on the flag; 3 gets as far as the key
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain(
      '--question 99: no such question in the capability set (1-11)',
    );
    expect(unknown.stderr).not.toContain('XAI_API_KEY');
    expect(known.code).toBe(1);
    expect(known.stderr).toContain('XAI_API_KEY');
  });
});

describe('set-day-minutes command', () => {
  async function minutesDataDir(): Promise<string> {
    return mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-minutes-'));
  }

  it('stores, replaces by date, and adds a sorted row, keyless', async () => {
    // Arrange - a fresh store and no key in the environment: the command
    // never touches a model.
    const dataDir = await minutesDataDir();
    const minutesCsv = path.join(dataDir, 'minutes.csv');

    // Act + Assert - the first entry
    const first = await runCli(
      ['set-day-minutes', '2026-06-02', '190', '165', '--data', dataDir],
      keylessEnv(),
    );
    expect(first.stderr).toBe('');
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('Stored 2026-06-02: 190 online min, 165 active min');
    expect(await readFile(minutesCsv, 'utf8')).toBe(
      'date,online_min,active_min\n2026-06-02,190,165\n',
    );

    // Act + Assert - the same date again replaces its row
    const corrected = await runCli(
      ['set-day-minutes', '2026-06-02', '200', '170', '--data', dataDir],
      keylessEnv(),
    );
    expect(corrected.code).toBe(0);
    expect(await readFile(minutesCsv, 'utf8')).toBe(
      'date,online_min,active_min\n2026-06-02,200,170\n',
    );

    // Act + Assert - a new date lands as a second row, sorted after it
    const next = await runCli(
      ['set-day-minutes', '2026-06-03', '240', '201', '--data', dataDir],
      keylessEnv(),
    );
    expect(next.code).toBe(0);
    expect(await readFile(minutesCsv, 'utf8')).toBe(
      'date,online_min,active_min\n2026-06-02,200,170\n2026-06-03,240,201\n',
    );
    expect(await readdir(dataDir)).toEqual(['minutes.csv']);
  });

  it('refuses active minutes above online minutes, naming both, writing nothing', async () => {
    // Arrange
    const dataDir = await minutesDataDir();

    // Act
    const result = await runCli(
      ['set-day-minutes', '2026-06-02', '165', '190', '--data', dataDir],
      keylessEnv(),
    );

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('165');
    expect(result.stderr).toContain('190');
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('refuses a date that is not on the calendar, naming it, writing nothing', async () => {
    // Arrange
    const dataDir = await minutesDataDir();

    // Act
    const result = await runCli(
      ['set-day-minutes', '2026-02-31', '10', '5', '--data', dataDir],
      keylessEnv(),
    );

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('2026-02-31');
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('refuses the committed golden dir, never creating golden/minutes.csv', async () => {
    // Act
    const result = await runCli(
      ['set-day-minutes', '2026-06-02', '190', '165', '--data', 'golden'],
      keylessEnv(),
    );

    // Assert - a real refusal naming the golden dir (usage text also says
    // "golden", so it must not be the usage fallback); the fixture dir gains
    // no file.
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('usage');
    expect(result.stderr).toContain(path.join(REPO_ROOT, 'golden'));
    await expect(access(path.join(REPO_ROOT, 'golden', 'minutes.csv'))).rejects.toThrow(/ENOENT/);
  });

  it('usage names the set-day-minutes command', async () => {
    // Act
    const unknown = await runCli(['frobnicate'], keylessEnv());

    // Assert
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain(
      'node dist/cli.js set-day-minutes <YYYY-MM-DD> <online-min> <active-min> [--data <data-dir>]',
    );
  });
});

describe('capture-week command', () => {
  it('refuses without CHROME_DEVTOOLS_AXI_AUTO_CONNECT=1, naming the variable, before touching the bridge', async () => {
    // Arrange - the command only attaches to the driver's running Chrome; it
    // never launches one.
    const root = await mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-capture-'));
    const outDir = path.join(root, 'captures-web');
    const env = keylessEnv();
    delete env.CHROME_DEVTOOLS_AXI_AUTO_CONNECT;

    // Act
    const result = await runCli(['capture-week', '--week', '2026-06-01', '--out', outDir], env);

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('usage');
    expect(result.stderr).toContain('CHROME_DEVTOOLS_AXI_AUTO_CONNECT');
    // One `Error: ...` line, never Node's source excerpt and stack (the
    // command's promise is awaited inside main's try)
    expect(result.stderr.trim()).toMatch(/^Error: /);
    expect(result.stderr).not.toMatch(/^ {4}at /m);
    await expect(access(outDir)).rejects.toThrow(/ENOENT/);
  });

  it('refuses an --out at or inside a committed fixture dir before anything else, writing nothing', async () => {
    // Act - raw captures (ids, addresses, the statement PDF) never land in golden/ or golden-web/
    const golden = await runCli(
      ['capture-week', '--week', '2026-06-01', '--out', 'golden'],
      keylessEnv(),
    );
    const web = await runCli(
      ['capture-week', '--week', '2026-06-01', '--out', 'golden-web/raw'],
      keylessEnv(),
    );

    // Assert
    expect(golden.code).toBe(1);
    expect(golden.stderr).toContain('golden');
    expect(golden.stderr).not.toContain('CHROME_DEVTOOLS_AXI_AUTO_CONNECT');
    expect(web.code).toBe(1);
    expect(web.stderr).toContain('golden-web');
    await expect(access(path.join(REPO_ROOT, 'golden', '2026-06-01'))).rejects.toThrow();
    await expect(access(path.join(REPO_ROOT, 'golden-web', 'raw'))).rejects.toThrow();
  });
});

describe('ingest-web command', () => {
  const STORE_FILES = ['days.csv', 'runs.csv', 'weeks.csv'] as const;
  const PAID_QUEST = { cents: 1500, hasPayoutRow: true } as const;
  /** The first words of the numbers report. */
  const SUMMARY_HEADING = 'Weekly summary: ';
  /** His K1: with no key the numbers report prints under one line saying
   * why (the keyless terminal has no model override, so the default model). */
  const NO_KEY_LINE =
    'No plain summary this time: model "grok-4.6" requires XAI_API_KEY to be set. The numbers report is below.';

  async function webDataDir(): Promise<string> {
    return mkdtemp(path.join(tmpdir(), 'uber-agent-e2e-web-data-'));
  }

  async function typeMinutes(dataDir: string): Promise<void> {
    const typed = await runCli(
      ['set-day-minutes', SYNTHETIC_DAY, '190', '165', '--data', dataDir],
      keylessEnv(),
    );
    expect(typed.code).toBe(0);
  }

  async function storeFiles(dataDir: string): Promise<Record<string, string>> {
    const entries = await Promise.all(
      STORE_FILES.map(async (file) => [file, await readFile(path.join(dataDir, file), 'utf8')]),
    );
    return Object.fromEntries(entries) as Record<string, string>;
  }

  it('replays a captured week into a new store: the gate passes and the three CSVs hold the derived rows', async () => {
    // Arrange
    const { capturesDir } = await writeSyntheticWeek();
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const [report, summary] = result.stdout.trimEnd().split(`\n\n${NO_KEY_LINE}\n\n`);
    expect(report).toBe(
      [
        `Replayed ${capturesDir}: 4 activities, 3 trip cards, statement Jun 1, 4:00 AM - Jun 8, 4:00 AM.`,
        'Days landed:',
        '  2026-06-02 (Tue) - 3 run(s), day total $42.22',
        'Week 2026-06-01 to 2026-06-08: $42.22.',
        'Notes:',
        `  ${CANCEL_UUID}: the trip card has no breakdown card, the feed row's total and tip were used`,
        `Data dir: ${dataDir} - initializing NEW store.`,
        'All reconciliation checksums passed. CSVs updated.',
      ].join('\n'),
    );
    expect(await storeFiles(dataDir)).toStrictEqual({
      'runs.csv': EXPECTED_RUNS_CSV,
      'days.csv': EXPECTED_DAYS_CSV,
      'weeks.csv': EXPECTED_WEEKS_CSV,
    });
    // Under the report, with no key: the line saying why, then the text
    // weekly-summary prints for that week of that store.
    const reprinted = await runCli(
      ['weekly-summary', '--week', '2026-06-01', '--data', dataDir],
      keylessEnv(),
    );
    expect(reprinted.stderr).toBe('');
    expect(reprinted.code).toBe(0);
    expect(summary).toBe(reprinted.stdout.trimEnd());
    expect(reprinted.stdout).toContain(
      [
        'Weekly summary: week 2026-06-01 to 2026-06-08, 1 day worked',
        '',
        '1. The week',
        '   $42.22: fare $30.72, promotions $5.00, tips $6.50.',
        '   3 h 10 m online, $13.33 for each hour online ($11.75 without promotions).',
        '   25 minutes online with no trip.',
        '   2 trips, too few to rate for each hour on a trip.',
      ].join('\n'),
    );
  });

  it('weekly-summary without --week prints the latest stored week, keyless; a week the store does not hold is refused by name', async () => {
    // Act
    const latest = await runCli(['weekly-summary', '--data', 'golden-web'], keylessEnv());
    const unknown = await runCli(
      ['weekly-summary', '--week', '2026-01-05', '--data', 'golden-web'],
      keylessEnv(),
    );
    const notMonday = await runCli(
      ['weekly-summary', '--week', '2026-06-02', '--data', 'golden-web'],
      keylessEnv(),
    );

    // Assert
    expect(latest.code).toBe(0);
    expect(latest.stdout).toContain('Weekly summary: week 2026-06-01 to 2026-06-08, 6 days worked');
    expect(unknown.code).toBe(1);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toContain(
      'no week starting 2026-01-05 in the store; its weeks start 2026-06-01',
    );
    expect(notMonday.code).toBe(1);
    expect(notMonday.stdout).toBe('');
    expect(notMonday.stderr).toContain('2026-06-02 is not a Monday');
  });

  it('weekly-brief with no key prints the numbers report under one line saying why, exit code 0; a week the store does not hold is still refused', async () => {
    // Act
    const brief = await runCli(['weekly-brief', '--data', 'golden-web'], keylessEnv());
    const numbers = await runCli(['weekly-summary', '--data', 'golden-web'], keylessEnv());
    const unknown = await runCli(
      ['weekly-brief', '--week', '2026-01-05', '--data', 'golden-web'],
      keylessEnv(),
    );

    // Assert
    expect(brief.stderr).toBe('');
    expect(brief.code).toBe(0);
    expect(brief.stdout).toBe(`${NO_KEY_LINE}\n\n${numbers.stdout}`);
    expect(unknown.code).toBe(1);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toContain('no week starting 2026-01-05 in the store');
  });

  it('replays the same week again as a merge that leaves the store byte-identical', async () => {
    // Arrange
    const { capturesDir } = await writeSyntheticWeek();
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);
    const first = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());
    expect(first.code).toBe(0);
    const before = await storeFiles(dataDir);

    // Act
    const again = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(again.stderr).toBe('');
    expect(again.code).toBe(0);
    expect(again.stdout).toContain(`Data dir: ${dataDir} - merging into existing store (3 runs).`);
    expect(await storeFiles(dataDir)).toStrictEqual(before);
  });

  it('refuses a week whose statement tips disagree with the rows, writing nothing to a new store', async () => {
    // Arrange - the PDF prints Tip and Your earnings $1.50 higher than the rows sum to.
    const { capturesDir } = await writeSyntheticWeek({ statementTipBumpCents: 150 });
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Days derived (not written):');
    expect(result.stdout).toContain('RECONCILE GATE FAILED - nothing was written:');
    expect(result.stdout).toContain('vs week tips');
    expect(result.stdout).toContain(
      "  The statement has a tip the trips do not have - pull the week again after the tips settle. A trip card already saved is not pulled again: remove it from the week's trips folder first.",
    );
    expect(result.stdout).not.toContain('CSVs updated');
    expect(result.stdout).not.toContain(SUMMARY_HEADING);
    expect(result.stdout).not.toContain('No plain summary');
    expect(await readdir(dataDir)).toStrictEqual(['minutes.csv']);
  });

  it('lands a paid Quest once: the statement prints it as a Promotion, the feed as a marker and a payout, and the gate passes', async () => {
    // Arrange - a $15.00 Quest on top of the $5.00 earnings guarantee.
    const { capturesDir } = await writeSyntheticWeek({ quest: PAID_QUEST });
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert - other earnings 5.00 + 15.00, counted once; total 42.22 + 15.00.
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Week 2026-06-01 to 2026-06-08: $57.22.');
    expect(result.stdout).toContain(
      `  ${SYNTHETIC_QUEST_MARKER_UUID}: a QUEST row carrying $15.00 is not counted, a Quest's pay is its own MISC row`,
    );
    expect(result.stdout).toContain('All reconciliation checksums passed. CSVs updated.');
    const stored = await storeFiles(dataDir);
    expect(stored['runs.csv']).toBe(EXPECTED_RUNS_CSV);
    expect(stored['days.csv']).toContain('2026-06-02,Tue,190,165,3,2,30.72,20.0,6.5,57.22');
    expect(stored['weeks.csv']).toContain(
      '2026-06-01,2026-06-08,190,165,3,30.72,20.0,6.5,57.22,10',
    );
  });

  it('refuses a week whose Quest has no payout row: other earnings short by its cents, the hint not blaming tips, nothing written', async () => {
    // Arrange - the statement holds the $15.00; the feed served the marker alone.
    const { capturesDir } = await writeSyntheticWeek({
      quest: { ...PAID_QUEST, hasPayoutRow: false },
    });
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('RECONCILE GATE FAILED - nothing was written:');
    expect(result.stdout).toContain('vs week other earnings');
    expect(result.stdout).toContain(`${SYNTHETIC_QUEST_MARKER_UUID}: a QUEST row carrying $15.00`);
    expect(result.stdout).toContain('money that is not a tip');
    expect(result.stdout).not.toContain('after the tips settle');
    expect(result.stdout).not.toContain('CSVs updated');
    expect(await readdir(dataDir)).toStrictEqual(['minutes.csv']);
  });

  it('refuses a disagreeing statement against an existing store, leaving its files byte-identical', async () => {
    // Arrange
    const good = await writeSyntheticWeek();
    const bad = await writeSyntheticWeek({ statementTipBumpCents: 150 });
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);
    expect(
      (await runCli(['ingest-web', good.capturesDir, '--data', dataDir], keylessEnv())).code,
    ).toBe(0);
    const before = await storeFiles(dataDir);

    // Act
    const result = await runCli(['ingest-web', bad.capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('RECONCILE GATE FAILED');
    expect(result.stdout).toContain('pull the week again after the tips settle');
    expect(await storeFiles(dataDir)).toStrictEqual(before);
  });

  it('lands a worked day with no typed minutes: its minutes empty, never 0, the hourly rate said to be unknown, and filled in by a later replay', async () => {
    // Arrange
    const { capturesDir } = await writeSyntheticWeek();
    const dataDir = await webDataDir();

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      `  No Online / Active minutes typed for ${SYNTHETIC_DAY}: that day lands with its pay and any trips, and pay for each hour online is unknown for it and for the week. To fill them in, run set-day-minutes for each day, then ingest-web again.`,
    );
    expect(result.stdout).toContain(
      "Hours online and pay for each hour online: unknown, 1 of this week's days has no online minutes.",
    );
    const untyped = await storeFiles(dataDir);
    expect(untyped['days.csv']).toBe(EXPECTED_DAYS_CSV.replace(',190,165,', ',,,'));
    expect(untyped['weeks.csv']).toBe(EXPECTED_WEEKS_CSV.replace(',190,165,', ',,,'));
    // The minutes typed later, the same capture replayed: the week is whole.
    await typeMinutes(dataDir);
    expect((await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv())).code).toBe(
      0,
    );
    expect((await storeFiles(dataDir))['days.csv']).toBe(EXPECTED_DAYS_CSV);
  });

  it('refuses the committed golden dir by name, leaving golden/ untouched', async () => {
    // Arrange
    const { capturesDir } = await writeSyntheticWeek();
    const goldenDir = path.join(REPO_ROOT, 'golden');
    const goldenBefore = await readdir(goldenDir);

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', 'golden'], keylessEnv());

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('usage');
    expect(result.stderr).toContain(goldenDir);
    expect(await readdir(goldenDir)).toStrictEqual(goldenBefore);
  });

  it('refuses a captures dir missing statement.json, naming the file, writing nothing', async () => {
    // Arrange
    const { capturesDir } = await writeSyntheticWeek();
    await unlink(path.join(capturesDir, 'statement.json'));
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('statement.json');
    expect(await readdir(dataDir)).toStrictEqual(['minutes.csv']);
  });

  it('refuses a feed.json of the wrong shape, naming the file, writing nothing', async () => {
    // Arrange
    const { capturesDir } = await writeSyntheticWeek();
    await writeFile(
      path.join(capturesDir, 'feed.json'),
      JSON.stringify({ weekStart: '2026-06-01', weekEnd: '2026-06-08', activities: 'nope' }),
    );
    const dataDir = await webDataDir();
    await typeMinutes(dataDir);

    // Act
    const result = await runCli(['ingest-web', capturesDir, '--data', dataDir], keylessEnv());

    // Assert
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('feed.json');
    expect(await readdir(dataDir)).toStrictEqual(['minutes.csv']);
  });

  it('usage names the web commands and the two weekly commands', async () => {
    // Act
    const unknown = await runCli(['frobnicate'], keylessEnv());

    // Assert
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain(
      'node dist/cli.js capture-week --week <YYYY-MM-DD, a Monday> [--out <dir>]   (attaches to your signed-in Chrome)',
    );
    expect(unknown.stderr).toContain(
      'node dist/cli.js ingest-web <captures-web/week-dir> [--data <data-dir>]',
    );
    expect(unknown.stderr).toContain(
      'node dist/cli.js weekly-summary [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]',
    );
    expect(unknown.stderr).toContain(
      'node dist/cli.js weekly-brief [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]',
    );
  });
});
