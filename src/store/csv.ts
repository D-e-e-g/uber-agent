import path from 'node:path';
import { formatCentsToDollars, parseDollarsToCents } from '../money.js';
import { daySortMinutes } from '../dayBoundary.js';
import {
  DaySummarySchema,
  RunSchema,
  WeekSummarySchema,
  type DaySummary,
  type Run,
  type WeekSummary,
} from '../schemas.js';
import {
  parseNonnegativeDecimal,
  parseRows,
  parseWholeNumber,
  readOptionalFile,
  saveFilesAtomically,
  toCsv,
} from './csvFormat.js';

// The persistence layer for the three earnings store CSVs (the live store and
// the read-only golden/ ground truth share the format). Serialization mirrors
// the committed golden files byte-for-byte (column order, Python-float-style
// decimals); loading validates every row through the zod schemas so a
// hand-edited or corrupted file fails loudly at the boundary. Quoting, record
// parsing, file:line error wrapping, and the atomic publish live in
// csvFormat.ts, shared with the weather store.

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
export const DAYS_FILE = 'days.csv';
const WEEKS_FILE = 'weeks.csv';

/** The pre-M5 runs.csv header; golden/runs.csv still carries it and loads
 * unchanged (D6). The serializer always writes the 13-column header. */
const LEGACY_RUNS_HEADER =
  'earnings_date,start_time,merchant,type,duration_min,miles,total,tip,toll,status,dropoff_area';
const RUNS_HEADER = `${LEGACY_RUNS_HEADER},run_uuid,trips_in_run`;
const DAYS_HEADER =
  'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total';
const WEEKS_HEADER =
  'week_start,week_end,online_min,active_min,uber_trip_count,net_fare,other_earnings,tip,total,points';

// --- serialization ---

/** Miles print Python-float style like money: "2.0", "4.34" - never "2". */
function formatMiles(miles: number): string {
  return Number.isInteger(miles) ? `${String(miles)}.0` : String(miles);
}

/** The golden files' only quoted fields are comma-carrying street addresses
 * (dropoff areas, plus canceled-run pickup streets standing in as merchant);
 * csvFormat's deterministic quoting re-quotes them identically. */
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
    run.runUuid ?? '',
    run.tripsInRun === undefined ? '' : String(run.tripsInRun),
  ];
}

/** A day's or week's minutes as a cell: empty when unknown, never 0. */
function minutesCell(minutes: number | null): string {
  return minutes === null ? '' : String(minutes);
}

/** The cell back: an empty one is unknown minutes, anything else a whole
 * number or a refusal. */
function parseMinutesCell(field: string, name: string): number | null {
  return field === '' ? null : parseWholeNumber(field, name);
}

function dayToFields(day: DaySummary): string[] {
  return [
    day.date,
    day.dayOfWeek,
    minutesCell(day.onlineMin),
    minutesCell(day.activeMin),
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
    minutesCell(week.onlineMin),
    minutesCell(week.activeMin),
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
    runUuid = '',
    tripsInRun = '',
  ] = fields;
  // An empty web cell (every legacy row, and a legacy row re-saved) leaves
  // the field absent, never `undefined`-valued: the two shapes must compare
  // strictly equal.
  const webFields = {
    ...(runUuid === '' ? {} : { runUuid }),
    ...(tripsInRun === '' ? {} : { tripsInRun: parseWholeNumber(tripsInRun, 'trips_in_run') }),
  };
  return RunSchema.parse({
    earningsDate,
    startTime,
    merchant,
    type,
    durationMin: parseWholeNumber(durationMin ?? '', 'duration_min'),
    miles: parseNonnegativeDecimal(miles ?? '', 'miles'),
    totalCents: parseDollarsToCents(total ?? ''),
    tipCents: parseDollarsToCents(tip ?? ''),
    tollCents: parseDollarsToCents(toll ?? ''),
    status,
    dropoffArea,
    ...webFields,
  });
}

/** runs.csv is read under whichever of the two headers it carries. */
function parseRunRows(text: string): Run[] {
  const [headerLine] = text.split('\n', 1);
  const header = headerLine === LEGACY_RUNS_HEADER ? LEGACY_RUNS_HEADER : RUNS_HEADER;
  return parseRows(RUNS_FILE, text, header, runFromFields);
}

function dayFromFields(fields: readonly string[]): DaySummary {
  const [date, dayOfWeek, onlineMin, activeMin, uberTripCount, completedRuns, ...money] = fields;
  const [netFare, otherEarnings, tip, total] = money;
  return DaySummarySchema.parse({
    date,
    dayOfWeek,
    onlineMin: parseMinutesCell(onlineMin ?? '', 'online_min'),
    activeMin: parseMinutesCell(activeMin ?? '', 'active_min'),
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
    onlineMin: parseMinutesCell(onlineMin ?? '', 'online_min'),
    activeMin: parseMinutesCell(activeMin ?? '', 'active_min'),
    uberTripCount: parseWholeNumber(uberTripCount ?? '', 'uber_trip_count'),
    points: parseWholeNumber(points ?? '', 'points'),
    netFareCents: parseDollarsToCents(netFare ?? ''),
    otherEarningsCents: parseDollarsToCents(otherEarnings ?? ''),
    tipCents: parseDollarsToCents(tip ?? ''),
    totalCents: parseDollarsToCents(total ?? ''),
  });
}

// --- load / merge / save ---

/** One line naming exactly where a store write lands and what it finds
 * there, so a wrong cwd or --data cannot fork a parallel store unnoticed. */
export function describeStoreTarget(dataRoot: string, existing: DataStore): string {
  const isFresh =
    existing.runs.length === 0 && existing.days.length === 0 && existing.weeks.length === 0;
  return isFresh
    ? `Data dir: ${dataRoot} - initializing NEW store.`
    : `Data dir: ${dataRoot} - merging into existing store (${String(existing.runs.length)} runs).`;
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
    runs: runsText === null ? [] : parseRunRows(runsText),
    days: daysText === null ? [] : parseRows(DAYS_FILE, daysText, DAYS_HEADER, dayFromFields),
    weeks: weeksText === null ? [] : parseRows(WEEKS_FILE, weeksText, WEEKS_HEADER, weekFromFields),
  };
}

/** Store order: earnings day, then the day-sort clock (spillover after the evening). */
export function byDateThenStartTime(a: Run, b: Run): number {
  if (a.earningsDate !== b.earningsDate) return a.earningsDate < b.earningsDate ? -1 : 1;
  return daySortMinutes(a.startTime) - daySortMinutes(b.startTime);
}

/** Store order for day summaries. */
export function byDate(a: DaySummary, b: DaySummary): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

/** Store order for pay weeks. */
export function byWeekStart(a: WeekSummary, b: WeekSummary): number {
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

/** Atomic save of all three CSVs via the shared two-phase publish: a failure
 * anywhere leaves the live files untouched and no temp residue behind. */
export async function saveDataStore(dataDir: string, store: DataStore): Promise<void> {
  await saveFilesAtomically(dataDir, [
    { file: RUNS_FILE, content: serializeRuns(store.runs) },
    { file: DAYS_FILE, content: serializeDays(store.days) },
    { file: WEEKS_FILE, content: serializeWeeks(store.weeks) },
  ]);
}
