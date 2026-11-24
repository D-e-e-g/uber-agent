import path from 'node:path';
import { type ScreenshotImage } from '../extract/extractImages.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { formatCentsToDisplayDollars } from '../money.js';
import { isSameOrInside } from '../paths.js';
import { assemble, sourceExtractions } from '../pipeline/assemble.js';
import { reconcile } from '../pipeline/reconcile.js';
import type { DaySummary, Run, WeekSummary } from '../schemas.js';
import { loadDataStore, type DataStore } from '../store/csv.js';
import { loadWeather, WEATHER_FILE } from '../store/weather.js';
import type { WeatherHour } from '../weather/schema.js';
import { extractImagesWithCache, formatCacheStats } from '../extract/extractionCache.js';
import {
  compareWeather,
  formatWeatherGaps,
  formatWeatherSummary,
  type WeatherComparison,
} from './goldenWeather.js';

// The M2 exit gate: run the full pipeline on the golden-week screenshots and
// grade every produced field against the hand-verified CSVs. duration_min is
// compared with ±1 tolerance (known rounding noise, PRD risk table); every
// other field must match exactly. M3 adds its exit test on top: every
// assembled run joins the committed golden weather (goldenWeather.ts). The
// eval never writes to the data dir.

export type ComparedEntity = 'run' | 'day' | 'week';

export interface FieldMismatch {
  entity: ComparedEntity;
  key: string;
  field: string;
  expected: string;
  actual: string;
}

export interface GoldenComparison {
  pass: boolean;
  /** Denominator: every field of every golden row (missing rows included). */
  fieldsCompared: number;
  fieldsMatched: number;
  mismatches: FieldMismatch[];
  /** Golden rows the pipeline output never produced, as "entity key" labels. */
  missing: string[];
  /** Output rows the golden data never had, as "entity key" labels. */
  extra: string[];
}

/** The golden CSVs as loaded from disk (store shape, weeks plural). */
export interface GoldenStore {
  runs: readonly Run[];
  days: readonly DaySummary[];
  weeks: readonly WeekSummary[];
}

/** The pipeline's assembled output (assemble.ts shape, one week). */
export interface EvalDataset {
  runs: readonly Run[];
  days: readonly DaySummary[];
  week: WeekSummary;
}

const DURATION_TOLERANCE_MIN = 1;

/** One graded field: CSV column name, display form, and (optionally) a
 * non-exact match rule. Default rule: display strings must be identical. */
interface FieldSpec<T> {
  field: string;
  display: (item: T) => string;
  matches?: (golden: T, actual: T) => boolean;
}

function dollars(cents: number): string {
  return `$${formatCentsToDisplayDollars(cents)}`;
}

const RUN_FIELDS: readonly FieldSpec<Run>[] = [
  {
    field: 'duration_min',
    display: (run) => String(run.durationMin),
    matches: (golden, actual) =>
      Math.abs(golden.durationMin - actual.durationMin) <= DURATION_TOLERANCE_MIN,
  },
  { field: 'miles', display: (run) => String(run.miles) },
  { field: 'total', display: (run) => dollars(run.totalCents) },
  { field: 'tip', display: (run) => dollars(run.tipCents) },
  { field: 'toll', display: (run) => dollars(run.tollCents) },
  { field: 'type', display: (run) => run.type },
  { field: 'status', display: (run) => run.status },
  { field: 'dropoff_area', display: (run) => run.dropoffArea },
];

const DAY_FIELDS: readonly FieldSpec<DaySummary>[] = [
  { field: 'day_of_week', display: (day) => day.dayOfWeek },
  { field: 'online_min', display: (day) => String(day.onlineMin ?? '') },
  { field: 'active_min', display: (day) => String(day.activeMin ?? '') },
  { field: 'uber_trip_count', display: (day) => String(day.uberTripCount) },
  { field: 'completed_runs', display: (day) => String(day.completedRuns) },
  { field: 'net_fare', display: (day) => dollars(day.netFareCents) },
  { field: 'other_earnings', display: (day) => dollars(day.otherEarningsCents) },
  { field: 'tip', display: (day) => dollars(day.tipCents) },
  { field: 'total', display: (day) => dollars(day.totalCents) },
];

const WEEK_FIELDS: readonly FieldSpec<WeekSummary>[] = [
  { field: 'week_end', display: (week) => week.weekEnd },
  { field: 'online_min', display: (week) => String(week.onlineMin ?? '') },
  { field: 'active_min', display: (week) => String(week.activeMin ?? '') },
  { field: 'uber_trip_count', display: (week) => String(week.uberTripCount) },
  { field: 'net_fare', display: (week) => dollars(week.netFareCents) },
  { field: 'other_earnings', display: (week) => dollars(week.otherEarningsCents) },
  { field: 'tip', display: (week) => dollars(week.tipCents) },
  { field: 'total', display: (week) => dollars(week.totalCents) },
  { field: 'points', display: (week) => String(week.points) },
];

function runKey(run: Run): string {
  return `${run.earningsDate} ${run.startTime} ${run.merchant}`;
}

interface EntityComparison {
  fieldsCompared: number;
  fieldsMatched: number;
  mismatches: FieldMismatch[];
  missing: string[];
  extra: string[];
}

/** Index rows by key, disambiguating repeats as "key (#2)", "key (#3)"…
 * Duplicate keys are real (two same-minute, same-merchant $0 cancels), and a
 * plain Map would collapse the twins - grading both golden rows against one
 * actual row and hiding its lost twin, a silent false PASS on the exit gate.
 * Occurrence-indexed keys keep every pairing one-to-one. */
function indexByKey<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T> {
  const occurrences = new Map<string, number>();
  const byKey = new Map<string, T>();
  for (const item of items) {
    const base = keyOf(item);
    const seen = occurrences.get(base) ?? 0;
    occurrences.set(base, seen + 1);
    byKey.set(seen === 0 ? base : `${base} (#${String(seen + 1)})`, item);
  }
  return byKey;
}

/** Grade one entity kind: pair golden and actual rows one-to-one by key,
 * compare every field of every paired row, and account whole missing rows
 * as unmatched. */
function compareEntities<T>(
  entity: ComparedEntity,
  golden: readonly T[],
  actual: readonly T[],
  keyOf: (item: T) => string,
  fields: readonly FieldSpec<T>[],
): EntityComparison {
  const goldenByKey = indexByKey(golden, keyOf);
  const actualByKey = indexByKey(actual, keyOf);
  const mismatches: FieldMismatch[] = [];
  const missing: string[] = [];
  let fieldsMatched = 0;

  for (const [key, goldenItem] of goldenByKey) {
    const actualItem = actualByKey.get(key);
    if (actualItem === undefined) {
      missing.push(`${entity} ${key}`);
      continue;
    }
    for (const spec of fields) {
      const expected = spec.display(goldenItem);
      const actualValue = spec.display(actualItem);
      const isMatch = spec.matches?.(goldenItem, actualItem) ?? expected === actualValue;
      if (isMatch) {
        fieldsMatched += 1;
      } else {
        mismatches.push({ entity, key, field: spec.field, expected, actual: actualValue });
      }
    }
  }

  const extra = [...actualByKey.keys()]
    .filter((key) => !goldenByKey.has(key))
    .map((key) => `${entity} ${key}`);

  return {
    fieldsCompared: golden.length * fields.length,
    fieldsMatched,
    mismatches,
    missing,
    extra,
  };
}

/** Grade the pipeline's assembled dataset against the golden CSVs. */
export function compareDataset(golden: GoldenStore, actual: EvalDataset): GoldenComparison {
  const parts = [
    compareEntities('run', golden.runs, actual.runs, runKey, RUN_FIELDS),
    compareEntities('day', golden.days, actual.days, (day) => day.date, DAY_FIELDS),
    compareEntities('week', golden.weeks, [actual.week], (week) => week.weekStart, WEEK_FIELDS),
  ];
  const mismatches = parts.flatMap((part) => part.mismatches);
  const missing = parts.flatMap((part) => part.missing);
  const extra = parts.flatMap((part) => part.extra);
  return {
    pass: mismatches.length === 0 && missing.length === 0 && extra.length === 0,
    fieldsCompared: parts.reduce((sum, part) => sum + part.fieldsCompared, 0),
    fieldsMatched: parts.reduce((sum, part) => sum + part.fieldsMatched, 0),
    mismatches,
    missing,
    extra,
  };
}

export interface GoldenReportInputs {
  model: string;
  screenshotCount: number;
  cacheHits: number;
  cacheMisses: number;
  llmCalls: number;
  /** Total rows the extractor dropped as clipped (NOT_IN_FRAME) this run. */
  clippedRowCount: number;
  gateOk: boolean;
  comparison: GoldenComparison;
  weather: WeatherComparison;
}

/** Human-readable eval report: score, provenance (model, cache, retries),
 * the weather join, and every graded difference by name. */
export function formatGoldenReport(inputs: GoldenReportInputs): string {
  const { comparison, weather } = inputs;
  const cacheStats = formatCacheStats({
    hits: inputs.cacheHits,
    misses: inputs.cacheMisses,
    llmCalls: inputs.llmCalls,
  });
  const accuracy =
    comparison.fieldsCompared === 0
      ? '100.0'
      : ((100 * comparison.fieldsMatched) / comparison.fieldsCompared).toFixed(1);
  const pass = comparison.pass && inputs.gateOk && weather.pass;

  const lines = [
    `Golden eval - model ${inputs.model}`,
    `Screenshots: ${String(inputs.screenshotCount)} ${cacheStats}`,
    `Clipped rows dropped: ${String(inputs.clippedRowCount)}`,
    `Reconcile gate: ${inputs.gateOk ? 'PASS' : 'FAIL'}`,
    `Field accuracy: ${accuracy}% (${String(comparison.fieldsMatched)}/${String(comparison.fieldsCompared)} fields)`,
    formatWeatherSummary(weather),
  ];
  if (comparison.mismatches.length > 0) {
    lines.push(
      'Mismatches:',
      ...comparison.mismatches.map(
        (mismatch) =>
          `  ${mismatch.entity} ${mismatch.key}: ${mismatch.field} expected ${mismatch.expected}, got ${mismatch.actual}`,
      ),
    );
  }
  if (comparison.missing.length > 0) {
    lines.push('Missing from output:', ...comparison.missing.map((item) => `  ${item}`));
  }
  if (comparison.extra.length > 0) {
    lines.push('Extra in output:', ...comparison.extra.map((item) => `  ${item}`));
  }
  lines.push(...formatWeatherGaps(weather));
  lines.push(
    pass
      ? `VERDICT: PASS - 100% end-to-end match (model ${inputs.model})`
      : 'VERDICT: FAIL - fix the extraction/prompt (or re-shoot) and re-run',
  );
  return lines.join('\n');
}

export interface EvalGoldenOptions {
  images: readonly ScreenshotImage[];
  /** Directory of the golden CSVs (read-only ground truth; never written). */
  dataDir: string;
  cacheDir: string;
  adapter: LlmAdapter;
  model: string;
  /** Refuse any cache miss instead of calling the LLM (CI's keyless mode). */
  cacheOnly?: boolean;
}

export interface EvalGoldenResult {
  pass: boolean;
  report: string;
}

interface GoldenGroundTruth {
  golden: DataStore;
  weatherHours: WeatherHour[];
}

/** Both halves of the ground truth, each refused by name when absent - and
 * refused BEFORE any extraction, so a misconfigured golden dir never spends
 * an LLM call or a cache read. */
async function loadGoldenGroundTruth(dataDir: string): Promise<GoldenGroundTruth> {
  const golden = await loadDataStore(dataDir);
  if (golden.runs.length === 0 && golden.days.length === 0 && golden.weeks.length === 0) {
    throw new Error(
      `no golden data in ${dataDir} - runs.csv/days.csv/weeks.csv are missing or empty`,
    );
  }
  const weatherHours = await loadWeather(dataDir);
  if (weatherHours.length === 0) {
    throw new Error(
      `no golden weather in ${path.join(dataDir, WEATHER_FILE)} - fetch it once with fetch-weather --data ${dataDir} over the golden range`,
    );
  }
  return { golden, weatherHours };
}

/**
 * The full golden eval: extract (cache-aware) → assemble → reconcile →
 * compare against the golden CSVs → join the golden weather → verdict.
 * Read-only by design: the eval proves the pipeline can reproduce the golden
 * data, it never touches it. A golden dir without weather refuses up front:
 * the weather join is part of the verdict, so it can never silently skip.
 */
export async function evalGolden(options: EvalGoldenOptions): Promise<EvalGoldenResult> {
  const dataRoot = path.resolve(options.dataDir);
  const cacheRoot = path.resolve(options.cacheDir);
  if (isSameOrInside(cacheRoot, dataRoot)) {
    throw new Error(
      `cache dir ${cacheRoot} is inside the golden data dir ${dataRoot}, which is read-only ground truth - pick a cache dir outside it`,
    );
  }

  const { golden, weatherHours } = await loadGoldenGroundTruth(options.dataDir);

  const batch = await extractImagesWithCache(options.adapter, options.images, {
    cacheDir: options.cacheDir,
    model: options.model,
    cacheOnly: options.cacheOnly,
  });
  const dataset = assemble(sourceExtractions(options.images, batch.extractions));
  const gate = reconcile(dataset.runs, dataset.days, dataset.week);
  const comparison = compareDataset(golden, dataset);
  const weather = compareWeather(dataset.runs, dataset.days, weatherHours);
  const clippedRowCount = batch.extractions.reduce(
    (total, extraction) =>
      extraction.screenType === 'trip_list' ? total + extraction.clippedRowCount : total,
    0,
  );

  return {
    pass: comparison.pass && gate.ok && weather.pass,
    report: formatGoldenReport({
      model: options.model,
      screenshotCount: options.images.length,
      cacheHits: batch.hits,
      cacheMisses: batch.misses,
      llmCalls: batch.llmCalls,
      clippedRowCount,
      gateOk: gate.ok,
      comparison,
      weather,
    }),
  };
}
