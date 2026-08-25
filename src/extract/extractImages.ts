import type { AdapterMessage, VisionAdapter, VisionImage } from '../llm/adapter.js';
import {
  NOT_IN_FRAME_PATTERN,
  ScreenshotExtractionSchema,
  type ScreenshotExtraction,
} from '../schemas.js';
import { EXTRACTION_SYSTEM_PROMPT, EXTRACTION_USER_PROMPT, buildRetryFeedback } from './prompts.js';

/** One screenshot to extract: the image payload plus its file name, which is
 * only used to make failures traceable back to the capture. */
export interface ScreenshotImage extends VisionImage {
  file: string;
}

export interface ExtractOptions {
  maxAttempts?: number;
}

export const MAX_EXTRACTION_ATTEMPTS = 3;

/** Raised when one screenshot still fails validation after every attempt.
 * The whole batch stops: a screenshot the model cannot read cleanly must be
 * re-shot, not guessed around - reconciliation depends on complete data. */
export class ExtractionError extends Error {
  readonly file: string;
  readonly attempts: number;
  readonly problems: readonly string[];

  constructor(file: string, attempts: number, problems: readonly string[]) {
    super(
      `extraction failed for ${file} after ${String(attempts)} attempts: ${problems.join('; ')}`,
    );
    this.name = 'ExtractionError';
    this.file = file;
    this.attempts = attempts;
    this.problems = problems;
  }
}

/** Models often wrap JSON in a markdown fence despite instructions. */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return fenced?.[1] ?? trimmed;
}

function rowCarriesSentinel(row: unknown): boolean {
  if (row === null || typeof row !== 'object') return false;
  return Object.values(row).some(
    (value) => typeof value === 'string' && NOT_IN_FRAME_PATTERN.test(value),
  );
}

/** A row the model marked NOT_IN_FRAME is a clipped duplicate: the overlap
 * rule guarantees a neighboring frame shows it in full, so the marked row is
 * dropped BEFORE validation (the sentinel may sit in a numeric field) and the
 * rest of the frame survives. Runs on the raw candidate, trusting nothing.
 * Safety net for a wrongly dropped row: money-bearing rows resurface as a
 * reconcile refusal (the day stops summing); a $0 cancel row has no sum to
 * break - its drop is counted into clippedRowCount, which assemble surfaces
 * as a per-file warning (I5). */
function dropClippedRows(candidate: unknown): unknown {
  if (candidate === null || typeof candidate !== 'object') return candidate;
  const { screenType, rows } = candidate as { screenType?: unknown; rows?: unknown };
  if (screenType !== 'trip_list' || !Array.isArray(rows)) return candidate;
  const surviving = rows.filter((row) => !rowCarriesSentinel(row));
  // clippedRowCount is extractor-owned: computed from the actual filter and
  // written over anything the raw reply claimed, so the count downstream
  // reports can be trusted (I5 clip accounting).
  return { ...candidate, rows: surviving, clippedRowCount: rows.length - surviving.length };
}

type ParseAttempt = { ok: true; value: ScreenshotExtraction } | { ok: false; problems: string[] };

function parseAttempt(raw: string): ParseAttempt {
  let candidate: unknown;
  try {
    candidate = JSON.parse(stripCodeFence(raw));
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, problems: [`response was not valid JSON: ${detail}`] };
  }
  const parsed = ScreenshotExtractionSchema.safeParse(dropClippedRows(candidate));
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }
  return {
    ok: false,
    problems: parsed.error.issues.map((issue) => {
      const path = issue.path.map(String).join('.');
      return path === '' ? issue.message : `${path}: ${issue.message}`;
    }),
  };
}

async function extractOne(
  adapter: VisionAdapter,
  image: ScreenshotImage,
  maxAttempts: number,
): Promise<ScreenshotExtraction> {
  let messages: readonly AdapterMessage[] = [
    {
      role: 'user',
      text: EXTRACTION_USER_PROMPT,
      images: [{ mediaType: image.mediaType, base64Data: image.base64Data }],
    },
  ];
  let lastProblems: readonly string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const reply = await adapter.complete(EXTRACTION_SYSTEM_PROMPT, messages);
    const result = parseAttempt(reply);
    if (result.ok) {
      return result.value;
    }
    lastProblems = result.problems;
    messages = [
      ...messages,
      { role: 'assistant', text: reply },
      { role: 'user', text: buildRetryFeedback(result.problems) },
    ];
  }

  throw new ExtractionError(image.file, maxAttempts, lastProblems);
}

/** Extract every screenshot sequentially (one fresh conversation each);
 * parse -> zod validate -> bounded retry feeding field errors back. */
export async function extractImages(
  adapter: VisionAdapter,
  images: readonly ScreenshotImage[],
  options?: ExtractOptions,
): Promise<ScreenshotExtraction[]> {
  const maxAttempts = options?.maxAttempts ?? MAX_EXTRACTION_ATTEMPTS;
  const results: ScreenshotExtraction[] = [];
  for (const image of images) {
    results.push(await extractOne(adapter, image, maxAttempts));
  }
  return results;
}
