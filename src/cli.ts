import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CAPTURE_ROOT, LLM_MODEL } from './config.js';
import { evalGolden } from './eval/golden.js';
import { extractImagesWithCache, lookupCachedExtraction } from './eval/extractionCache.js';
import { extractImages, type ScreenshotImage } from './extract/extractImages.js';
import type { ScreenshotExtraction, TripListRow } from './schemas.js';
import type { VisionAdapter, VisionImage } from './llm/adapter.js';
import { AnthropicAdapter } from './llm/anthropic.js';
import { GrokAdapter } from './llm/grok.js';
import { assemble, type AssembledDataset } from './pipeline/assemble.js';
import { reconcile, type ReconcileReport } from './pipeline/reconcile.js';
import { formatCentsToDisplayDollars, formatCentsToDollars } from './money.js';
import { loadDataStore, mergeDataset, saveDataStore } from './store/csv.js';

// The ingest command: screenshots -> extract -> assemble -> reconcile gate ->
// CSVs, with a human-readable report. A failed gate writes nothing (PRD: no
// unverified data ever lands in the golden files).

const IMAGE_MEDIA_TYPES: Readonly<Record<string, VisionImage['mediaType']>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

/** Pick the provider from the model id alone (PRD b2: model is config, never
 * a code dependency): grok-* speaks the xAI API, everything else Anthropic. */
export function createAdapter(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
): VisionAdapter {
  if (model.startsWith('grok')) {
    const apiKey = env.XAI_API_KEY;
    if (apiKey === undefined || apiKey === '') {
      throw new Error(`model "${model}" requires XAI_API_KEY to be set`);
    }
    return new GrokAdapter({ apiKey, model });
  }
  const apiKey = env.ANTHROPIC_API_KEY;
  if (apiKey === undefined || apiKey === '') {
    throw new Error(`model "${model}" requires ANTHROPIC_API_KEY to be set`);
  }
  return new AnthropicAdapter({ apiKey, model });
}

/** Resolve a capture target — a folder OR an individual image file.
 * Absolute paths stay; ./relative resolves against cwd; bare names live
 * under CAPTURE_ROOT (the iCloud UberCaptures folder). */
export function resolveCaptureTarget(input: string): string {
  if (path.isAbsolute(input)) return input;
  if (input.startsWith('.')) return path.resolve(input);
  return path.join(CAPTURE_ROOT, input);
}

async function loadScreenshots(capturesDir: string): Promise<ScreenshotImage[]> {
  const names = (await readdir(capturesDir))
    .filter((name) => path.extname(name).toLowerCase() in IMAGE_MEDIA_TYPES)
    .sort();
  if (names.length === 0) {
    throw new Error(`no screenshots (.png/.jpg) found in ${capturesDir}`);
  }
  return Promise.all(
    names.map(async (name) => ({
      file: name,
      mediaType: IMAGE_MEDIA_TYPES[path.extname(name).toLowerCase()] ?? 'image/png',
      base64Data: (await readFile(path.join(capturesDir, name))).toString('base64'),
    })),
  );
}

interface IngestOutcome {
  screenshotCount: number;
  capturesDir: string;
  dataset: AssembledDataset;
  gate: ReconcileReport;
}

function formatIngestReport(outcome: IngestOutcome): string {
  const { dataset, gate } = outcome;
  const lines = [
    `Extracted ${String(outcome.screenshotCount)} screenshot(s) from ${outcome.capturesDir}.`,
    'Days landed:',
    ...dataset.days.map((day) => {
      const runCount = dataset.runs.filter((run) => run.earningsDate === day.date).length;
      return `  ${day.date} (${day.dayOfWeek}) - ${String(runCount)} run(s), day total $${formatCentsToDollars(day.totalCents)}`;
    }),
    `Week ${dataset.week.weekStart} to ${dataset.week.weekEnd}: $${formatCentsToDollars(dataset.week.totalCents)}.`,
  ];
  if (dataset.warnings.length > 0) {
    lines.push('Warnings:', ...dataset.warnings.map((warning) => `  ${warning.message}`));
  }
  if (gate.ok) {
    lines.push('All reconciliation checksums passed. CSVs updated.');
  } else {
    lines.push(
      'RECONCILE GATE FAILED - nothing was written:',
      ...gate.failures.map((failure) => `  ${failure.message}`),
    );
  }
  return lines.join('\n');
}

export interface IngestOptions {
  capturesDir: string;
  dataDir: string;
  adapter: VisionAdapter;
}

export interface IngestResult {
  ok: boolean;
  report: string;
}

/**
 * The full ingest pipeline. Existing CSVs are loaded and merged (day-level
 * replace) only after the reconcile gate passes; a failing gate returns the
 * failure report without touching the data dir.
 */
export async function ingest(options: IngestOptions): Promise<IngestResult> {
  const images = await loadScreenshots(options.capturesDir);
  const extractions = await extractImages(options.adapter, images);
  const dataset = assemble(extractions);
  const gate = reconcile(dataset.runs, dataset.days, dataset.week);
  if (gate.ok) {
    const existing = await loadDataStore(options.dataDir);
    await saveDataStore(options.dataDir, mergeDataset(existing, dataset));
  }
  return {
    ok: gate.ok,
    report: formatIngestReport({
      screenshotCount: images.length,
      capturesDir: options.capturesDir,
      dataset,
      gate,
    }),
  };
}

const USAGE = [
  'usage: node dist/cli.js ingest <captures-dir> [--data <data-dir>]',
  '       node dist/cli.js eval-golden [captures-dir] [--data <data-dir>] [--cache <cache-dir>]',
  '       node dist/cli.js extract <image-or-folder>... [--cache <cache-dir>]',
  '       node dist/cli.js show-cache [captures-dir] [--cache <cache-dir>]',
].join('\n');

const DEFAULT_EVAL_CAPTURES = 'golden-week';

const KNOWN_COMMANDS = ['ingest', 'eval-golden', 'show-cache', 'extract'] as const;
type KnownCommand = (typeof KNOWN_COMMANDS)[number];

function isKnownCommand(value: string | undefined): value is KnownCommand {
  return KNOWN_COMMANDS.some((known) => known === value);
}

export type ParsedArgs =
  | { command: 'ingest'; capturesDir: string; dataDir: string }
  | { command: 'eval-golden'; capturesDir: string; dataDir: string; cacheDir: string }
  | { command: 'show-cache'; capturesDir: string; cacheDir: string }
  | { command: 'extract'; targets: readonly string[]; cacheDir: string };

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (!isKnownCommand(command)) {
    throw new Error(USAGE);
  }
  const positional: string[] = [];
  let dataDir = path.resolve('data');
  let cacheDir = path.resolve('.cache/extractions');
  let sawCacheFlag = false;
  let sawDataFlag = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--data' || arg === '--cache') {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(USAGE);
      if (arg === '--data') {
        dataDir = path.resolve(value);
        sawDataFlag = true;
      } else {
        cacheDir = path.resolve(value);
        sawCacheFlag = true;
      }
      index += 1;
    } else if (arg !== undefined && arg.startsWith('--')) {
      throw new Error(USAGE);
    } else if (arg !== undefined) {
      positional.push(arg);
    }
  }
  const [capturesArg] = positional;
  if (command === 'extract') {
    if (positional.length === 0 || sawDataFlag) throw new Error(USAGE);
    return { command, targets: positional.map(resolveCaptureTarget), cacheDir };
  }
  if (command === 'ingest') {
    if (capturesArg === undefined || positional.length !== 1 || sawCacheFlag) {
      throw new Error(USAGE);
    }
    return { command, capturesDir: resolveCaptureTarget(capturesArg), dataDir };
  }
  if (positional.length > 1) {
    throw new Error(USAGE);
  }
  const capturesDir = resolveCaptureTarget(capturesArg ?? DEFAULT_EVAL_CAPTURES);
  if (command === 'show-cache') {
    if (sawDataFlag) throw new Error(USAGE);
    return { command, capturesDir, cacheDir };
  }
  return { command, capturesDir, dataDir, cacheDir };
}

function formatTripListRow(row: TripListRow): string {
  const header = row.dayLabel === undefined ? '' : ` {header: ${row.dayLabel}}`;
  if (row.rowKind === 'other_earnings') {
    return `    ${row.timeLabel}  OTHER: ${row.label} $${formatCentsToDisplayDollars(row.amountCents)}${header}`;
  }
  const duration = `${String(Math.floor(row.durationSec / 60))}m${String(row.durationSec % 60).padStart(2, '0')}s`;
  return (
    `    ${row.timeLabel}  ${row.merchant} | ${row.type} | ${row.status} | ${duration} | ` +
    `${String(row.miles)} mi | total $${formatCentsToDisplayDollars(row.totalCents)} tip $${formatCentsToDisplayDollars(row.tipCents)} | ` +
    `-> ${row.dropoffArea}${header}`
  );
}

function formatExtractionEntry(file: string, extraction: ScreenshotExtraction): string[] {
  if (extraction.screenType === 'daily_summary') {
    return [
      `${file}: DAILY ${extraction.date} — total $${formatCentsToDisplayDollars(extraction.totalCents)}, ` +
        `net $${formatCentsToDisplayDollars(extraction.netFareCents)}, ` +
        `other $${formatCentsToDisplayDollars(extraction.otherEarningsCents)}, ` +
        `tip $${formatCentsToDisplayDollars(extraction.tipCents)}, online ${String(extraction.onlineMin)}m, ` +
        `active ${String(extraction.activeMin)}m, trips ${String(extraction.uberTripCount)}`,
    ];
  }
  if (extraction.screenType === 'weekly_summary') {
    return [
      `${file}: WEEKLY ${extraction.weekStart}..${extraction.weekEnd} — ` +
        `total $${formatCentsToDisplayDollars(extraction.totalCents)}, ` +
        `net $${formatCentsToDisplayDollars(extraction.netFareCents)}, ` +
        `other $${formatCentsToDisplayDollars(extraction.otherEarningsCents)}, ` +
        `tip $${formatCentsToDisplayDollars(extraction.tipCents)}, ` +
        `trips ${String(extraction.uberTripCount)}, points ${String(extraction.points)}`,
    ];
  }
  const range = extraction.rangeLabel === undefined ? '' : ` [range ${extraction.rangeLabel}]`;
  return [
    `${file}: TRIP LIST${range} — ${String(extraction.rows.length)} row(s)`,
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

/** List every capture's cached, validated extraction — the driver's window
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

/** Run image extraction on explicit images/folders THROUGH the eval cache
 * (misses paid, hits free), then report the same per-file mapping show-cache
 * prints. The run-then-inspect loop for debugging the pipeline's least
 * deterministic step against chosen screenshots. */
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
      throw new Error(`no extraction returned for ${image.file} — batch desync`);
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

async function main(argv: readonly string[]): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.command === 'show-cache') {
      const result = await showCache({
        capturesDir: args.capturesDir,
        cacheDir: args.cacheDir,
        model: LLM_MODEL,
      });
      console.log(result.report);
      return 0;
    }
    const adapter = createAdapter(LLM_MODEL, process.env);
    switch (args.command) {
      case 'extract': {
        const result = await extractAndShow({
          targets: args.targets,
          cacheDir: args.cacheDir,
          adapter,
          model: LLM_MODEL,
        });
        console.log(result.report);
        return 0;
      }
      case 'ingest': {
        const result = await ingest({
          capturesDir: args.capturesDir,
          dataDir: args.dataDir,
          adapter,
        });
        console.log(result.report);
        return result.ok ? 0 : 1;
      }
      case 'eval-golden': {
        const images = await loadScreenshots(args.capturesDir);
        const result = await evalGolden({
          images,
          dataDir: args.dataDir,
          cacheDir: args.cacheDir,
          adapter,
          model: LLM_MODEL,
        });
        console.log(result.report);
        return result.pass ? 0 : 1;
      }
      default: {
        const unreachable: never = args;
        throw new Error(`unhandled command: ${JSON.stringify(unreachable)}`);
      }
    }
  } catch (error: unknown) {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return 1;
  }
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  process.exitCode = await main(process.argv.slice(2));
}
