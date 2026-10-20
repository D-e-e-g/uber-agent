import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extractImages, type ScreenshotImage } from './extractImages.js';
import { EXTRACTION_SYSTEM_PROMPT, EXTRACTION_USER_PROMPT } from './prompts.js';
import { textOnlyAdapter, type AdapterMessage, type LlmAdapter } from '../llm/adapter.js';
import { ScreenshotExtractionSchema, type ScreenshotExtraction } from '../schemas.js';

// Disk cache of validated extractions shared by ingest, extract, show-cache,
// and eval-golden: a repeated run only pays the LLM for images not yet
// extracted under this exact model + prompts. The key hashes model + both
// prompts + image bytes: any prompt iteration or model swap invalidates
// every entry by construction.

export interface ExtractionCacheOptions {
  cacheDir: string;
  model: string;
  /** Refuse any miss instead of calling the LLM (CI's keyless golden eval):
   * the cache key hashes model + prompts + image bytes, so a miss means one
   * of those changed and the committed cache must be regenerated. */
  cacheOnly?: boolean;
}

export interface CachedExtractionBatch {
  extractions: ScreenshotExtraction[];
  hits: number;
  misses: number;
  /** Raw adapter calls this run, retries included (0 on a full cache serve). */
  llmCalls: number;
}

/** One vocabulary for every report that shows batch cache economics (ingest
 * and eval-golden both interpolate this): hand-mirrored copies drifted once
 * already, so the fragment and its retries arithmetic live here, beside the
 * batch type they describe. llmCalls >= misses on every reachable report
 * path (a miss makes at least one call; an unextractable image throws before
 * any report is built) - the clamp is purely defensive. */
export function formatCacheStats(
  batch: Pick<CachedExtractionBatch, 'hits' | 'misses' | 'llmCalls'>,
): string {
  const retries = Math.max(0, batch.llmCalls - batch.misses);
  return (
    `(cache hits ${String(batch.hits)}, misses ${String(batch.misses)}) - ` +
    `LLM calls ${String(batch.llmCalls)} (${String(retries)} retries)`
  );
}

/** Single owner of the key-to-path mapping: read and write must never diverge. */
function cacheFilePath(options: ExtractionCacheOptions, image: ScreenshotImage): string {
  return path.join(options.cacheDir, `${cacheKey(options.model, image)}.json`);
}

function cacheKey(model: string, image: ScreenshotImage): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        model,
        systemPrompt: EXTRACTION_SYSTEM_PROMPT,
        userPrompt: EXTRACTION_USER_PROMPT,
        mediaType: image.mediaType,
        base64Data: image.base64Data,
      }),
    )
    .digest('hex');
}

/** A readable entry must parse as JSON AND satisfy the extraction schema;
 * anything less is treated as a miss so a corrupted file heals itself. */
async function readCachedExtraction(filePath: string): Promise<ScreenshotExtraction | null> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  let candidate: unknown;
  try {
    candidate = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = ScreenshotExtractionSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Read-only cache probe: the stored extraction for this image under this
 * exact model + prompts, or null. Never calls the LLM - this is what lets
 * the driver inspect extraction output without paying or trusting. */
export async function lookupCachedExtraction(
  image: ScreenshotImage,
  options: ExtractionCacheOptions,
): Promise<ScreenshotExtraction | null> {
  return readCachedExtraction(cacheFilePath(options, image));
}

/** extractImages with a per-image disk cache. Same sequential order and same
 * failure behavior as the uncached path (an unextractable image still throws). */
export async function extractImagesWithCache(
  adapter: LlmAdapter,
  images: readonly ScreenshotImage[],
  options: ExtractionCacheOptions,
): Promise<CachedExtractionBatch> {
  let llmCalls = 0;
  const countingAdapter: LlmAdapter = textOnlyAdapter(
    (system: string, messages: readonly AdapterMessage[]) => {
      llmCalls += 1;
      return adapter.complete(system, messages);
    },
  );

  await mkdir(options.cacheDir, { recursive: true });
  const extractions: ScreenshotExtraction[] = [];
  let hits = 0;
  let misses = 0;
  for (const image of images) {
    const filePath = cacheFilePath(options, image);
    const cached = await readCachedExtraction(filePath);
    if (cached !== null) {
      hits += 1;
      extractions.push(cached);
      continue;
    }
    if (options.cacheOnly === true) {
      throw new Error(
        `cache miss for ${image.file} (model ${options.model}) - extraction prompt or ` +
          'fixtures changed - regenerate the golden cache locally (run eval-golden with ' +
          'an API key) and commit the new cache entries',
      );
    }
    misses += 1;
    const [extraction] = await extractImages(countingAdapter, [image]);
    if (extraction === undefined) {
      throw new Error(`extraction produced no result for ${image.file}`);
    }
    await writeFile(filePath, JSON.stringify(extraction, null, 2) + '\n', 'utf8');
    extractions.push(extraction);
  }
  return { extractions, hits, misses, llmCalls };
}
