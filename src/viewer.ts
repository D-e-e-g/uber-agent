import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { IMAGE_MEDIA_TYPES, loadScreenshots } from './captures.js';
import { extractImagesWithCache, lookupCachedExtraction } from './extract/extractionCache.js';
import type { ScreenshotImage } from './extract/extractImages.js';
import type { VisionAdapter } from './llm/adapter.js';
import { formatCentsToDisplayDollars } from './money.js';
import type { ScreenshotExtraction, TripListRow } from './schemas.js';

// The viewer commands: the driver's window into extraction output - the
// pipeline's least deterministic step. show-cache displays what is already
// saved (read-only, no API key); extract runs chosen images/folders through
// the extraction cache and shows the same per-file mapping.

function formatTripListRow(row: TripListRow): string {
  const header = row.dayLabel === undefined ? '' : ` {header: ${row.dayLabel}}`;
  if (row.rowKind === 'other_earnings') {
    return `    ${row.timeLabel}  OTHER: ${row.label} $${formatCentsToDisplayDollars(row.amountCents)}${header}`;
  }
  const duration = `${String(Math.floor(row.durationSec / 60))}m${String(row.durationSec % 60).padStart(2, '0')}s`;
  // The toll segment mirrors the app: it appears only when a toll exists.
  const toll = row.tollCents > 0 ? ` toll $${formatCentsToDisplayDollars(row.tollCents)}` : '';
  return (
    `    ${row.timeLabel}  ${row.merchant} | ${row.type} | ${row.status} | ${duration} | ` +
    `${String(row.miles)} mi | total $${formatCentsToDisplayDollars(row.totalCents)}${toll} tip $${formatCentsToDisplayDollars(row.tipCents)} | ` +
    `-> ${row.dropoffArea}${header}`
  );
}

function formatExtractionEntry(file: string, extraction: ScreenshotExtraction): string[] {
  if (extraction.screenType === 'daily_summary') {
    return [
      `${file}: DAILY ${extraction.date} - total $${formatCentsToDisplayDollars(extraction.totalCents)}, ` +
        `net $${formatCentsToDisplayDollars(extraction.netFareCents)}, ` +
        `other $${formatCentsToDisplayDollars(extraction.otherEarningsCents)}, ` +
        `tip $${formatCentsToDisplayDollars(extraction.tipCents)}, online ${String(extraction.onlineMin)}m, ` +
        `active ${String(extraction.activeMin)}m, trips ${String(extraction.uberTripCount)}`,
    ];
  }
  if (extraction.screenType === 'weekly_summary') {
    return [
      `${file}: WEEKLY ${extraction.weekStart}..${extraction.weekEnd} - ` +
        `total $${formatCentsToDisplayDollars(extraction.totalCents)}, ` +
        `net $${formatCentsToDisplayDollars(extraction.netFareCents)}, ` +
        `other $${formatCentsToDisplayDollars(extraction.otherEarningsCents)}, ` +
        `tip $${formatCentsToDisplayDollars(extraction.tipCents)}, ` +
        `trips ${String(extraction.uberTripCount)}, points ${String(extraction.points)}`,
    ];
  }
  const range = extraction.rangeLabel === undefined ? '' : ` [range ${extraction.rangeLabel}]`;
  // The clipped segment appears only when rows were dropped, so "3 row(s)"
  // never silently means "3 visible of 5" on the driver's debug surface.
  const clipped =
    extraction.clippedRowCount > 0 ? `, ${String(extraction.clippedRowCount)} clipped dropped` : '';
  return [
    `${file}: TRIP LIST${range} - ${String(extraction.rows.length)} row(s)${clipped}`,
    ...extraction.rows.map(formatTripListRow),
  ];
}

export interface ShowCacheOptions {
  capturesDir: string;
  cacheDir: string;
  model: string;
}

export interface ShowCacheResult {
  report: string;
  cachedCount: number;
  totalCount: number;
}

/** List every capture's cached, validated extraction - the driver's window
 * into the pipeline's least deterministic step. Read-only: zero LLM calls,
 * no API key; a file not extracted under the current model + prompts is
 * stated as such, never guessed at. */
export async function showCache(options: ShowCacheOptions): Promise<ShowCacheResult> {
  const images = await loadScreenshots(options.capturesDir);
  const entries = await Promise.all(
    images.map(async (image) => ({
      image,
      extraction: await lookupCachedExtraction(image, {
        cacheDir: options.cacheDir,
        model: options.model,
      }),
    })),
  );
  const lines: string[] = [];
  let cachedCount = 0;
  for (const { image, extraction } of entries) {
    if (extraction === null) {
      lines.push(`${image.file}: (no cache entry under model ${options.model} + current prompt)`);
      continue;
    }
    cachedCount += 1;
    lines.push(...formatExtractionEntry(image.file, extraction));
  }
  lines.push(`${String(cachedCount)}/${String(images.length)} files have cache entries.`);
  return { report: lines.join('\n'), cachedCount, totalCount: images.length };
}

export interface ExtractAndShowOptions {
  targets: readonly string[];
  cacheDir: string;
  adapter: VisionAdapter;
  model: string;
}

export interface ExtractAndShowResult {
  report: string;
  hits: number;
  misses: number;
  llmCalls: number;
}

/** Run image extraction on explicit images/folders THROUGH the extraction
 * cache (misses paid, hits free), then report the same per-file mapping
 * show-cache prints. The run-then-inspect loop for debugging the pipeline's
 * least deterministic step against chosen screenshots. */
export async function extractAndShow(
  options: ExtractAndShowOptions,
): Promise<ExtractAndShowResult> {
  const perTarget = await Promise.all(
    options.targets.map(async (target): Promise<ScreenshotImage[]> => {
      const stats = await stat(target);
      if (stats.isDirectory()) {
        return loadScreenshots(target);
      }
      const mediaType = IMAGE_MEDIA_TYPES[path.extname(target).toLowerCase()];
      if (mediaType === undefined) {
        throw new Error(`not an image (.png/.jpg) or folder: ${target}`);
      }
      return [
        {
          file: path.basename(target),
          mediaType,
          base64Data: (await readFile(target)).toString('base64'),
        },
      ];
    }),
  );
  const images = perTarget.flat();
  const batch = await extractImagesWithCache(options.adapter, images, {
    cacheDir: options.cacheDir,
    model: options.model,
  });
  const lines: string[] = [];
  images.forEach((image, index) => {
    const extraction = batch.extractions[index];
    if (extraction === undefined) {
      throw new Error(`no extraction returned for ${image.file} - batch desync`);
    }
    lines.push(...formatExtractionEntry(image.file, extraction));
  });
  lines.push(
    `${String(images.length)} file(s): ${String(batch.misses)} freshly extracted ` +
      `(${String(batch.llmCalls)} LLM call(s)), ${String(batch.hits)} served from cache.`,
  );
  return {
    report: lines.join('\n'),
    hits: batch.hits,
    misses: batch.misses,
    llmCalls: batch.llmCalls,
  };
}
