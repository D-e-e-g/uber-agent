import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { VisionAdapter } from '../../src/llm/adapter.js';
import { extractImagesWithCache } from '../../src/extract/extractionCache.js';

// The cache exists so repeated runs (ingest, extract, eval-golden) only pay
// the LLM for images whose extraction is not already on disk for this exact
// model + prompts.

const VALID_REPLY = JSON.stringify({
  screenType: 'daily_summary',
  date: '2026-06-03',
  onlineMin: 200,
  activeMin: 150,
  uberTripCount: 2,
  netFareCents: 2550,
  otherEarningsCents: 0,
  tipCents: 500,
  totalCents: 3050,
});

const IMAGE = { file: 'daily.png', mediaType: 'image/png' as const, base64Data: 'daily-bytes' };

function countingAdapter(replies: readonly string[]): {
  adapter: VisionAdapter;
  calls: () => number;
} {
  let calls = 0;
  return {
    adapter: {
      complete: () => {
        const reply = replies[calls];
        calls += 1;
        if (reply === undefined) {
          throw new Error(`adapter exhausted after ${String(replies.length)} replies`);
        }
        return Promise.resolve(reply);
      },
    },
    calls: () => calls,
  };
}

async function makeCacheDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'uber-agent-cache-'));
}

describe('extractImagesWithCache', () => {
  it('calls the LLM on a cache miss and writes one cache file per image', async () => {
    // Arrange
    const cacheDir = await makeCacheDir();
    const { adapter, calls } = countingAdapter([VALID_REPLY]);

    // Act
    const batch = await extractImagesWithCache(adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(calls()).toBe(1);
    expect(batch.hits).toBe(0);
    expect(batch.misses).toBe(1);
    expect(batch.llmCalls).toBe(1);
    expect(batch.extractions).toHaveLength(1);
    expect(batch.extractions[0]?.screenType).toBe('daily_summary');
    expect(await readdir(cacheDir)).toHaveLength(1);
  });

  it('serves a repeat image from cache without calling the LLM', async () => {
    // Arrange
    const cacheDir = await makeCacheDir();
    const first = countingAdapter([VALID_REPLY]);
    const warm = await extractImagesWithCache(first.adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });
    const second = countingAdapter([]);

    // Act
    const batch = await extractImagesWithCache(second.adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(second.calls()).toBe(0);
    expect(batch.hits).toBe(1);
    expect(batch.misses).toBe(0);
    expect(batch.llmCalls).toBe(0);
    expect(batch.extractions).toStrictEqual(warm.extractions);
  });

  it('treats a different model as a different cache key', async () => {
    // Arrange
    const cacheDir = await makeCacheDir();
    await extractImagesWithCache(countingAdapter([VALID_REPLY]).adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });
    const other = countingAdapter([VALID_REPLY]);

    // Act
    const batch = await extractImagesWithCache(other.adapter, [IMAGE], {
      cacheDir,
      model: 'grok-4.5',
    });

    // Assert
    expect(other.calls()).toBe(1);
    expect(batch.misses).toBe(1);
    expect(await readdir(cacheDir)).toHaveLength(2);
  });

  it('re-extracts and repairs a corrupted cache entry', async () => {
    // Arrange
    const cacheDir = await makeCacheDir();
    await extractImagesWithCache(countingAdapter([VALID_REPLY]).adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });
    const [entry] = await readdir(cacheDir);
    await writeFile(path.join(cacheDir, entry ?? ''), 'not json {');
    const repair = countingAdapter([VALID_REPLY]);

    // Act
    const batch = await extractImagesWithCache(repair.adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });

    // Assert - corrupted entry is a miss; the fresh extraction overwrites it.
    expect(repair.calls()).toBe(1);
    expect(batch.misses).toBe(1);
    const relearned = countingAdapter([]);
    const cached = await extractImagesWithCache(relearned.adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });
    expect(cached.hits).toBe(1);
  });

  it('rejects a cache entry that is JSON but fails the extraction schema', async () => {
    // Arrange
    const cacheDir = await makeCacheDir();
    await extractImagesWithCache(countingAdapter([VALID_REPLY]).adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });
    const [entry] = await readdir(cacheDir);
    await writeFile(path.join(cacheDir, entry ?? ''), JSON.stringify({ screenType: 'bogus' }));
    const repair = countingAdapter([VALID_REPLY]);

    // Act
    const batch = await extractImagesWithCache(repair.adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(repair.calls()).toBe(1);
    expect(batch.misses).toBe(1);
  });

  it('cache-only: refuses a miss by image name without calling the LLM', async () => {
    // Arrange - empty cache, an adapter that would throw if ever reached.
    const cacheDir = await makeCacheDir();
    const { adapter, calls } = countingAdapter([]);

    // Act + Assert - the refusal names the file and the remedy; the LLM is
    // never consulted and nothing is written to the cache.
    await expect(
      extractImagesWithCache(adapter, [IMAGE], {
        cacheDir,
        model: 'claude-opus-4-8',
        cacheOnly: true,
      }),
    ).rejects.toThrow(/cache miss for daily\.png.*regenerate the golden cache locally/s);
    expect(calls()).toBe(0);
    expect(await readdir(cacheDir)).toHaveLength(0);
  });

  it('cache-only: serves a fully cached batch with zero adapter calls', async () => {
    // Arrange - warm the cache normally first.
    const cacheDir = await makeCacheDir();
    const warm = await extractImagesWithCache(countingAdapter([VALID_REPLY]).adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });
    const cold = countingAdapter([]);

    // Act
    const batch = await extractImagesWithCache(cold.adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
      cacheOnly: true,
    });

    // Assert
    expect(cold.calls()).toBe(0);
    expect(batch.hits).toBe(1);
    expect(batch.misses).toBe(0);
    expect(batch.llmCalls).toBe(0);
    expect(batch.extractions).toStrictEqual(warm.extractions);
  });

  it('counts retry calls in llmCalls (misses stay per-image)', async () => {
    // Arrange - first reply is unparseable, the bounded retry then succeeds.
    const cacheDir = await makeCacheDir();
    const { adapter, calls } = countingAdapter(['not json at all', VALID_REPLY]);

    // Act
    const batch = await extractImagesWithCache(adapter, [IMAGE], {
      cacheDir,
      model: 'claude-opus-4-8',
    });

    // Assert
    expect(calls()).toBe(2);
    expect(batch.llmCalls).toBe(2);
    expect(batch.misses).toBe(1);
    expect(batch.extractions).toHaveLength(1);
  });
});
