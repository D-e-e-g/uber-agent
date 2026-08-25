import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatCentsToDollars, parseDollarsToCents } from '../money.js';
import { daySortMinutes } from '../pipeline/assemble.js';
import {
  DaySummarySchema,
  RunSchema,
  WeekSummarySchema,
  type DaySummary,
  type Run,
  type WeekSummary,
} from '../schemas.js';

// The persistence layer for the three store CSVs (the live store and the
// read-only golden/ ground truth share the format). Serialization mirrors
// the committed golden files byte-for-byte (column order, Python-float-style
// decimals, RFC-4180 minimal quoting); loading validates every row through
// the zod schemas so a hand-edited or corrupted file fails loudly at the
// boundary.

/** The three store CSVs as one immutable snapshot. */
export interface DataStore {
  runs: readonly Run[];
  days: readonly DaySummary[];
  weeks: readonly WeekSummary[];
}

/** The slice of an assembled batch the store persists (assemble.ts output). */
export interface IngestedDataset {
  runs: readonly Run[];
  days: readonly DaySummary[];
  week: WeekSummary;
}

const RUNS_FILE = 'runs.csv';
const DAYS_FILE = 'days.csv';
const WEEKS_FILE = 'weeks.csv';

const RUNS_HEADER =
  'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area';
const DAYS_HEADER =
  'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total';
const WEEKS_HEADER =
  'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points';

// --- serialization ---

/** RFC-4180 minimal quoting: bare unless the field needs protection. Quoting
 * is deterministic (a field is quoted iff it carries a quote, comma, or
 * newline), so parse -> serialize reproduces the golden files byte-for-byte:
 * their only quoted fields are comma-carrying street addresses (dropoff
 * areas, plus canceled-run pickup streets standing in as merchant), which
 * re-quote identically. */
function escapeField(field: string): string {
  return /[",\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
}

/** Miles print Python-float style like money: "2.0", "4.34" - never "2". */
function formatMiles(miles: number): string {
  return Number.isInteger(miles) ? `${String(miles)}.0` : String(miles);
}

function toCsv(header: string, rows: readonly (readonly string[])[]): string {
  const lines = rows.map((fields) => fields.map(escapeField).join(','));
  return [header, ...lines].join('\n') + '\n';
}

function runToFields(run: Run): string[] {
  return [
    run.earningsDate,
    run.startTime,
    run.merchant,
    run.type,
    String(run.durationMin),
    formatMiles(run.miles),
    formatCentsToDollars(run.totalCents),
    formatCentsToDollars(run.tipCents),
    formatCentsToDollars(run.tollCents),
    run.status,
    run.dropoffArea,
  ];
}

function dayToFields(day: DaySummary): string[] {
  return [
    day.date,
    day.dayOfWeek,
    String(day.onlineMin),
    String(day.activeMin),
    String(day.uberTripCount),
    String(day.completedRuns),
    formatCentsToDollars(day.netFareCents),
    formatCentsToDollars(day.otherEarningsCents),
    formatCentsToDollars(day.tipCents),
    formatCentsToDollars(day.totalCents),
  ];
}

function weekToFields(week: WeekSummary): string[] {
  return [
    week.weekStart,
    week.weekEnd,
    String(week.onlineMin),
    String(week.activeMin),
    String(week.uberTripCount),
    formatCentsToDollars(week.netFareCents),
    formatCentsToDollars(week.otherEarningsCents),
    formatCentsToDollars(week.tipCents),
    formatCentsToDollars(week.totalCents),
    String(week.points),
  ];
}

export function serializeRuns(runs: readonly Run[]): string {
  return toCsv(RUNS_HEADER, runs.map(runToFields));
}

export function serializeDays(days: readonly DaySummary[]): string {
  return toCsv(DAYS_HEADER, days.map(dayToFields));
}

export function serializeWeeks(weeks: readonly WeekSummary[]): string {
  return toCsv(WEEKS_HEADER, weeks.map(weekToFields));
}

// --- parsing ---

/** Split CSV text into records with lenient RFC-4180 quoting: quoted fields
 * honor embedded commas, doubled quotes, and newlines; a quote appearing
 * mid-field is taken literally rather than rejected. Everything this store
 * WRITES is strictly escaped, so its own output always re-parses exactly. */
function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"' && current === '') {
      inQuotes = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else if (char === '\n') {
      fields.push(current);
      records.push(fields);
      fields = [];
      current = '';
    } else {
      current += char;
    }
  }
  if (inQuotes) {
    throw new Error('unterminated quoted field');
  }
  if (current !== '' || fields.length > 0) {
    fields.push(current);
    records.push(fields);
  }
  return records;
}

function parseWholeNumber(text: string, field: string): number {
  if (!/^\d+$/.test(text)) {
    throw new Error(`${field} is not a whole number: ${JSON.stringify(text)}`);
  }
  return Number(text);
}

function parseMilesNumber(text: string): number {
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`miles is not a non-negative number: ${JSON.stringify(text)}`);
  }
  return Number(text);
}

function runFromFields(fields: readonly string[]): Run {
  const [
    earningsDate,
    startTime,
    merchant,
    type,
    durationMin,
    miles,
    total,
    tip,
    toll,
    status,
    dropoffArea,
  ] = fields;
  return RunSchema.parse({
    earningsDate,
    startTime,
    merchant,
    type,
    durationMin: parseWholeNumber(durationMin ?? '', 'duration_min'),
    miles: parseMilesNumber(miles ?? ''),
    totalCents: parseDollarsToCents(total ?? ''),
    tipCents: parseDollarsToCents(tip ?? ''),
    tollCents: parseDollarsToCents(toll ?? ''),
    status,
    dropoffArea,
  });
}

function dayFromFields(fields: readonly string[]): DaySummary {
  const [date, dayOfWeek, onlineMin, activeMin, uberTripCount, completedRuns, ...money] = fields;
  const [netFare, otherEarnings, tip, total] = money;
  return DaySummarySchema.parse({
    date,
    dayOfWeek,
    onlineMin: parseWholeNumber(onlineMin ?? '', 'online_min'),
    activeMin: parseWholeNumber(activeMin ?? '', 'active_min'),
    uberTripCount: parseWholeNumber(uberTripCount ?? '', 'uber_trip_count'),
    completedRuns: parseWholeNumber(completedRuns ?? '', 'completed_runs'),
    netFareCents: parseDollarsToCents(netFare ?? ''),
    otherEarningsCents: parseDollarsToCents(otherEarnings ?? ''),
    tipCents: parseDollarsToCents(tip ?? ''),
    totalCents: parseDollarsToCents(total ?? ''),
  });
}

function weekFromFields(fields: readonly string[]): WeekSummary {
  const [weekStart, weekEnd, onlineMin, activeMin, uberTripCount, ...rest] = fields;
  const [netFare, otherEarnings, tip, total, points] = rest;
  return WeekSummarySchema.parse({
    weekStart,
    weekEnd,
    onlineMin: parseWholeNumber(onlineMin ?? '', 'online_min'),
    activeMin: parseWholeNumber(activeMin ?? '', 'active_min'),
    uberTripCount: parseWholeNumber(uberTripCount ?? '', 'uber_trip_count'),
    points: parseWholeNumber(points ?? '', 'points'),
    netFareCents: parseDollarsToCents(netFare ?? ''),
    otherEarningsCents: parseDollarsToCents(otherEarnings ?? ''),
    tipCents: parseDollarsToCents(tip ?? ''),
    totalCents: parseDollarsToCents(total ?? ''),
  });
}

function parseRows<T>(
  file: string,
  text: string,
  header: string,
  fromFields: (fields: readonly string[]) => T,
): T[] {
  let records: string[][];
  try {
    records = parseCsvRecords(text);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${file}: ${detail}`, { cause: error });
  }
  const [headerRecord, ...rows] = records;
  const expectedFieldCount = header.split(',').length;
  if (headerRecord === undefined || headerRecord.join(',') !== header) {
    throw new Error(`${file}:1: unexpected header - expected "${header}"`);
  }
  return rows.map((fields, index) => {
    const line = index + 2;
    if (fields.length !== expectedFieldCount) {
      throw new Error(
        `${file}:${String(line)}: expected ${String(expectedFieldCount)} fields, got ${String(fields.length)}`,
      );
    }
    try {
      return fromFields(fields);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${file}:${String(line)}: ${detail}`, { cause: error });
    }
  });
}

// --- load / merge / save ---

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Load the store from a data dir. Missing files mean an empty (fresh) store;
 * present files must validate row-by-row or loading fails with file:line. */
export async function loadDataStore(dataDir: string): Promise<DataStore> {
  const [runsText, daysText, weeksText] = await Promise.all([
    readOptionalFile(path.join(dataDir, RUNS_FILE)),
    readOptionalFile(path.join(dataDir, DAYS_FILE)),
    readOptionalFile(path.join(dataDir, WEEKS_FILE)),
  ]);
  return {
    runs: runsText === null ? [] : parseRows(RUNS_FILE, runsText, RUNS_HEADER, runFromFields),
    days: daysText === null ? [] : parseRows(DAYS_FILE, daysText, DAYS_HEADER, dayFromFields),
    weeks: weeksText === null ? [] : parseRows(WEEKS_FILE, weeksText, WEEKS_HEADER, weekFromFields),
  };
}

function byDateThenStartTime(a: Run, b: Run): number {
  if (a.earningsDate !== b.earningsDate) return a.earningsDate < b.earningsDate ? -1 : 1;
  return daySortMinutes(a.startTime) - daySortMinutes(b.startTime);
}

function byDate(a: DaySummary, b: DaySummary): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

function byWeekStart(a: WeekSummary, b: WeekSummary): number {
  return a.weekStart < b.weekStart ? -1 : a.weekStart > b.weekStart ? 1 : 0;
}

/**
 * Day-level replace: every earnings day the incoming batch touches (via its
 * runs or day summaries) is replaced wholesale; untouched days survive as-is.
 * The incoming week replaces any stored week sharing its week_start. Pure -
 * both inputs stay unmodified.
 */
export function mergeDataset(existing: DataStore, incoming: IngestedDataset): DataStore {
  const touchedDates = new Set([
    ...incoming.runs.map((run) => run.earningsDate),
    ...incoming.days.map((day) => day.date),
  ]);
  const runs = [
    ...existing.runs.filter((run) => !touchedDates.has(run.earningsDate)),
    ...incoming.runs,
  ].sort(byDateThenStartTime);
  const days = [
    ...existing.days.filter((day) => !touchedDates.has(day.date)),
    ...incoming.days,
  ].sort(byDate);
  const weeks = [
    ...existing.weeks.filter((week) => week.weekStart !== incoming.week.weekStart),
    incoming.week,
  ].sort(byWeekStart);
  return { runs, days, weeks };
}

/**
 * Two-phase atomic save: stage all three CSVs as temp files first, and only
 * when every write has succeeded publish them via same-directory renames.
 * A failure during staging leaves the live files untouched; renames after a
 * successful same-dir write fail only on hard faults (EIO/EACCES), so the
 * window for a torn cross-file snapshot is near-zero. Staged temp files are
 * cleaned up on any failure.
 */
export async function saveDataStore(dataDir: string, store: DataStore): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const entries = [
    { file: RUNS_FILE, content: serializeRuns(store.runs) },
    { file: DAYS_FILE, content: serializeDays(store.days) },
    { file: WEEKS_FILE, content: serializeWeeks(store.weeks) },
  ].map(({ file, content }) => ({
    content,
    finalPath: path.join(dataDir, file),
    tempPath: path.join(dataDir, `${file}.tmp`),
  }));
  try {
    await Promise.all(entries.map((entry) => writeFile(entry.tempPath, entry.content, 'utf8')));
    await Promise.all(entries.map((entry) => rename(entry.tempPath, entry.finalPath)));
  } catch (error: unknown) {
    // Best-effort cleanup: a temp already renamed away is simply gone (ENOENT).
    await Promise.allSettled(entries.map((entry) => unlink(entry.tempPath)));
    throw error;
  }
}
