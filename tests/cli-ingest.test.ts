import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LlmAdapter } from '../src/llm/adapter.js';
import { ExtractionError } from '../src/extract/extractImages.js';
import { ingest } from '../src/cli.js';
import {
  cannedAdapter,
  dailyReply,
  makeCapturesDir,
  TRIP_LIST_REPLY,
  WEEKLY_REPLY,
} from './cli-fixtures.js';

// Screenshot-ingested rows have no web fields (D6): the two trailing cells
// stay empty.
const EXPECTED_RUNS_CSV =
  'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area,run_uuid,trips_in_run\n' +
  '2026-06-03,6:30 PM,Merchant B,EATS,10,2.0,10.5,0.0,0.0,completed,Areaville B,,\n' +
  '2026-06-03,7:02 PM,Merchant A,EATS,30,5.5,20.0,5.0,0.0,completed,Areaville,,\n';

const EXPECTED_DAYS_CSV =
  'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n' +
  '2026-06-03,Wed,200,150,2,2,25.5,0.0,5.0,30.5\n';

const EXPECTED_WEEKS_CSV =
  'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points\n' +
  '2026-06-01,2026-06-08,200,150,2,25.5,0.0,5.0,30.5,10\n';

async function makeDataDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'uber-agent-data-'));
}

async function makeCacheDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));
}

const INGEST_TEST_MODEL = 'test-model';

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
    expect(result.report).toContain('Days landed:');
    expect(result.report).toContain('2026-06-03 (Wed) - 2 run(s), day total $30.50');
    expect(result.report).toContain('Week 2026-06-01 to 2026-06-08: $30.50.');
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
    // The report never claims the refused days landed, and its money keeps
    // two decimals the way the app shows it.
    expect(result.ok).toBe(false);
    expect(await readFile(path.join(dataDir, 'runs.csv'), 'utf8')).toBe('SENTINEL');
    expect((await readdir(dataDir)).sort()).toStrictEqual(['runs.csv']);
    expect(result.report).toMatch(/nothing was written/i);
    expect(result.report).not.toContain('Days landed');
    expect(result.report).toContain('Days extracted (not written):');
    expect(result.report).toContain('2026-06-03 (Wed) - 2 run(s), day total $30.50');
    expect(result.report).toContain(
      'run tips vs day tip - expected $6.00 (600 cents), got $5.00 (500 cents)',
    );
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
    const adapter: LlmAdapter = {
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
    const dyingAdapter: LlmAdapter = {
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
