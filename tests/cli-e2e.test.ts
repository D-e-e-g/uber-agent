import { execFile } from 'node:child_process';
import { access, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';

// The one E2E that runs the shipped artifact exactly the way the driver does:
// `node dist/cli.js <command>` as a real subprocess - real argv, real exit
// codes, real stdio (I10). Everything else in tests/ imports src/ directly;
// only this file proves the built entry point wires together and that its
// observable contracts hold: the exit-code mapping, the keyless guarantee of
// show-cache, eval-golden --cache-only and fetch-weather, and the key-first
// refusal of every model command (chat, eval-capability) before any file is
// read or written - contracts that otherwise exist only as statement
// ordering inside main().

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve('.');
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');
const BUILD_TIMEOUT_MS = 120_000;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Spawn the built CLI and capture its exit code instead of throwing on it.
 * stdin receives stdinText and is then closed, so a command that reads it
 * (chat) sees EOF instead of waiting forever. */
async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdinText = '',
): Promise<CliResult> {
  try {
    const running = execFileAsync('node', [CLI_PATH, ...args], { cwd: REPO_ROOT, env });
    running.child.stdin?.end(stdinText);
    const { stdout, stderr } = await running;
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : -1,
      stdout: failure.stdout ?? '',
      // A genuine spawn failure (node ENOENT/EPERM) has no captured stderr;
      // surface its cause so an assertion failure names the real problem
      // instead of an opaque "expected -1 to be 1".
      stderr: failure.stderr ?? String(error),
    };
  }
}

/** process.env minus every LLM credential and model override - the keyless
 * terminal of a fresh machine. */
function keylessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.XAI_API_KEY;
  delete env.UBER_AGENT_LLM_MODEL;
  return env;
}

// Build the real artifact under test once for every describe below; dist/
// may be stale or absent.
beforeAll(async () => {
  await execFileAsync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: REPO_ROOT });
}, BUILD_TIMEOUT_MS);

describe('cli subprocess E2E', () => {
  it('exits 1 and prints usage on stderr for an unknown command', async () => {
    // Act
    const result = await runCli(['frobnicate'], keylessEnv());

    // Assert - a typo at the terminal must fail loudly, never exit 0.
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('usage: node dist/cli.js ingest');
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
      'Weather: 216 stored hours; runs joined 61/61 (19 spillover -> next calendar date); days fully covered 6/6',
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
    return { ...keylessEnv(), XAI_API_KEY: 'placeholder' };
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
    const reportPath = path.join(outDir, 'reports', 'm4-capability-run.md');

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
      'node dist/cli.js eval-capability [--data <data-dir>]... [--report <file>]',
    );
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
