import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runChatCommand, type DataDirArg } from './agent/chatCommand.js';
import { runCapabilityCommand } from './eval/capabilityCommand.js';
import {
  DEFAULT_QUESTION_SET,
  isQuestionSetName,
  QUESTION_SET_NAMES,
  questionSetOf,
  type QuestionSetName,
} from './eval/questionSets.js';
import { pinReferences } from './eval/pinReferences.js';
import { tallyVerdictsCommand } from './eval/verdictsCommand.js';
import { loadScreenshots, resolveCaptureTarget } from './captures.js';
import {
  GOLDEN_CACHE_DIR,
  GOLDEN_CAPTURES_DIR,
  GOLDEN_DATA_DIR,
  GOLDEN_WEB_DATA_DIR,
  LIVE_CACHE_DIR,
  LLM_MODEL,
} from './config.js';
import { assertOutsideGoldenDir, isSameOrInside } from './paths.js';
import { extractImagesWithCache, formatCacheStats } from './extract/extractionCache.js';
import { evalGolden } from './eval/golden.js';
import { textOnlyAdapter, type LlmAdapter } from './llm/adapter.js';
import { createAdapter } from './llm/createAdapter.js';
import { assemble, sourceExtractions, type AssembledDataset } from './pipeline/assemble.js';
import { reconcile, type ReconcileReport } from './pipeline/reconcile.js';
import { formatCentsToDisplayDollars } from './money.js';
import { describeStoreTarget, loadDataStore, mergeDataset, saveDataStore } from './store/csv.js';
import { parseWholeNumber } from './store/csvFormat.js';
import { extractAndShow, showCache } from './viewer.js';
import { describeZodIssues } from './schemas.js';
import { DayMinutesRowSchema } from './store/minutes.js';
import { fetchWeather, type WeatherDateRange } from './weather/fetchWeather.js';
import { createBridgeRunner, createEarningsRpc, readPageUrl } from './web/bridge.js';
import { captureWeek, weekOfMonday } from './web/captureWeek.js';
import { ingestWeb } from './web/ingestWeb.js';
import { errorMessageOf } from './errors.js';
import { weeklyBriefCommand } from './summary/briefCommand.js';
import { weeklySummaryCommand } from './summary/summaryCommand.js';
import { setDayMinutes } from './web/setDayMinutes.js';

// Command-line surface: argument parsing and dispatch.
// The ingest pipeline lives here too (screenshots -> extract -> assemble ->
// reconcile gate -> CSVs); the viewer commands live in viewer.ts and the
// capture-file concerns in captures.ts.

interface IngestOutcome {
  screenshotCount: number;
  capturesDir: string;
  cacheHits: number;
  cacheMisses: number;
  llmCalls: number;
  dataset: AssembledDataset;
  gate: ReconcileReport;
  /** Present only on the success path (the store is untouched on refusal). */
  storeLine: string | null;
}

function formatIngestReport(outcome: IngestOutcome): string {
  const { dataset, gate } = outcome;
  const cacheStats = formatCacheStats({
    hits: outcome.cacheHits,
    misses: outcome.cacheMisses,
    llmCalls: outcome.llmCalls,
  });
  const lines = [
    `Extracted ${String(outcome.screenshotCount)} screenshot(s) from ${outcome.capturesDir} ${cacheStats}.`,
    // The days are listed before the verdict, so the heading carries it: a
    // refused batch must never read as landed.
    gate.ok ? 'Days landed:' : 'Days extracted (not written):',
    ...dataset.days.map((day) => {
      const runCount = dataset.runs.filter((run) => run.earningsDate === day.date).length;
      return `  ${day.date} (${day.dayOfWeek}) - ${String(runCount)} run(s), day total $${formatCentsToDisplayDollars(day.totalCents)}`;
    }),
    `Week ${dataset.week.weekStart} to ${dataset.week.weekEnd}: $${formatCentsToDisplayDollars(dataset.week.totalCents)}.`,
  ];
  if (dataset.warnings.length > 0) {
    lines.push('Warnings:', ...dataset.warnings.map((warning) => `  ${warning.message}`));
  }
  if (gate.ok) {
    if (outcome.storeLine !== null) lines.push(outcome.storeLine);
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
  cacheDir: string;
  model: string;
  adapter: LlmAdapter;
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
  const dataRoot = path.resolve(options.dataDir);
  assertOutsideGoldenDir(dataRoot, 'ingest');
  const cacheRoot = path.resolve(options.cacheDir);
  if (isSameOrInside(cacheRoot, dataRoot)) {
    throw new Error(
      `cache dir ${cacheRoot} is inside the data dir ${dataRoot} - sha-named cache files ` +
        'would be strewn through the store; pick a cache dir outside it',
    );
  }
  if (isSameOrInside(cacheRoot, GOLDEN_DATA_DIR)) {
    throw new Error(
      `cache dir ${cacheRoot} is inside the golden dir ${GOLDEN_DATA_DIR} - read-only ` +
        'ground truth must not accumulate cache files; pick a cache dir outside it',
    );
  }

  const images = await loadScreenshots(options.capturesDir);
  const batch = await extractImagesWithCache(options.adapter, images, {
    cacheDir: options.cacheDir,
    model: options.model,
  });
  const dataset = assemble(sourceExtractions(images, batch.extractions));
  const gate = reconcile(dataset.runs, dataset.days, dataset.week);
  const outcomeBase = {
    screenshotCount: images.length,
    capturesDir: options.capturesDir,
    cacheHits: batch.hits,
    cacheMisses: batch.misses,
    llmCalls: batch.llmCalls,
    dataset,
    gate,
  };
  if (!gate.ok) {
    return { ok: false, report: formatIngestReport({ ...outcomeBase, storeLine: null }) };
  }
  const existing = await loadDataStore(dataRoot);
  await saveDataStore(dataRoot, mergeDataset(existing, dataset));
  return {
    ok: true,
    report: formatIngestReport({
      ...outcomeBase,
      storeLine: describeStoreTarget(dataRoot, existing),
    }),
  };
}

const USAGE = [
  'usage: node dist/cli.js capture-week --week <YYYY-MM-DD, a Monday> [--out <dir>]   (attaches to your signed-in Chrome)',
  '       node dist/cli.js set-day-minutes <YYYY-MM-DD> <online-min> <active-min> [--data <data-dir>]',
  '       node dist/cli.js ingest-web <captures-web/week-dir> [--data <data-dir>]',
  "       node dist/cli.js weekly-brief [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]   (one week's summary in plain English, the latest stored week when none is named; ingest-web prints it for the week it lands; with no model key it prints the numbers report and says why)",
  "       node dist/cli.js weekly-summary [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]   (one week's numbers report, keyless)",
  '       node dist/cli.js fetch-weather [--from <YYYY-MM-DD> --to <YYYY-MM-DD>] [--data <data-dir>]',
  '       node dist/cli.js chat [--data <data-dir>]...   (default: ./data; type why after an answer, exit to quit)',
  '       node dist/cli.js eval-capability [--data <data-dir>]... [--report <file>] [--set capability|meaning] [--question <n>]...   (same --data default as chat; --set picks the question set, capability by default; --question runs only those questions of it)',
  '       node dist/cli.js pin-references [--data <data-dir>] [--set capability|meaning]   (writes <data-dir>/references.json, or references-meaning.json for the meaning set: the reference pins derived from that data)',
  '       node dist/cli.js tally-verdicts <transcript.md> <verdicts.json>   (writes his verdicts into the transcript and prints how often the checks agreed with him)',
  '     fallback path (screenshots):',
  '       node dist/cli.js ingest <captures-dir> [--data <data-dir>] [--cache <cache-dir>]',
  '       node dist/cli.js extract <image-or-folder>... [--cache <cache-dir>]',
  '       node dist/cli.js show-cache [captures-dir] [--cache <cache-dir>]',
  '       node dist/cli.js eval-golden [captures-dir] [--data <data-dir>] [--cache <cache-dir>] [--cache-only]',
].join('\n');

const KNOWN_COMMANDS = [
  'ingest',
  'eval-golden',
  'show-cache',
  'extract',
  'fetch-weather',
  'set-day-minutes',
  'capture-week',
  'ingest-web',
  'weekly-summary',
  'weekly-brief',
  'chat',
  'eval-capability',
  'pin-references',
  'tally-verdicts',
] as const;
type KnownCommand = (typeof KNOWN_COMMANDS)[number];

function isKnownCommand(value: string | undefined): value is KnownCommand {
  return KNOWN_COMMANDS.some((known) => known === value);
}

export type ParsedArgs =
  | { command: 'ingest'; capturesDir: string; dataDir: string; cacheDir: string }
  | {
      command: 'eval-golden';
      capturesDir: string;
      dataDir: string;
      cacheDir: string;
      cacheOnly: boolean;
    }
  | { command: 'show-cache'; capturesDir: string; cacheDir: string }
  | { command: 'extract'; targets: readonly string[]; cacheDir: string }
  | { command: 'fetch-weather'; dataDir: string; range: WeatherDateRange | null }
  | { command: 'pin-references'; dataDir: string; set: QuestionSetName }
  | { command: 'tally-verdicts'; transcriptPath: string; verdictsPath: string }
  | { command: 'capture-week'; weekStart: string; outDir: string }
  | { command: 'ingest-web'; capturesDir: string; dataDir: string }
  | { command: 'weekly-summary'; dataDir: DataDirArg; weekStart: string | null }
  | { command: 'weekly-brief'; dataDir: DataDirArg; weekStart: string | null }
  | {
      command: 'set-day-minutes';
      dataDir: string;
      date: string;
      onlineMin: number;
      activeMin: number;
    }
  | { command: 'chat'; dataDirs: readonly DataDirArg[] }
  | {
      command: 'eval-capability';
      dataDirs: readonly DataDirArg[];
      reportPath: string;
      set: QuestionSetName;
      questionNumbers: readonly number[];
    };

/** The raw web captures (gitignored: uuids, addresses, map URLs). */
const DEFAULT_CAPTURES_WEB_DIR = path.resolve('captures-web');

/** The transcript lands in the agent workspace beside the repo, never in
 * the repo: it holds the driver's real numbers. */
const DEFAULT_CAPABILITY_REPORT = path.resolve(
  '..',
  'uber-agent-workspace',
  'reports',
  'capability-run.md',
);

/** The --data dirs of a read-model command; with none, the live store alone
 * (his call of 2026-10-16: the questions are judged on his real weeks; the
 * golden week is the offline CI fixture, read only when named). A dir given
 * twice is passed twice and refused by buildDataset. */
function dataDirsOf(values: readonly string[]): readonly DataDirArg[] {
  if (values.length === 0) {
    return [{ label: 'data', dir: path.resolve('data') }];
  }
  return values.map((value) => ({ label: labelOf(value), dir: path.resolve(value) }));
}

/** A --data dir's label: its path relative to the working directory, so
 * `golden-web`, `golden-web/` and `./golden-web` all read golden-web (the
 * reference run keys on that label); a dir outside the repo keeps its
 * absolute path. */
function labelOf(value: string): string {
  const dir = path.resolve(value);
  const relative = path.relative(process.cwd(), dir);
  if (relative === '') return '.';
  return relative.startsWith('..') ? dir : relative;
}

/** Flag/value pairs only; `allowed` names the flags the command takes. */
function pairsOf(rest: readonly string[], allowed: readonly string[]): Map<string, string[]> {
  const values = new Map<string, string[]>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (
      flag === undefined ||
      !allowed.includes(flag) ||
      value === undefined ||
      value.startsWith('--')
    ) {
      throw new Error(USAGE);
    }
    values.set(flag, [...(values.get(flag) ?? []), value]);
  }
  return values;
}

/** chat accepts only repeated --data. */
function parseChatArgs(rest: readonly string[]): ParsedArgs {
  const pairs = pairsOf(rest, ['--data']);
  return { command: 'chat', dataDirs: dataDirsOf(pairs.get('--data') ?? []) };
}

/** A --question value: the number of one of the set's fixed questions. */
function questionNumberOf(value: string, set: QuestionSetName): number {
  const known = questionSetOf(set).questions.map((question) => question.number);
  const range = `${String(known[0])}-${String(known.at(-1))}`;
  if (!/^\d+$/.test(value) || !known.includes(Number(value))) {
    throw new Error(`--question ${value}: no such question in the ${set} set (${range})`);
  }
  return Number(value);
}

/** The one --set value, the capability set when none is named. */
function questionSetNameOf(values: readonly string[] | undefined): QuestionSetName {
  if (values === undefined) return DEFAULT_QUESTION_SET;
  const [value] = values;
  if (values.length !== 1 || value === undefined) throw new Error(USAGE);
  if (!isQuestionSetName(value)) {
    throw new Error(`--set ${value}: no such question set (${QUESTION_SET_NAMES.join(', ')})`);
  }
  return value;
}

/** eval-capability accepts repeated --data, one --report, one --set and
 * repeated --question (a subset of the set's fixed questions, to prove one
 * fix on the question it is for with the fewest paid calls). */
function parseEvalCapabilityArgs(rest: readonly string[]): ParsedArgs {
  const pairs = pairsOf(rest, ['--data', '--report', '--set', '--question']);
  const reports = pairs.get('--report') ?? [];
  if (reports.length > 1) throw new Error(USAGE);
  const [report] = reports;
  const set = questionSetNameOf(pairs.get('--set'));
  const reportPath = report === undefined ? DEFAULT_CAPABILITY_REPORT : path.resolve(report);
  // The transcript holds the driver's real numbers: never inside the repo.
  // Anchored on the working directory like every other dir default here;
  // the commands are run from the repo root.
  if (isSameOrInside(reportPath, path.resolve('.'))) {
    throw new Error(
      `--report ${reportPath} is inside the repo; the transcript belongs in the agent workspace`,
    );
  }
  return {
    command: 'eval-capability',
    dataDirs: dataDirsOf(pairs.get('--data') ?? []),
    reportPath,
    set,
    questionNumbers: (pairs.get('--question') ?? []).map((value) => questionNumberOf(value, set)),
  };
}

interface ScannedFlags {
  positional: readonly string[];
  /** --data has no shared default: ingest writes the live store (./data),
   * eval-golden reads the golden ground truth (./golden) - I8's split. */
  dataDirFlag: string | null;
  /** --cache has no shared default either: it follows the captures target
   * (cacheDirFor). fetch-weather has no cache and refuses the flag. */
  cacheDirFlag: string | null;
  /** --from / --to: fetch-weather's explicit local date range, as typed (the
   * archive client validates the dates). Every other command refuses them. */
  fromFlag: string | null;
  toFlag: string | null;
  /** --cache-only: eval-golden refuses cache misses instead of calling the
   * LLM. Scanned here command-agnostically; every other command refuses it. */
  cacheOnly: boolean;
}

/** Separate flags from positionals; refuse unknown flags and flag values
 * that look like flags. Command-agnostic - which flags/positionals are
 * allowed is each command's own check in parseArgs. */
function scanFlags(rest: readonly string[]): ScannedFlags {
  const positional: string[] = [];
  let dataDirFlag: string | null = null;
  let cacheDirFlag: string | null = null;
  let cacheOnly = false;
  let fromFlag: string | null = null;
  let toFlag: string | null = null;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--cache-only') {
      cacheOnly = true;
    } else if (arg === '--data' || arg === '--cache' || arg === '--from' || arg === '--to') {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(USAGE);
      if (arg === '--data') {
        dataDirFlag = path.resolve(value);
      } else if (arg === '--cache') {
        cacheDirFlag = path.resolve(value);
      } else if (arg === '--from') {
        fromFlag = value;
      } else {
        toFlag = value;
      }
      index += 1;
    } else if (arg !== undefined && arg.startsWith('--')) {
      throw new Error(USAGE);
    } else if (arg !== undefined) {
      positional.push(arg);
    }
  }
  return { positional, dataDirFlag, cacheDirFlag, fromFlag, toFlag, cacheOnly };
}

/** The cache a set of capture targets belongs to (M3 D3): the committed
 * golden cache when every target sits under the committed golden captures,
 * the ignored live cache otherwise - so `show-cache <week>` after
 * `ingest <week>` finds the same entries without a flag. An explicit --cache
 * may point anywhere EXCEPT the golden cache for non-golden targets: that is
 * the one path by which real earnings could land in a tracked directory, so
 * it is refused by name rather than honored. */
function cacheDirFor(captureTargets: readonly string[], cacheDirFlag: string | null): string {
  const isAllGolden = captureTargets.every((target) => isSameOrInside(target, GOLDEN_CAPTURES_DIR));
  if (cacheDirFlag === null) return isAllGolden ? GOLDEN_CACHE_DIR : LIVE_CACHE_DIR;
  if (!isAllGolden && isSameOrInside(cacheDirFlag, GOLDEN_CACHE_DIR)) {
    throw new Error(
      `cache dir ${cacheDirFlag} is the committed golden cache, reserved for ${GOLDEN_CAPTURES_DIR} - ` +
        `live captures use the live cache (${LIVE_CACHE_DIR}, the default) or a dir outside it`,
    );
  }
  return cacheDirFlag;
}

/** fetch-weather takes flags only: an optional --from/--to pair and --data.
 * Half a range is refused - a lone --from or --to has no honest default. */
function parseFetchWeatherArgs(scanned: ScannedFlags): ParsedArgs {
  const { positional, dataDirFlag, cacheDirFlag, fromFlag, toFlag, cacheOnly } = scanned;
  if (positional.length > 0 || cacheDirFlag !== null || cacheOnly) throw new Error(USAGE);
  if ((fromFlag === null) !== (toFlag === null)) throw new Error(USAGE);
  return {
    command: 'fetch-weather',
    dataDir: dataDirFlag ?? path.resolve('data'),
    range: fromFlag !== null && toFlag !== null ? { from: fromFlag, to: toFlag } : null,
  };
}

/** pin-references takes --data and --set alone. */
function parsePinReferencesArgs(rest: readonly string[]): ParsedArgs {
  const pairs = pairsOf(rest, ['--data', '--set']);
  const dataDirs = pairs.get('--data') ?? [];
  if (dataDirs.length > 1) throw new Error(USAGE);
  const [dataDir] = dataDirs;
  return {
    command: 'pin-references',
    dataDir: dataDir === undefined ? path.resolve('data') : path.resolve(dataDir),
    set: questionSetNameOf(pairs.get('--set')),
  };
}

/** tally-verdicts takes exactly two positionals: the transcript, then the
 * verdicts file. */
function parseTallyVerdictsArgs(rest: readonly string[]): ParsedArgs {
  const [transcriptPath, verdictsPath, ...extra] = rest;
  if (
    transcriptPath === undefined ||
    verdictsPath === undefined ||
    extra.length > 0 ||
    rest.some((value) => value.startsWith('--'))
  ) {
    throw new Error(USAGE);
  }
  return {
    command: 'tally-verdicts',
    transcriptPath: path.resolve(transcriptPath),
    verdictsPath: path.resolve(verdictsPath),
  };
}

/** set-day-minutes takes exactly three positionals and --data; every value
 * is refused by name here, before any file is touched. */
function parseSetDayMinutesArgs(scanned: ScannedFlags): ParsedArgs {
  const { positional, dataDirFlag, cacheDirFlag, fromFlag, toFlag, cacheOnly } = scanned;
  if (positional.length !== 3 || cacheDirFlag !== null || cacheOnly) throw new Error(USAGE);
  if (fromFlag !== null || toFlag !== null) throw new Error(USAGE);
  const [dateArg = '', onlineArg = '', activeArg = ''] = positional;
  const row = DayMinutesRowSchema.safeParse({
    date: dateArg,
    onlineMin: parseWholeNumber(onlineArg, 'online minutes'),
    activeMin: parseWholeNumber(activeArg, 'active minutes'),
  });
  if (!row.success) {
    // The store's own row rule (a real date, the 1440 ceiling, active within
    // online), with the typed values named back.
    throw new Error(
      `day minutes rejected (${dateArg}: ${onlineArg} online, ${activeArg} active): ${describeZodIssues(row.error)}`,
    );
  }
  return { command: 'set-day-minutes', dataDir: dataDirFlag ?? path.resolve('data'), ...row.data };
}

/** capture-week takes --week (a Monday) and an optional --out; nothing else. */
function parseCaptureWeekArgs(rest: readonly string[]): ParsedArgs {
  const pairs = pairsOf(rest, ['--week', '--out']);
  const weeks = pairs.get('--week') ?? [];
  const outs = pairs.get('--out') ?? [];
  const [week] = weeks;
  const [out] = outs;
  if (week === undefined || weeks.length > 1 || outs.length > 1) throw new Error(USAGE);
  const outDir = out === undefined ? DEFAULT_CAPTURES_WEB_DIR : path.resolve(out);
  // Raw captures hold uuids, addresses, map URLs and the statement PDF: they
  // never land in a committed fixture dir.
  assertOutsideGoldenDir(outDir, 'pull');
  if (isSameOrInside(outDir, GOLDEN_WEB_DATA_DIR)) {
    throw new Error(
      `--out ${outDir} is at or inside the committed web golden ${GOLDEN_WEB_DATA_DIR} - raw captures ` +
        'stay in captures-web (the default, gitignored) or a directory outside the fixtures',
    );
  }
  return { command: 'capture-week', weekStart: weekOfMonday(week).weekStart, outDir };
}

/** weekly-summary and weekly-brief take at most one --week (a Monday) and
 * one --data. */
function parseWeeklySummaryArgs(
  command: 'weekly-summary' | 'weekly-brief',
  rest: readonly string[],
): ParsedArgs {
  const pairs = pairsOf(rest, ['--week', '--data']);
  const weeks = pairs.get('--week') ?? [];
  const dataDirs = pairs.get('--data') ?? [];
  if (weeks.length > 1 || dataDirs.length > 1) throw new Error(USAGE);
  const [week] = weeks;
  const [dataDir] = dataDirsOf(dataDirs);
  if (dataDir === undefined) throw new Error(USAGE);
  return {
    command,
    dataDir,
    weekStart: week === undefined ? null : weekOfMonday(week).weekStart,
  };
}

/** ingest-web takes one captured week dir and --data. */
function parseIngestWebArgs(scanned: ScannedFlags): ParsedArgs {
  const { positional, dataDirFlag, cacheDirFlag, fromFlag, toFlag, cacheOnly } = scanned;
  if (positional.length !== 1 || cacheDirFlag !== null || cacheOnly) throw new Error(USAGE);
  if (fromFlag !== null || toFlag !== null) throw new Error(USAGE);
  const [capturesArg = ''] = positional;
  return {
    command: 'ingest-web',
    capturesDir: path.resolve(capturesArg),
    dataDir: dataDirFlag ?? path.resolve('data'),
  };
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (!isKnownCommand(command)) {
    throw new Error(USAGE);
  }
  if (command === 'chat') return parseChatArgs(rest);
  if (command === 'eval-capability') return parseEvalCapabilityArgs(rest);
  if (command === 'capture-week') return parseCaptureWeekArgs(rest);
  if (command === 'weekly-summary' || command === 'weekly-brief') {
    return parseWeeklySummaryArgs(command, rest);
  }
  if (command === 'pin-references') return parsePinReferencesArgs(rest);
  if (command === 'tally-verdicts') return parseTallyVerdictsArgs(rest);
  const scanned = scanFlags(rest);
  const { positional, dataDirFlag, cacheDirFlag, fromFlag, toFlag, cacheOnly } = scanned;
  if (command === 'fetch-weather') return parseFetchWeatherArgs(scanned);
  if (command === 'set-day-minutes') return parseSetDayMinutesArgs(scanned);
  if (command === 'ingest-web') return parseIngestWebArgs(scanned);
  if (fromFlag !== null || toFlag !== null) throw new Error(USAGE);
  const [capturesArg] = positional;
  // The committed golden fixtures are the default eval/show-cache target;
  // an explicit argument still resolves bare names under CAPTURE_ROOT.
  const evalCapturesDir =
    capturesArg === undefined ? GOLDEN_CAPTURES_DIR : resolveCaptureTarget(capturesArg);
  switch (command) {
    case 'extract': {
      if (positional.length === 0 || dataDirFlag !== null || cacheOnly) throw new Error(USAGE);
      const targets = positional.map(resolveCaptureTarget);
      return { command, targets, cacheDir: cacheDirFor(targets, cacheDirFlag) };
    }
    case 'ingest': {
      if (capturesArg === undefined || positional.length !== 1 || cacheOnly) {
        throw new Error(USAGE);
      }
      const capturesDir = resolveCaptureTarget(capturesArg);
      return {
        command,
        capturesDir,
        dataDir: dataDirFlag ?? path.resolve('data'),
        cacheDir: cacheDirFor([capturesDir], cacheDirFlag),
      };
    }
    case 'show-cache': {
      if (positional.length > 1 || dataDirFlag !== null || cacheOnly) throw new Error(USAGE);
      return {
        command,
        capturesDir: evalCapturesDir,
        cacheDir: cacheDirFor([evalCapturesDir], cacheDirFlag),
      };
    }
    case 'eval-golden': {
      if (positional.length > 1) throw new Error(USAGE);
      return {
        command,
        capturesDir: evalCapturesDir,
        dataDir: dataDirFlag ?? GOLDEN_DATA_DIR,
        cacheDir: cacheDirFor([evalCapturesDir], cacheDirFlag),
        cacheOnly,
      };
    }
  }
}

/** The attended pull. Only ever attaches to the driver's running, signed-in
 * Chrome: without the flag the bridge would launch a browser of its own. */
async function runCaptureWeek(weekStart: string, outDir: string): Promise<number> {
  if (process.env.CHROME_DEVTOOLS_AXI_AUTO_CONNECT !== '1') {
    throw new Error(
      'capture-week attaches to your running Chrome through chrome-devtools-axi: set ' +
        'CHROME_DEVTOOLS_AXI_AUTO_CONNECT=1 (and CHROME_DEVTOOLS_AXI_SESSION) and select the ' +
        'earnings tab first',
    );
  }
  const runner = createBridgeRunner();
  const result = await captureWeek({
    weekStart,
    outDir,
    rpc: createEarningsRpc({ runner }),
    pageUrl: () => readPageUrl(runner),
  });
  console.log(result.report);
  return 0;
}

/** The model adapter of the configured model; throws when its key is unset. */
function modelAdapter(): LlmAdapter {
  return createAdapter(LLM_MODEL, process.env);
}

/** A passing replay prints the landed week's plain summary under its report
 * (his D5 of 2026-11-19, his S1 of 2026-11-21): one small model call when a
 * key is set, the numbers report with the reason when none is or the model
 * step fails (his K1). The week is in the store by then: a summary that
 * cannot be printed is said on stderr and never turns a landed week into a
 * failed command. */
async function runIngestWeb(capturesDir: string, dataDir: string): Promise<number> {
  const result = await ingestWeb({ capturesDir, dataDir });
  console.log(result.report);
  if (!result.ok) return 1;
  try {
    const summary = await weeklyBriefCommand({
      dataDir: { label: labelOf(dataDir), dir: dataDir },
      weekStart: result.weekStart,
      adapterOf: modelAdapter,
    });
    console.log(`\n${summary.report}`);
  } catch (error: unknown) {
    console.error(
      `The week landed, but its summary could not be printed: ${errorMessageOf(error)}`,
    );
  }
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.command === 'eval-capability') {
      const pass = await runCapabilityCommand({
        dataDirs: args.dataDirs,
        reportPath: args.reportPath,
        set: args.set,
        questionNumbers: args.questionNumbers,
        adapter: createAdapter(LLM_MODEL, process.env),
        model: LLM_MODEL,
        print: (line) => {
          console.log(line);
        },
      });
      return pass ? 0 : 1;
    }
    if (args.command === 'chat') {
      await runChatCommand({
        dataDirs: args.dataDirs,
        adapter: createAdapter(LLM_MODEL, process.env),
        input: process.stdin,
        output: process.stdout,
      });
      return 0;
    }
    if (args.command === 'show-cache') {
      const result = await showCache({
        capturesDir: args.capturesDir,
        cacheDir: args.cacheDir,
        model: LLM_MODEL,
      });
      console.log(result.report);
      return 0;
    }
    if (args.command === 'fetch-weather') {
      const result = await fetchWeather({ dataDir: args.dataDir, range: args.range });
      console.log(result.report);
      return 0;
    }
    if (args.command === 'pin-references') {
      const result = await pinReferences({ dataDir: args.dataDir, set: args.set });
      console.log(result.report);
      return 0;
    }
    if (args.command === 'weekly-summary') {
      const result = await weeklySummaryCommand(args);
      console.log(result.report);
      return 0;
    }
    if (args.command === 'weekly-brief') {
      const result = await weeklyBriefCommand({ ...args, adapterOf: modelAdapter });
      console.log(result.report);
      return 0;
    }
    if (args.command === 'tally-verdicts') {
      const result = await tallyVerdictsCommand(args);
      console.log(result.report);
      return 0;
    }
    if (args.command === 'set-day-minutes') {
      const result = await setDayMinutes(args);
      console.log(result.report);
      return 0;
    }
    // `return await`, not `return`: a bare return of the promise leaves the
    // try before it settles, so a refusal skips the catch below and Node
    // prints a source excerpt and a stack instead of the one Error line.
    if (args.command === 'capture-week') {
      return await runCaptureWeek(args.weekStart, args.outDir);
    }
    if (args.command === 'ingest-web') return await runIngestWeb(args.capturesDir, args.dataDir);
    switch (args.command) {
      case 'extract': {
        const result = await extractAndShow({
          targets: args.targets,
          cacheDir: args.cacheDir,
          adapter: createAdapter(LLM_MODEL, process.env),
          model: LLM_MODEL,
        });
        console.log(result.report);
        return 0;
      }
      case 'ingest': {
        const result = await ingest({
          capturesDir: args.capturesDir,
          dataDir: args.dataDir,
          cacheDir: args.cacheDir,
          model: LLM_MODEL,
          adapter: createAdapter(LLM_MODEL, process.env),
        });
        console.log(result.report);
        return result.ok ? 0 : 1;
      }
      case 'eval-golden': {
        // Cache-only never constructs a real adapter: a keyless CI machine
        // must serve entirely from the committed cache, and a miss refuses in
        // the cache layer before this stub could ever be reached.
        const adapter: LlmAdapter = args.cacheOnly
          ? textOnlyAdapter(() => Promise.reject(new Error('cache-only mode never calls the LLM')))
          : createAdapter(LLM_MODEL, process.env);
        const images = await loadScreenshots(args.capturesDir);
        const result = await evalGolden({
          images,
          dataDir: args.dataDir,
          cacheDir: args.cacheDir,
          adapter,
          model: LLM_MODEL,
          cacheOnly: args.cacheOnly,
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
