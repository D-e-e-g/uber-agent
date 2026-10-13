import path from 'node:path';
import { z } from 'zod';
import {
  ACTIVE_WITHIN_ONLINE_MESSAGE,
  activeWithinOnline,
  describeZodIssues,
  IsoDateSchema,
  WholeMinutesSchema,
} from '../schemas.js';
import {
  csvLineOf,
  parseRows,
  parseWholeNumber,
  readOptionalFile,
  saveFilesAtomically,
  toCsv,
} from './csvFormat.js';

// The persistence layer for minutes.csv (D7): the driver's typed Online and
// Active minutes per earnings day, the one fact the web capture cannot pull
// (the site has no per-day minutes). A separate file keeps the typed
// authority apart from the derived rows, so a week can be re-pulled without
// retyping. Lives in the live data dir, never in git (`/data/` is ignored);
// golden-web/minutes.csv (PR 3) will be the one committed copy, the golden
// week's six public day figures.

export const MINUTES_FILE = 'minutes.csv';
const MINUTES_HEADER = 'date,online_min,active_min';

/** An earnings day is 24 hours: more minutes than that is a typo (1900 for
 * 190), the likeliest slip on a hand-typed command. */
const MINUTES_PER_DAY = 24 * 60;
const typedMinutes = WholeMinutesSchema.max(MINUTES_PER_DAY, {
  message: `cannot exceed ${String(MINUTES_PER_DAY)} minutes in one day`,
});

export const DayMinutesRowSchema = z
  .object({ date: IsoDateSchema, onlineMin: typedMinutes, activeMin: typedMinutes })
  .refine(activeWithinOnline, { message: ACTIVE_WITHIN_ONLINE_MESSAGE });
export type DayMinutesRow = z.infer<typeof DayMinutesRowSchema>;

/** The two figures of one day, the shape deriveWeek looks up by date. */
export type DayMinutes = Pick<DayMinutesRow, 'onlineMin' | 'activeMin'>;

// --- serialization ---

function rowToFields(row: DayMinutesRow): string[] {
  return [row.date, String(row.onlineMin), String(row.activeMin)];
}

/** Refuses (rather than writes) anything `loadMinutes` would reject: a row
 * off the schema, or the same date twice. */
export function serializeMinutes(rows: readonly DayMinutesRow[]): string {
  rows.forEach((row, index) => {
    const result = DayMinutesRowSchema.safeParse(row);
    if (!result.success) {
      throw new Error(
        `${MINUTES_FILE}:${String(csvLineOf(index))}: ${describeZodIssues(result.error)}`,
      );
    }
  });
  rejectDuplicateDates(rows);
  return toCsv(MINUTES_HEADER, rows.map(rowToFields));
}

// --- parsing ---

function rowFromFields(fields: readonly string[]): DayMinutesRow {
  const [date, onlineMin, activeMin] = fields;
  return DayMinutesRowSchema.parse({
    date,
    onlineMin: parseWholeNumber(onlineMin ?? '', 'online_min'),
    activeMin: parseWholeNumber(activeMin ?? '', 'active_min'),
  });
}

/** The same date twice means a hand-merge gone wrong: refuse it naming both
 * lines rather than letting one row shadow the other. */
function rejectDuplicateDates(rows: readonly DayMinutesRow[]): void {
  const firstLineByDate = new Map<string, number>();
  rows.forEach((row, index) => {
    const firstLine = firstLineByDate.get(row.date);
    if (firstLine !== undefined) {
      throw new Error(
        `${MINUTES_FILE}:${String(csvLineOf(index))}: duplicate date ${row.date} (first seen on line ${String(firstLine)})`,
      );
    }
    firstLineByDate.set(row.date, csvLineOf(index));
  });
}

// --- load / merge / save ---

/** Load minutes.csv from a data dir; a missing file means nothing typed yet. */
export async function loadMinutes(dataDir: string): Promise<DayMinutesRow[]> {
  const text = await readOptionalFile(path.join(dataDir, MINUTES_FILE));
  if (text === null) return [];
  const rows = parseRows(MINUTES_FILE, text, MINUTES_HEADER, rowFromFields);
  rejectDuplicateDates(rows);
  return rows;
}

function byDate(a: DayMinutesRow, b: DayMinutesRow): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

/** Replace by date: the incoming row takes its date's place; every other
 * row survives. Pure; the result is sorted by date. */
export function mergeMinutes(
  existing: readonly DayMinutesRow[],
  incoming: DayMinutesRow,
): DayMinutesRow[] {
  return [...existing.filter((row) => row.date !== incoming.date), incoming].sort(byDate);
}

/** Atomic save via the shared temp-then-rename publish. */
export async function saveMinutes(dataDir: string, rows: readonly DayMinutesRow[]): Promise<void> {
  await saveFilesAtomically(dataDir, [{ file: MINUTES_FILE, content: serializeMinutes(rows) }]);
}

/** The per-date lookup deriveWeek takes (ingest-web, PR 3). */
export function minutesByDate(rows: readonly DayMinutesRow[]): ReadonlyMap<string, DayMinutes> {
  return new Map(
    rows.map((row) => [row.date, { onlineMin: row.onlineMin, activeMin: row.activeMin }]),
  );
}
