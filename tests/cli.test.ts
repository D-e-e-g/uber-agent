import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAPTURE_ROOT, GOLDEN_CACHE_DIR, LIVE_CACHE_DIR } from '../src/config.js';
import { resolveCaptureTarget } from '../src/captures.js';
import { parseArgs } from '../src/cli.js';
import { extractAndShow, showCache } from '../src/viewer.js';
import { extractImagesWithCache } from '../src/extract/extractionCache.js';
import { cannedAdapter, dailyReply, makeCapturesDir, WEEKLY_REPLY } from './cli-fixtures.js';

describe('resolveCaptureTarget', () => {
  it('keeps absolute paths as-is', () => {
    expect(resolveCaptureTarget('/somewhere/shots')).toBe('/somewhere/shots');
  });

  it('resolves dot-relative paths against the working directory', () => {
    expect(resolveCaptureTarget('./shots')).toBe(path.resolve('./shots'));
  });

  it('resolves bare names under CAPTURE_ROOT', () => {
    expect(resolveCaptureTarget('golden-week')).toBe(path.join(CAPTURE_ROOT, 'golden-week'));
  });
});

describe('parseArgs', () => {
  it('parses the captures dir and defaults the data dir to ./data and the cache to the live cache', () => {
    expect(parseArgs(['ingest', 'week-2026-08-24'])).toStrictEqual({
      command: 'ingest',
      capturesDir: path.join(CAPTURE_ROOT, 'week-2026-08-24'),
      dataDir: path.resolve('data'),
      cacheDir: LIVE_CACHE_DIR,
    });
  });

  it('defaults to the committed golden cache when ingesting the committed golden captures', () => {
    // D3: the cache follows the captures, so re-ingesting the golden week
    // into a live store is served free from the committed fixture.
    expect(parseArgs(['ingest', './golden/captures'])).toMatchObject({
      capturesDir: path.resolve('golden/captures'),
      cacheDir: GOLDEN_CACHE_DIR,
    });
  });

  it('honors --data with an explicit directory', () => {
    expect(parseArgs(['ingest', 'golden-week', '--data', '/tmp/copy'])).toStrictEqual({
      command: 'ingest',
      capturesDir: path.join(CAPTURE_ROOT, 'golden-week'),
      dataDir: path.resolve('/tmp/copy'),
      cacheDir: LIVE_CACHE_DIR,
    });
  });

  it('honors --cache for ingest so ingest shares the extraction cache surface', () => {
    expect(parseArgs(['ingest', 'golden-week', '--cache', '/tmp/cache'])).toStrictEqual({
      command: 'ingest',
      capturesDir: path.join(CAPTURE_ROOT, 'golden-week'),
      dataDir: path.resolve('data'),
      cacheDir: path.resolve('/tmp/cache'),
    });
  });

  it('defaults eval-golden --data to ./golden - the live store is not ground truth', () => {
    expect(parseArgs(['eval-golden'])).toStrictEqual({
      command: 'eval-golden',
      capturesDir: path.resolve('golden/captures'),
      dataDir: path.resolve('golden'),
      cacheDir: GOLDEN_CACHE_DIR,
      cacheOnly: false,
    });
  });

  it('honors explicit eval-golden captures, --data, and --cache directories', () => {
    expect(
      parseArgs(['eval-golden', './shots', '--data', '/tmp/golden', '--cache', '/tmp/cache']),
    ).toStrictEqual({
      command: 'eval-golden',
      capturesDir: path.resolve('./shots'),
      dataDir: path.resolve('/tmp/golden'),
      cacheDir: path.resolve('/tmp/cache'),
      cacheOnly: false,
    });
  });

  it('rejects unknown commands, missing dirs, and dangling flags with usage', () => {
    expect(() => parseArgs(['harvest', 'x'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest', 'a', 'b'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest', 'golden-week', '--data'])).toThrow(/usage/);
    expect(() => parseArgs(['eval-golden', 'a', 'b'])).toThrow(/usage/);
    expect(() => parseArgs(['eval-golden', '--data'])).toThrow(/usage/);
    expect(() => parseArgs(['eval-golden', '--cache'])).toThrow(/usage/);
  });

  it('rejects unknown flags instead of swallowing them', () => {
    expect(() => parseArgs(['eval-golden', '--foo'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest', 'golden-week', '--verbose'])).toThrow(/usage/);
  });
});

describe('parseArgs - show-cache', () => {
  it('parses show-cache with committed-golden-captures and golden-cache defaults', () => {
    const args = parseArgs(['show-cache']);

    expect(args).toStrictEqual({
      command: 'show-cache',
      capturesDir: path.resolve('golden/captures'),
      cacheDir: GOLDEN_CACHE_DIR,
    });
  });

  it('follows a live week to the live cache, so show-cache <week> sees what ingest <week> wrote', () => {
    expect(parseArgs(['show-cache', 'week-2026-08-24'])).toStrictEqual({
      command: 'show-cache',
      capturesDir: path.join(CAPTURE_ROOT, 'week-2026-08-24'),
      cacheDir: LIVE_CACHE_DIR,
    });
  });

  it('honors an explicit captures dir and --cache for show-cache', () => {
    const args = parseArgs(['show-cache', 'week2', '--cache', '/tmp/c']);

    expect(args).toStrictEqual({
      command: 'show-cache',
      capturesDir: path.join(CAPTURE_ROOT, 'week2'),
      cacheDir: path.resolve('/tmp/c'),
    });
  });

  it('rejects --data for show-cache with usage', () => {
    expect(() => parseArgs(['show-cache', '--data', 'somewhere'])).toThrow(/usage/);
  });

  it('rejects a second positional for show-cache with usage', () => {
    // Guards show-cache's own copy of the extra-positional check: the I12
    // parseArgs split duplicated the once-shared check into each command arm,
    // and eval-golden's test no longer reaches this one.
    expect(() => parseArgs(['show-cache', 'a', 'b'])).toThrow(/usage/);
  });
});

describe('showCache', () => {
  // Extraction is the least deterministic stage, so its output must be
  // inspectable first-hand: list every capture's cached, validated
  // extraction - zero LLM calls, cache absence stated.
  const TRIP_LIST_REPLY = JSON.stringify({
    screenType: 'trip_list',
    rangeLabel: '6/1 - 6/8',
    rows: [
      {
        rowKind: 'run',
        dayLabel: 'Wed, Jun 3',
        timeLabel: '4:56 PM',
        durationSec: 1104,
        merchant: 'Chick-fil-A',
        type: 'EATS Delivery',
        miles: 3.2,
        totalCents: 1250,
        tipCents: 200,
        tollCents: 0,
        status: 'completed',
        dropoffArea: 'Ridgewood',
      },
    ],
  });

  /** One capture file (IMG_A.PNG) with its reply extracted into a fresh
   * cache - the shared Arrange step for every cached-viewer test. */
  async function seedCachedCapture(
    reply: string,
  ): Promise<{ capturesDir: string; cacheDir: string }> {
    const capturesDir = await makeCapturesDir(['IMG_A.PNG']);
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));
    const imageA = {
      file: 'IMG_A.PNG',
      mediaType: 'image/png' as const,
      base64Data: (await readFile(path.join(capturesDir, 'IMG_A.PNG'))).toString('base64'),
    };
    await extractImagesWithCache(cannedAdapter([reply]), [imageA], {
      cacheDir,
      model: 'grok-4.5',
    });
    return { capturesDir, cacheDir };
  }

  it('lists cached rows per file and names files with no cache entry', async () => {
    // Arrange: two capture files; only the first has a cached extraction.
    const { capturesDir, cacheDir } = await seedCachedCapture(TRIP_LIST_REPLY);
    await writeFile(path.join(capturesDir, 'IMG_B.PNG'), 'other-image-bytes');

    // Act
    const result = await showCache({ capturesDir, cacheDir, model: 'grok-4.5' });

    // Assert
    expect(result.totalCount).toBe(2);
    expect(result.cachedCount).toBe(1);
    expect(result.report).toContain('IMG_A.PNG');
    expect(result.report).toContain('4:56 PM');
    expect(result.report).toContain('Chick-fil-A');
    expect(result.report).toContain('$12.50');
    expect(result.report).toMatch(/IMG_B\.PNG.*no cache entry/);
  });

  it('prints the toll segment for a run that carries one', async () => {
    // Arrange - the toll line renders between total and tip, app-style.
    const tollReply = JSON.stringify({
      screenType: 'trip_list',
      rows: [
        {
          rowKind: 'run',
          dayLabel: 'Fri, Jun 5',
          timeLabel: '10:21 PM',
          durationSec: 2570,
          merchant: 'Astoria Blvd, New York, NY, US',
          type: 'Courier',
          miles: 4.78,
          totalCents: 1193,
          tipCents: 0,
          tollCents: 746,
          status: 'completed',
          dropoffArea: 'Lexington Ave, New York, NY, US',
        },
      ],
    });
    const { capturesDir, cacheDir } = await seedCachedCapture(tollReply);

    // Act
    const result = await showCache({ capturesDir, cacheDir, model: 'grok-4.5' });

    // Assert
    expect(result.report).toContain('total $11.93 toll $7.46 tip $0.00');
  });

  it('prints no toll segment for a toll-free run', async () => {
    // Arrange
    const { capturesDir, cacheDir } = await seedCachedCapture(TRIP_LIST_REPLY);

    // Act
    const result = await showCache({ capturesDir, cacheDir, model: 'grok-4.5' });

    // Assert - the zero is not decoration; the segment only appears with a toll.
    expect(result.report).toContain('total $12.50 tip $2.00');
    expect(result.report).not.toMatch(/toll \$/);
  });

  it('pins the DAILY line wording - the driver verifies days against this exact format', async () => {
    // Arrange
    const { capturesDir, cacheDir } = await seedCachedCapture(dailyReply(2550, 500));

    // Act
    const result = await showCache({ capturesDir, cacheDir, model: 'grok-4.5' });

    // Assert - the full line, verbatim
    expect(result.report).toContain(
      'IMG_A.PNG: DAILY 2026-06-03 - total $30.50, net $25.50, other $0.00, tip $5.00, online 200m, active 150m, trips 2',
    );
  });

  it('pins the bonus (other-earnings) row wording, including its day header tag', async () => {
    // Arrange
    const guaranteeReply = JSON.stringify({
      screenType: 'trip_list',
      rows: [
        {
          rowKind: 'other_earnings',
          dayLabel: 'Wed, Jun 3',
          timeLabel: '5:20 PM',
          label: 'Earnings Guarantee',
          amountCents: 2887,
        },
      ],
    });
    const { capturesDir, cacheDir } = await seedCachedCapture(guaranteeReply);

    // Act
    const result = await showCache({ capturesDir, cacheDir, model: 'grok-4.5' });

    // Assert - the full line, verbatim
    expect(result.report).toContain(
      '    5:20 PM  OTHER: Earnings Guarantee $28.87 {header: Wed, Jun 3}',
    );
  });

  it('reports a fully uncached folder without inventing anything', async () => {
    const capturesDir = await makeCapturesDir(['IMG_A.PNG']);
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));

    const result = await showCache({ capturesDir, cacheDir, model: 'grok-4.5' });

    expect(result.cachedCount).toBe(0);
    expect(result.report).toMatch(/IMG_A\.PNG.*no cache entry/);
  });
});

describe('parseArgs - extract', () => {
  it('parses extract with a bare folder target and the live-cache default', () => {
    expect(parseArgs(['extract', 'hard-cases'])).toStrictEqual({
      command: 'extract',
      targets: [path.join(CAPTURE_ROOT, 'hard-cases')],
      cacheDir: LIVE_CACHE_DIR,
    });
  });

  it('uses the golden cache only when every target sits under the golden captures', () => {
    expect(parseArgs(['extract', './golden/captures/IMG_1.PNG'])).toMatchObject({
      cacheDir: GOLDEN_CACHE_DIR,
    });
    expect(parseArgs(['extract', './golden/captures/IMG_1.PNG', 'hard-cases'])).toMatchObject({
      cacheDir: LIVE_CACHE_DIR,
    });
  });

  it('refuses an explicit --cache pointing at the committed golden cache for live captures', () => {
    // D3: the one path by which real earnings could land in a tracked dir -
    // a stale --cache from shell history - fails by name for every command.
    expect(() => parseArgs(['ingest', 'week-2026-08-31', '--cache', '.cache/golden'])).toThrow(
      /committed golden cache/,
    );
    expect(() => parseArgs(['extract', 'hard-cases', '--cache', '.cache/golden/sub'])).toThrow(
      /committed golden cache/,
    );
    expect(() => parseArgs(['eval-golden', 'week2', '--cache', '.cache/golden'])).toThrow(
      /committed golden cache/,
    );
    // Golden captures may still name it explicitly; a live dir is always fine.
    expect(parseArgs(['ingest', './golden/captures', '--cache', '.cache/golden'])).toMatchObject({
      cacheDir: GOLDEN_CACHE_DIR,
    });
    expect(parseArgs(['ingest', 'week-2026-08-31', '--cache', '/tmp/c'])).toMatchObject({
      cacheDir: path.resolve('/tmp/c'),
    });
  });

  it('accepts multiple explicit image-path targets', () => {
    expect(parseArgs(['extract', './a.png', './b.png', '--cache', '/tmp/c'])).toStrictEqual({
      command: 'extract',
      targets: [path.resolve('./a.png'), path.resolve('./b.png')],
      cacheDir: path.resolve('/tmp/c'),
    });
  });

  it('rejects extract without targets and rejects --data', () => {
    expect(() => parseArgs(['extract'])).toThrow(/usage/);
    expect(() => parseArgs(['extract', 'x', '--data', 'd'])).toThrow(/usage/);
  });

  it('rejects a flag whose value is itself a flag', () => {
    expect(() => parseArgs(['extract', 'a.png', '--cache', '--data'])).toThrow(/usage/);
  });
});

describe('extractAndShow', () => {
  // The driver's run-then-show command: extraction is the least
  // deterministic stage, so "extract THESE and show me what came out" must
  // be one step - through the same cache as eval (misses paid, hits free).
  const RUN_REPLY = JSON.stringify({
    screenType: 'trip_list',
    rows: [
      {
        rowKind: 'run',
        dayLabel: 'Wed, Jun 3',
        timeLabel: '4:56 PM',
        durationSec: 1104,
        merchant: 'Chick-fil-A',
        type: 'EATS Delivery',
        miles: 3.2,
        totalCents: 1250,
        tipCents: 200,
        tollCents: 0,
        status: 'completed',
        dropoffArea: 'Ridgewood',
      },
    ],
  });

  it('extracts a whole folder, writes cache entries, and reports the mapping', async () => {
    // Arrange
    const capturesDir = await makeCapturesDir(['IMG_A.PNG']);
    await writeFile(path.join(capturesDir, 'IMG_B.PNG'), 'other-image-bytes');
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));
    const adapter = cannedAdapter([RUN_REPLY, WEEKLY_REPLY]);

    // Act
    const result = await extractAndShow({
      targets: [capturesDir],
      cacheDir,
      adapter,
      model: 'grok-4.5',
    });

    // Assert
    expect(result.misses).toBe(2);
    expect(result.report).toContain('Chick-fil-A');
    expect(result.report).toContain('4:56 PM');
    expect(result.report).toMatch(/IMG_B\.PNG: WEEKLY/);
    expect(await readdir(cacheDir)).toHaveLength(2);
  });

  it('shows the clipped-drop count on the trip list line - the debug surface tells the whole story', async () => {
    // Arrange - one clean row survives, one NOT_IN_FRAME row is dropped; the
    // viewer must not display "1 row(s)" as if the frame were fully visible.
    const capturesDir = await makeCapturesDir(['IMG_A.PNG']);
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));
    const parsed = JSON.parse(RUN_REPLY) as { rows: unknown[] };
    const withClip = JSON.stringify({
      ...parsed,
      rows: [
        ...parsed.rows,
        {
          rowKind: 'run',
          timeLabel: '5:30 PM',
          durationSec: 0,
          merchant: 'Duane Reade',
          type: 'EATS',
          miles: 0,
          totalCents: 0,
          tipCents: 0,
          tollCents: 0,
          status: 'driver_canceled',
          dropoffArea: 'NOT_IN_FRAME',
        },
      ],
    });
    const adapter = cannedAdapter([withClip]);

    // Act
    const result = await extractAndShow({
      targets: [capturesDir],
      cacheDir,
      adapter,
      model: 'grok-4.5',
    });

    // Assert
    expect(result.report).toContain('1 row(s), 1 clipped dropped');
  });

  it('extracts an explicit file path and serves a repeat run from cache', async () => {
    // Arrange - one canned reply only: a second LLM call would throw.
    const capturesDir = await makeCapturesDir(['IMG_A.PNG']);
    const target = path.join(capturesDir, 'IMG_A.PNG');
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));
    const adapter = cannedAdapter([RUN_REPLY]);

    // Act
    const first = await extractAndShow({ targets: [target], cacheDir, adapter, model: 'grok-4.5' });
    const second = await extractAndShow({
      targets: [target],
      cacheDir,
      adapter,
      model: 'grok-4.5',
    });

    // Assert
    expect(first.misses).toBe(1);
    expect(second.misses).toBe(0);
    expect(second.hits).toBe(1);
    expect(second.report).toContain('Chick-fil-A');
  });

  it('refuses a target that is neither an image nor a folder', async () => {
    const capturesDir = await makeCapturesDir([]);
    await writeFile(path.join(capturesDir, 'notes.txt'), 'not an image');
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));

    await expect(
      extractAndShow({
        targets: [path.join(capturesDir, 'notes.txt')],
        cacheDir,
        adapter: cannedAdapter([]),
        model: 'grok-4.5',
      }),
    ).rejects.toThrow(/not an image/i);
  });
});

describe('parseArgs: tally-verdicts', () => {
  it('takes the transcript then the verdicts file, both resolved, and nothing else', () => {
    // Act
    const parsed = parseArgs(['tally-verdicts', 'reports/run.md', 'reports/run.verdicts.json']);

    // Assert
    expect(parsed).toEqual({
      command: 'tally-verdicts',
      transcriptPath: path.resolve('reports/run.md'),
      verdictsPath: path.resolve('reports/run.verdicts.json'),
    });
    expect(() => parseArgs(['tally-verdicts', 'reports/run.md'])).toThrow(/usage/i);
    expect(() => parseArgs(['tally-verdicts', 'a.md', 'b.json', 'c'])).toThrow(/usage/i);
    expect(() => parseArgs(['tally-verdicts', 'a.md', '--data', 'b'])).toThrow(/usage/i);
  });
});

describe('parseArgs: pin-references', () => {
  it('takes --data alone and defaults it to ./data', () => {
    // Act
    const defaulted = parseArgs(['pin-references']);
    const named = parseArgs(['pin-references', '--data', 'data-snapshots/2026-10-16']);

    // Assert
    expect(defaulted).toEqual({
      command: 'pin-references',
      dataDir: path.resolve('data'),
      set: 'capability',
    });
    expect(named).toEqual({
      command: 'pin-references',
      dataDir: path.resolve('data-snapshots/2026-10-16'),
      set: 'capability',
    });
    expect(() => parseArgs(['pin-references', 'extra'])).toThrow(/usage/i);
    expect(() => parseArgs(['pin-references', '--cache', '/tmp/c'])).toThrow(/usage/i);
    expect(() => parseArgs(['pin-references', '--data', 'a', '--data', 'b'])).toThrow(/usage/i);
  });

  it('takes --set meaning for the meaning set, and refuses a set it does not know by name', () => {
    expect(parseArgs(['pin-references', '--set', 'meaning'])).toEqual({
      command: 'pin-references',
      dataDir: path.resolve('data'),
      set: 'meaning',
    });
    expect(() => parseArgs(['pin-references', '--set', 'held-out'])).toThrow(
      /--set held-out: no such question set \(capability, meaning\)/,
    );
    expect(() => parseArgs(['pin-references', '--set', 'meaning', '--set', 'meaning'])).toThrow(
      /usage/i,
    );
  });
});

describe('parseArgs: eval-capability', () => {
  it('defaults the transcript to the agent workspace beside the repo', () => {
    const args = parseArgs(['eval-capability']);

    expect(args.command).toBe('eval-capability');
    expect(args.command === 'eval-capability' ? args.reportPath : '').toMatch(
      /uber-agent-workspace\/reports\/capability-run\.md$/,
    );
  });

  it('defaults --data to the live store alone for chat and eval-capability: the questions are judged on his real weeks, golden-web is the offline fixture (his call of 2026-10-16)', () => {
    // Act
    const chat = parseArgs(['chat']);
    const evalRun = parseArgs(['eval-capability']);

    // Assert
    const labelsOf = (args: ReturnType<typeof parseArgs>): readonly string[] =>
      args.command === 'chat' || args.command === 'eval-capability'
        ? args.dataDirs.map((arg) => arg.label)
        : [];
    expect(labelsOf(chat)).toStrictEqual(['data']);
    expect(labelsOf(evalRun)).toStrictEqual(['data']);
    expect(evalRun.command === 'eval-capability' ? evalRun.dataDirs[0]?.dir : '').toBe(
      path.resolve('data'),
    );
  });

  it('labels a --data dir by its path relative to the working directory, so every spelling of the golden dir reads golden-web and the reference run cannot be skipped by a slash', () => {
    // Act
    const spellings = ['golden-web', 'golden-web/', './golden-web', path.resolve('golden-web')];
    const labels = spellings.map((spelling) => {
      const args = parseArgs(['eval-capability', '--data', spelling]);
      return args.command === 'eval-capability' ? args.dataDirs.map((arg) => arg.label) : [];
    });

    // Assert
    expect(labels).toStrictEqual([['golden-web'], ['golden-web'], ['golden-web'], ['golden-web']]);
    const outside = parseArgs(['eval-capability', '--data', '/tmp/elsewhere']);
    expect(outside.command === 'eval-capability' ? outside.dataDirs[0]?.label : '').toBe(
      path.resolve('/tmp/elsewhere'),
    );
  });

  it('refuses a second --report with usage', () => {
    expect(() =>
      parseArgs(['eval-capability', '--report', '/tmp/a.md', '--report', '/tmp/b.md']),
    ).toThrow(/usage/);
  });

  it('runs the capability set by default and the meaning set on --set meaning; --question is read against the chosen set', () => {
    const defaulted = parseArgs(['eval-capability']);
    const meaning = parseArgs(['eval-capability', '--set', 'meaning', '--question', '18']);

    expect(defaulted).toMatchObject({ set: 'capability', questionNumbers: [] });
    expect(meaning).toMatchObject({ set: 'meaning', questionNumbers: [18] });
    expect(() => parseArgs(['eval-capability', '--question', '18'])).toThrow(
      /--question 18: no such question in the capability set \(1-11\)/,
    );
    expect(() => parseArgs(['eval-capability', '--set', 'regression'])).toThrow(
      /no such question set/,
    );
  });
});

describe('parseArgs - set-day-minutes', () => {
  it('parses the date and both minute counts and defaults the data dir to ./data', () => {
    expect(parseArgs(['set-day-minutes', '2026-06-02', '190', '165'])).toStrictEqual({
      command: 'set-day-minutes',
      dataDir: path.resolve('data'),
      date: '2026-06-02',
      onlineMin: 190,
      activeMin: 165,
    });
  });

  it('honors --data with an explicit directory', () => {
    expect(
      parseArgs(['set-day-minutes', '2026-06-02', '190', '165', '--data', '/tmp/store']),
    ).toStrictEqual({
      command: 'set-day-minutes',
      dataDir: path.resolve('/tmp/store'),
      date: '2026-06-02',
      onlineMin: 190,
      activeMin: 165,
    });
  });

  it('accepts an idle day: zero online and zero active minutes', () => {
    expect(parseArgs(['set-day-minutes', '2026-06-02', '0', '0'])).toMatchObject({
      onlineMin: 0,
      activeMin: 0,
    });
  });

  it('refuses a missing or extra positional with usage', () => {
    expect(() => parseArgs(['set-day-minutes'])).toThrow(/usage/);
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', '190'])).toThrow(/usage/);
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', '190', '165', '12'])).toThrow(/usage/);
  });

  it('refuses a valueless --data and any other flag with usage', () => {
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', '190', '165', '--data'])).toThrow(
      /usage/,
    );
    expect(() =>
      parseArgs(['set-day-minutes', '2026-06-02', '190', '165', '--cache', '/tmp/c']),
    ).toThrow(/usage/);
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', '190', '165', '--bogus'])).toThrow(
      /usage/,
    );
    expect(() =>
      parseArgs(['set-day-minutes', '2026-06-02', '190', '165', '--cache-only']),
    ).toThrow(/usage/);
  });

  it('refuses a date that is not YYYY-MM-DD or not a real calendar date, naming it', () => {
    expect(() => parseArgs(['set-day-minutes', '06/02/2026', '190', '165'])).toThrow('06/02/2026');
    expect(() => parseArgs(['set-day-minutes', '2026-6-2', '190', '165'])).toThrow('2026-6-2');
    expect(() => parseArgs(['set-day-minutes', '2026-02-31', '10', '5'])).toThrow('2026-02-31');
  });

  it('refuses minutes that are not a whole number, naming the value', () => {
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', '190.5', '165'])).toThrow('190.5');
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', 'abc', '165'])).toThrow('abc');
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', '190', '-5'])).toThrow('-5');
  });

  it('refuses active minutes above online minutes, naming both values', () => {
    expect(() => parseArgs(['set-day-minutes', '2026-06-02', '165', '190'])).toThrow(
      /(165.*190|190.*165)/,
    );
  });
});

describe('parseArgs - capture-week', () => {
  it('parses the week start and defaults the out dir to ./captures-web', () => {
    expect(parseArgs(['capture-week', '--week', '2026-06-01'])).toStrictEqual({
      command: 'capture-week',
      weekStart: '2026-06-01',
      outDir: path.resolve('captures-web'),
    });
  });

  it('honors --out with an explicit directory, in either flag order', () => {
    const expected = {
      command: 'capture-week',
      weekStart: '2026-06-01',
      outDir: path.resolve('/tmp/pulls'),
    };
    expect(
      parseArgs(['capture-week', '--week', '2026-06-01', '--out', '/tmp/pulls']),
    ).toStrictEqual(expected);
    expect(
      parseArgs(['capture-week', '--out', '/tmp/pulls', '--week', '2026-06-01']),
    ).toStrictEqual(expected);
  });

  it('refuses a missing or valueless --week with usage', () => {
    expect(() => parseArgs(['capture-week'])).toThrow(/usage/);
    expect(() => parseArgs(['capture-week', '--out', '/tmp/pulls'])).toThrow(/usage/);
    expect(() => parseArgs(['capture-week', '--week'])).toThrow(/usage/);
    expect(() => parseArgs(['capture-week', '--week', '2026-06-01', '--out'])).toThrow(/usage/);
  });

  it('refuses a positional and any other flag with usage', () => {
    expect(() => parseArgs(['capture-week', '2026-06-01'])).toThrow(/usage/);
    expect(() => parseArgs(['capture-week', '--week', '2026-06-01', 'extra'])).toThrow(/usage/);
    expect(() => parseArgs(['capture-week', '--week', '2026-06-01', '--data', '/tmp/d'])).toThrow(
      /usage/,
    );
    expect(() => parseArgs(['capture-week', '--week', '2026-06-01', '--cache', '/tmp/c'])).toThrow(
      /usage/,
    );
    expect(() => parseArgs(['capture-week', '--week', '2026-06-01', '--cache-only'])).toThrow(
      /usage/,
    );
    expect(() => parseArgs(['capture-week', '--week', '2026-06-01', '--bogus'])).toThrow(/usage/);
  });

  it('refuses a week start that is not a Monday or not a real date, naming it', () => {
    // 2026-06-01 is a Monday; Jun 2 is a Tuesday and Jun 7 a Sunday.
    for (const week of ['2026-06-02', '2026-06-07', '2026-02-31', '06/01/2026', '2026-6-1']) {
      expect(() => parseArgs(['capture-week', '--week', week]), week).toThrow(week);
      expect(() => parseArgs(['capture-week', '--week', week]), week).not.toThrow(/usage/);
    }
  });
});

describe('parseArgs - ingest-web', () => {
  it('resolves the captures week dir and defaults the data dir to ./data', () => {
    expect(parseArgs(['ingest-web', 'captures-web/2026-06-01'])).toStrictEqual({
      command: 'ingest-web',
      capturesDir: path.resolve('captures-web/2026-06-01'),
      dataDir: path.resolve('data'),
    });
  });

  it('honors --data with an explicit directory', () => {
    expect(
      parseArgs(['ingest-web', '/tmp/captures-web/2026-06-01', '--data', '/tmp/store']),
    ).toStrictEqual({
      command: 'ingest-web',
      capturesDir: path.resolve('/tmp/captures-web/2026-06-01'),
      dataDir: path.resolve('/tmp/store'),
    });
  });

  it('refuses no positional or two with usage', () => {
    expect(() => parseArgs(['ingest-web'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest-web', '--data', '/tmp/store'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest-web', '/tmp/a', '/tmp/b'])).toThrow(/usage/);
  });

  it('refuses --cache, --cache-only, a valueless --data and unknown flags with usage', () => {
    expect(() => parseArgs(['ingest-web', '/tmp/a', '--cache', '/tmp/c'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest-web', '/tmp/a', '--cache-only'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest-web', '/tmp/a', '--data'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest-web', '/tmp/a', '--week', '2026-06-01'])).toThrow(/usage/);
    expect(() => parseArgs(['ingest-web', '/tmp/a', '--bogus'])).toThrow(/usage/);
  });
});
