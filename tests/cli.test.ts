import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAPTURE_ROOT } from '../src/config.js';
import type { VisionAdapter } from '../src/llm/adapter.js';
import { AnthropicAdapter } from '../src/llm/anthropic.js';
import { GrokAdapter } from '../src/llm/grok.js';
import { ExtractionError } from '../src/extract/extractImages.js';
import { resolveCaptureTarget } from '../src/captures.js';
import { createAdapter, ingest, parseArgs } from '../src/cli.js';
import { extractAndShow, showCache } from '../src/viewer.js';
import { extractImagesWithCache } from '../src/extract/extractionCache.js';

// A stub adapter replaying canned raw model replies in image order. It throws
// on over-consumption, so a stray non-image file reaching the model is caught.
function cannedAdapter(replies: readonly string[]): VisionAdapter {
  let calls = 0;
  return {
    complete: () => {
      const reply = replies[calls];
      calls += 1;
      if (reply === undefined) {
        throw new Error(`canned adapter exhausted after ${String(replies.length)} replies`);
      }
      return Promise.resolve(reply);
    },
  };
}

// A coherent one-day mini-batch: two runs on Wed Jun 3 (one labeled, one
// resolved via the same-day edge), a matching daily summary, and a weekly
// summary equal to that single day. All checksums balance to the penny.
const TRIP_LIST_REPLY = JSON.stringify({
  screenType: 'trip_list',
  rangeLabel: '6/3',
  rows: [
    {
      rowKind: 'run',
      dayLabel: 'Wed, Jun 3',
      timeLabel: '7:02 PM',
      durationSec: 1800,
      merchant: 'Merchant A',
      type: 'EATS',
      miles: 5.5,
      totalCents: 2000,
      tipCents: 500,
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Areaville',
    },
    {
      rowKind: 'run',
      timeLabel: '6:30 PM',
      durationSec: 600,
      merchant: 'Merchant B',
      type: 'EATS',
      miles: 2,
      totalCents: 1050,
      tipCents: 0,
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Areaville B',
    },
  ],
});

function dailyReply(netFareCents: number, tipCents: number): string {
  return JSON.stringify({
    screenType: 'daily_summary',
    date: '2026-06-03',
    onlineMin: 200,
    activeMin: 150,
    uberTripCount: 2,
    netFareCents,
    otherEarningsCents: 0,
    tipCents,
    totalCents: 3050,
  });
}

const WEEKLY_REPLY = JSON.stringify({
  screenType: 'weekly_summary',
  weekStart: '2026-06-01',
  weekEnd: '2026-06-08',
  onlineMin: 200,
  activeMin: 150,
  uberTripCount: 2,
  points: 10,
  netFareCents: 2550,
  otherEarningsCents: 0,
  tipCents: 500,
  totalCents: 3050,
});

const EXPECTED_RUNS_CSV =
  'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area\n' +
  '2026-06-03,6:30 PM,Merchant B,EATS,10,2.0,10.5,0.0,0.0,completed,Areaville B\n' +
  '2026-06-03,7:02 PM,Merchant A,EATS,30,5.5,20.0,5.0,0.0,completed,Areaville\n';

const EXPECTED_DAYS_CSV =
  'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n' +
  '2026-06-03,Wed,200,150,2,2,25.5,0.0,5.0,30.5\n';

const EXPECTED_WEEKS_CSV =
  'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points\n' +
  '2026-06-01,2026-06-08,200,150,2,25.5,0.0,5.0,30.5,10\n';

async function makeCapturesDir(fileNames: readonly string[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'uber-agent-captures-'));
  for (const name of fileNames) {
    // Distinct bytes per file: the extraction cache keys on image bytes, and
    // byte-identical fixtures would (correctly) collapse into one cache entry.
    await writeFile(path.join(dir, name), `fake-image-bytes:${name}`);
  }
  return dir;
}

async function makeDataDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'uber-agent-data-'));
}

async function makeCacheDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));
}

const INGEST_TEST_MODEL = 'test-model';

describe('createAdapter', () => {
  it('builds a GrokAdapter for grok-prefixed models from XAI_API_KEY', () => {
    expect(createAdapter('grok-4.5', { XAI_API_KEY: 'key' })).toBeInstanceOf(GrokAdapter);
  });

  it('builds an AnthropicAdapter for other models from ANTHROPIC_API_KEY', () => {
    expect(createAdapter('claude-opus-4-8', { ANTHROPIC_API_KEY: 'key' })).toBeInstanceOf(
      AnthropicAdapter,
    );
  });

  it('refuses a grok model without XAI_API_KEY, naming the variable', () => {
    expect(() => createAdapter('grok-4.5', {})).toThrow(/XAI_API_KEY/);
  });

  it('refuses a claude model without ANTHROPIC_API_KEY, naming the variable', () => {
    expect(() => createAdapter('claude-opus-4-8', {})).toThrow(/ANTHROPIC_API_KEY/);
  });
});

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
  it('parses the captures dir and defaults the data dir to ./data and the cache dir', () => {
    expect(parseArgs(['ingest', 'golden-week'])).toStrictEqual({
      command: 'ingest',
      capturesDir: path.join(CAPTURE_ROOT, 'golden-week'),
      dataDir: path.resolve('data'),
      cacheDir: path.resolve('.cache/extractions'),
    });
  });

  it('honors --data with an explicit directory', () => {
    expect(parseArgs(['ingest', 'golden-week', '--data', '/tmp/copy'])).toStrictEqual({
      command: 'ingest',
      capturesDir: path.join(CAPTURE_ROOT, 'golden-week'),
      dataDir: path.resolve('/tmp/copy'),
      cacheDir: path.resolve('.cache/extractions'),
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
      cacheDir: path.resolve('.cache/extractions'),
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

describe('ingest', () => {
  it('extracts, assembles, reconciles, and writes all three CSVs byte-exactly', async () => {
    // Arrange - a stray .txt file must never reach the adapter.
    const capturesDir = await makeCapturesDir([
      'a-trips.png',
      'b-daily.png',
      'c-weekly.png',
      'notes.txt',
    ]);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();
    const adapter = cannedAdapter([TRIP_LIST_REPLY, dailyReply(2550, 500), WEEKLY_REPLY]);

    // Act
    const result = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter,
    });

    // Assert
    expect(result.ok).toBe(true);
    expect(await readFile(path.join(dataDir, 'runs.csv'), 'utf8')).toBe(EXPECTED_RUNS_CSV);
    expect(await readFile(path.join(dataDir, 'days.csv'), 'utf8')).toBe(EXPECTED_DAYS_CSV);
    expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
    expect(result.report).toContain('2026-06-03');
    expect(result.report).toContain('2 run(s)');
    expect(result.report).toMatch(/checksums passed/i);
  });

  it('re-ingesting the same day is idempotent (day-level replace, no duplicates)', async () => {
    // Arrange - separate cache dirs so both runs pay: this pins store-level
    // idempotence on its own, independent of the cache serving run two.
    const capturesDir = await makeCapturesDir(['a-trips.png', 'b-daily.png', 'c-weekly.png']);
    const dataDir = await makeDataDir();
    const replies = () => cannedAdapter([TRIP_LIST_REPLY, dailyReply(2550, 500), WEEKLY_REPLY]);

    // Act
    const first = await makeCacheDir();
    const second = await makeCacheDir();
    await ingest({
      capturesDir,
      dataDir,
      cacheDir: first,
      model: INGEST_TEST_MODEL,
      adapter: replies(),
    });
    await ingest({
      capturesDir,
      dataDir,
      cacheDir: second,
      model: INGEST_TEST_MODEL,
      adapter: replies(),
    });

    // Assert
    expect(await readFile(path.join(dataDir, 'runs.csv'), 'utf8')).toBe(EXPECTED_RUNS_CSV);
    expect(await readFile(path.join(dataDir, 'days.csv'), 'utf8')).toBe(EXPECTED_DAYS_CSV);
    expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
  });

  it('writes nothing when the reconcile gate fails, and says so', async () => {
    // Arrange - daily summary claims tips of $6.00; the runs only carry $5.00.
    const capturesDir = await makeCapturesDir(['a-trips.png', 'b-daily.png', 'c-weekly.png']);
    const dataDir = await makeDataDir();
    await writeFile(path.join(dataDir, 'runs.csv'), 'SENTINEL');
    const cacheDir = await makeCacheDir();
    const adapter = cannedAdapter([TRIP_LIST_REPLY, dailyReply(2450, 600), WEEKLY_REPLY]);

    // Act
    const result = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter,
    });

    // Assert - untouched sentinel, no new files, failure named in the report.
    expect(result.ok).toBe(false);
    expect(await readFile(path.join(dataDir, 'runs.csv'), 'utf8')).toBe('SENTINEL');
    expect((await readdir(dataDir)).sort()).toStrictEqual(['runs.csv']);
    expect(result.report).toMatch(/nothing was written/i);
    expect(result.report).toContain('day tip');
  });

  it('surfaces assembly warnings (bridge-shot requests) in the report', async () => {
    // Arrange - two windows cover Jun 3 without any shared row: suspected gap.
    const soloWindow = (
      timeLabel: string,
      merchant: string,
      totalCents: number,
      tipCents: number,
    ) =>
      JSON.stringify({
        screenType: 'trip_list',
        rows: [
          {
            rowKind: 'run',
            dayLabel: 'Wed, Jun 3',
            timeLabel,
            durationSec: 600,
            merchant,
            type: 'EATS',
            miles: 1,
            totalCents,
            tipCents,
            tollCents: 0,
            status: 'completed',
            dropoffArea: 'Area',
          },
        ],
      });
    const capturesDir = await makeCapturesDir([
      'a-w0.png',
      'b-w1.png',
      'c-daily.png',
      'd-weekly.png',
    ]);
    const dataDir = await makeDataDir();
    const adapter = cannedAdapter([
      soloWindow('6:00 PM', 'Solo A', 1000, 0),
      soloWindow('9:00 PM', 'Solo B', 2000, 500),
      JSON.stringify({
        screenType: 'daily_summary',
        date: '2026-06-03',
        onlineMin: 100,
        activeMin: 50,
        uberTripCount: 2,
        netFareCents: 2500,
        otherEarningsCents: 0,
        tipCents: 500,
        totalCents: 3000,
      }),
      JSON.stringify({
        screenType: 'weekly_summary',
        weekStart: '2026-06-01',
        weekEnd: '2026-06-08',
        onlineMin: 100,
        activeMin: 50,
        uberTripCount: 2,
        points: 5,
        netFareCents: 2500,
        otherEarningsCents: 0,
        tipCents: 500,
        totalCents: 3000,
      }),
    ]);
    const cacheDir = await makeCacheDir();

    // Act
    const result = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter,
    });

    // Assert - a warning is not a failure: data lands, but the gap is named.
    expect(result.ok).toBe(true);
    expect(result.report).toContain('Warnings');
    expect(result.report).toContain('re-shoot');
  });

  it('surfaces clipped-row drops in the ingest report, naming the capture file', async () => {
    // Arrange - the trip list carries one $0 cancel clipped mid-row: the
    // extractor drops it (NOT_IN_FRAME), money still balances, but the loss
    // must be announced - this was the one fully-silent row-loss path.
    const parsed = JSON.parse(TRIP_LIST_REPLY) as { rows: unknown[] };
    const withClip = JSON.stringify({
      ...parsed,
      rows: [
        ...parsed.rows,
        {
          rowKind: 'run',
          timeLabel: '8:16 PM',
          durationSec: 0,
          merchant: 'AutoZone Store',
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
    const capturesDir = await makeCapturesDir(['a-trips.png', 'b-daily.png', 'c-weekly.png']);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();

    // Act
    const result = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([withClip, dailyReply(2550, 500), WEEKLY_REPLY]),
    });

    // Assert - a warning, not a failure: the gate still passed.
    expect(result.ok).toBe(true);
    expect(result.report).toContain('Warnings');
    expect(result.report).toContain('a-trips.png: 1 clipped row(s)');
  });

  it('refuses a captures dir with no readable screenshots', async () => {
    // Arrange
    const capturesDir = await makeCapturesDir(['notes.txt']);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();

    // Act + Assert
    await expect(
      ingest({
        capturesDir,
        dataDir,
        cacheDir,
        model: INGEST_TEST_MODEL,
        adapter: cannedAdapter([]),
      }),
    ).rejects.toThrow(/no screenshots/i);
  });

  it('propagates extraction failures without touching the data dir', async () => {
    // Arrange - the model never produces valid JSON for the first image.
    const capturesDir = await makeCapturesDir(['a-trips.png']);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();
    const adapter: VisionAdapter = {
      complete: () => Promise.resolve('not json at all'),
    };

    // Act + Assert
    await expect(
      ingest({ capturesDir, dataDir, cacheDir, model: INGEST_TEST_MODEL, adapter }),
    ).rejects.toThrow(ExtractionError);
    expect(await readdir(dataDir)).toStrictEqual([]);
  });

  it('serves a repeat ingest entirely from cache - zero LLM calls, identical CSVs', async () => {
    // Arrange - run one pays for all three images and reports the misses.
    const capturesDir = await makeCapturesDir(['a-trips.png', 'b-daily.png', 'c-weekly.png']);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();
    const paidRun = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([TRIP_LIST_REPLY, dailyReply(2550, 500), WEEKLY_REPLY]),
    });
    expect(paidRun.ok).toBe(true);
    expect(paidRun.report).toContain('(cache hits 0, misses 3) - LLM calls 3 (0 retries)');

    // Act - run two gets an adapter with no replies: any call would throw.
    const cachedRun = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([]),
    });

    // Assert - same CSVs to the byte, and the report says nothing was paid.
    expect(cachedRun.ok).toBe(true);
    expect(cachedRun.report).toContain('(cache hits 3, misses 0) - LLM calls 0 (0 retries)');
    expect(await readFile(path.join(dataDir, 'runs.csv'), 'utf8')).toBe(EXPECTED_RUNS_CSV);
    expect(await readFile(path.join(dataDir, 'days.csv'), 'utf8')).toBe(EXPECTED_DAYS_CSV);
    expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
  });

  it('caches paid extractions even when the gate refuses - a re-shoot retry re-pays nothing', async () => {
    // Arrange - daily claims $6.00 tips over $5.00 of run tips: gate refuses.
    const capturesDir = await makeCapturesDir(['a-trips.png', 'b-daily.png', 'c-weekly.png']);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();
    const refused = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([TRIP_LIST_REPLY, dailyReply(2450, 600), WEEKLY_REPLY]),
    });
    expect(refused.ok).toBe(false);

    // Act - the retry of the identical batch must be served from cache.
    const retried = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([]),
    });

    // Assert - same designed refusal, no data written, nothing re-paid.
    expect(retried.ok).toBe(false);
    expect(retried.report).toContain('LLM calls 0');
    expect(await readdir(dataDir)).toStrictEqual([]);
  });

  it('keeps the completed prefix cached when extraction dies mid-batch', async () => {
    // Arrange - image one extracts clean, image two never parses: the batch
    // throws, but image one's paid extraction must already be on disk.
    const capturesDir = await makeCapturesDir(['a-trips.png', 'b-daily.png', 'c-weekly.png']);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();
    let calls = 0;
    const dyingAdapter: VisionAdapter = {
      complete: () => {
        calls += 1;
        return Promise.resolve(calls === 1 ? TRIP_LIST_REPLY : 'not json at all');
      },
    };
    await expect(
      ingest({ capturesDir, dataDir, cacheDir, model: INGEST_TEST_MODEL, adapter: dyingAdapter }),
    ).rejects.toThrow(ExtractionError);

    // Act - the retry only needs replies for the two unextracted images.
    const retried = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([dailyReply(2550, 500), WEEKLY_REPLY]),
    });

    // Assert - the retry succeeds and paid for exactly the tail.
    expect(retried.ok).toBe(true);
    expect(retried.report).toContain('(cache hits 1, misses 2) - LLM calls 2 (0 retries)');
    expect(await readFile(path.join(dataDir, 'runs.csv'), 'utf8')).toBe(EXPECTED_RUNS_CSV);
  });

  it('refuses ingest into the golden data dir - hand-verified ground truth is read-only', async () => {
    // Arrange - an empty-reply adapter proves the refusal fires BEFORE any
    // extraction is paid for (a call would throw "exhausted" instead).
    const capturesDir = await makeCapturesDir(['a-trips.png']);
    const cacheDir = await makeCacheDir();

    // Act + Assert - the golden dir itself and anything nested inside it.
    for (const dataDir of [path.resolve('golden'), path.resolve('golden/nested')]) {
      await expect(
        ingest({
          capturesDir,
          dataDir,
          cacheDir,
          model: INGEST_TEST_MODEL,
          adapter: cannedAdapter([]),
        }),
      ).rejects.toThrow(/golden.*read-only ground truth/s);
    }
  });

  it('refuses a cache dir inside the data dir, mirroring the golden eval guard', async () => {
    // Arrange - sha-named cache JSONs must never be strewn through the store.
    const capturesDir = await makeCapturesDir(['a-trips.png']);
    const dataDir = await makeDataDir();
    const cacheDir = path.join(dataDir, 'cache');

    // Act + Assert - refusal fires before any extraction is paid for.
    await expect(
      ingest({
        capturesDir,
        dataDir,
        cacheDir,
        model: INGEST_TEST_MODEL,
        adapter: cannedAdapter([]),
      }),
    ).rejects.toThrow(/cache dir .*inside the data dir/);
  });

  it('refuses a cache dir inside the golden dir - no sha-named strays in ground truth', async () => {
    // Arrange - the cache-in-data guard alone would pass this: the cache sits
    // in golden/, not in the (temp) data dir.
    const capturesDir = await makeCapturesDir(['a-trips.png']);
    const dataDir = await makeDataDir();

    // Act + Assert - refusal fires before any extraction is paid for.
    await expect(
      ingest({
        capturesDir,
        dataDir,
        cacheDir: path.resolve('golden/cache'),
        model: INGEST_TEST_MODEL,
        adapter: cannedAdapter([]),
      }),
    ).rejects.toThrow(/cache dir .*golden dir/);
  });

  it('names the resolved data dir and store state - fresh store vs merge', async () => {
    // Arrange
    const capturesDir = await makeCapturesDir(['a-trips.png', 'b-daily.png', 'c-weekly.png']);
    const dataDir = await makeDataDir();
    const cacheDir = await makeCacheDir();

    // Act - first ingest lands in an empty dir, second merges into it (free,
    // served from cache).
    const first = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([TRIP_LIST_REPLY, dailyReply(2550, 500), WEEKLY_REPLY]),
    });
    const second = await ingest({
      capturesDir,
      dataDir,
      cacheDir,
      model: INGEST_TEST_MODEL,
      adapter: cannedAdapter([]),
    });

    // Assert - a wrong cwd/--data can no longer fork a store silently.
    expect(first.ok).toBe(true);
    expect(first.report).toContain(`Data dir: ${dataDir} - initializing NEW store`);
    expect(second.ok).toBe(true);
    expect(second.report).toContain(`Data dir: ${dataDir} - merging into existing store (2 runs)`);
  });
});

describe('parseArgs - show-cache', () => {
  it('parses show-cache with committed-golden-captures and cache defaults', () => {
    const args = parseArgs(['show-cache']);

    expect(args).toStrictEqual({
      command: 'show-cache',
      capturesDir: path.resolve('golden/captures'),
      cacheDir: path.resolve('.cache/extractions'),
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
  it('parses extract with a bare folder target and cache default', () => {
    expect(parseArgs(['extract', 'hard-cases'])).toStrictEqual({
      command: 'extract',
      targets: [path.join(CAPTURE_ROOT, 'hard-cases')],
      cacheDir: path.resolve('.cache/extractions'),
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
