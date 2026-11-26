import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import { COMPLETED_TRIP_SQL } from '../agent/meaning.js';
import { TRUST_WORDS, type Trust } from '../agent/protocol.js';
import type { QueryDb, QueryRow, SqlValue } from '../agent/queryDb.js';
import { isThinCount, THIN_LIMITS, type ThinUnit } from '../agent/sampleSize.js';
import { WAIT_MIN_SQL, WAIT_ROWS_SQL } from '../agent/waitRule.js';
import { CHOOSABLE_ZONE_QUALITIES } from '../agent/zoneLabels.js';
import { describeZodIssues } from '../schemas.js';

// The reference pins (M5 Task 15, D1; per dataset from his order of
// 2026-10-16): per capability question, the bucket-free facts a correct
// answer over ONE dataset must contain whatever the model's wording, and
// the trust words honest over that dataset. The pins of a dataset live
// beside its CSVs as references.json, derived from the data by the
// templates below (`pin-references`), and are read back by their own SQL
// before every reference run, so a pin can never drift from its data.
// golden-web/references.json is committed and verified in CI
// (tests/eval/references.test.ts); a snapshot of his real weeks
// (data-snapshots/<date>/) carries its own file, outside git like the
// weeks themselves, and is re-pinned when a new snapshot is cut.
//
// Vocabulary
// - fact: one thing a correct answer must say, as a number; it is carried
//   when any printed number of the answer matches any of its pinned values
//   (numbersInText's rule: at printed precision, cents shown in dollars, a
//   share shown in percent). A fact lists alternatives where the same truth
//   is honestly said two ways (the leading day's real shift $/hr, or its
//   total).
// - pinned value: a cell of the dataset's read model, with the SQL that
//   reads it. Money is in cents and rates in cents per hour, as the
//   database holds them; the fact's label says it in dollars (a share in
//   percent) for the driver, and says nothing the pins do not hold.
// - template: how a question's facts are found in any dataset. A fixed
//   slice (EATS against Shop and pay, the under-$10 band) is the same SQL
//   everywhere; a leader (the best weekday, window or zone) is found among
//   the thick groups first, so the pinned SQL names the group the data
//   settled on.
// - pinned trust: the words honest over the dataset, from its sample sizes:
//   solid or partly thin when the pinned slices are thick (a leader question
//   needs two thick groups to compare); partly thin or no call otherwise;
//   the rain question no call until rain runs are thick, then solid only
//   once they spread over enough days; and while no day of the week and
//   time of day has thick rain and thick dry trips to compare, no call
//   passes beside solid and partly thin, since the chat's rain rule
//   compares inside those groups and an answer resting on thin ones
//   honestly declines (his ruling of 2026-11-25). The words say how far the data carries
//   the answer (his decision of 2026-11-07): solid on thick rows, partly thin
//   with thin rows shown, no call when the answer declines. The word never
//   depends on which question was asked (his ruling of 2026-11-25), so the
//   change-to-try question, which pins no slice, pins every word the rows
//   can give; the trick question is not-in-data alone (never captured).

export interface PinnedValue {
  /** One SELECT over the read model returning one row. */
  readonly sql: string;
  /** The column of that row holding the value. */
  readonly column: string;
  /** The value as the database returns it (cents, cents per hour, a share),
   * rounded to `decimals`. */
  readonly value: number;
  /** The decimals the value was written at; a cell matches when it rounds
   * to the value at that precision. */
  readonly decimals: number;
}

/** What a fact is: a count the sample's n may carry, or a value (a rate,
 * a total, minutes) only the answer text carries. */
export type FactKind = 'count' | 'value';

export interface ReferenceFact {
  /** For the driver and the transcript, in dollars. */
  readonly label: string;
  readonly kind: FactKind;
  /** The ways the fact may be said; any one carries it. */
  readonly anyOf: readonly PinnedValue[];
}

export interface QuestionReference {
  readonly number: number;
  /** The trust words honest over the dataset. */
  readonly trust: readonly Trust[];
  readonly facts: readonly ReferenceFact[];
}

/** One dataset's pins as references.json holds them. */
export interface ReferenceSet {
  readonly pinnedAt: string;
  readonly questions: readonly QuestionReference[];
}

/** The pins of the capability questions (1 to 11). A second question set
 * keeps its own file beside the data (questionSets.ts). */
export const REFERENCES_FILE = 'references.json';
const SCHEMA_VERSION = 1;
export const RATE_DECIMALS = 2;
export const COUNT_DECIMALS = 0;
export const WAIT_DECIMALS = 1;

const COMPLETED = COMPLETED_TRIP_SQL;
const ACTIVE_RATE = 'SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr';
const SHIFT_RATE = 'SUM(total_cents) * 60.0 / SUM(online_min) AS shift_cents_per_hr';
/** A day with online time: the only days a real shift $/hr exists for. */
const DRIVEN = 'online_min > 0';
const WINDOW_HOURS = 3;

export const SOLID_OR_PARTLY_THIN: readonly Trust[] = ['solid', 'partly thin'];
export const PARTLY_THIN_OR_NO_CALL: readonly Trust[] = ['partly thin', 'no call'];
export const NO_CALL: readonly Trust[] = ['no call'];
/** Every word the rows can give (all but not-in-data, which says a thing
 * was never captured): for a question that pins no slice. */
const ANY_WORD_OF_THE_ROWS: readonly Trust[] = TRUST_WORDS.filter((word) => word !== 'not-in-data');
/** No rain run at all: too thin to say, or not in the data when no weather
 * was stored for these days. */
const NO_RAIN: readonly Trust[] = ['no call', 'not-in-data'];

// --- reading cells ---

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function sqlLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

export function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** The rows of one SELECT; a failing SQL is a bug in a template. */
export function rowsOf(db: QueryDb, sql: string): readonly QueryRow[] {
  const result = db.runQuery(sql);
  if (!result.ok) throw new Error(`reference SQL failed (${result.kind}): ${result.message}`);
  return result.rows;
}

export function numberOf(row: QueryRow | undefined, column: string): number | null {
  const value = row?.[column];
  return typeof value === 'number' ? value : null;
}

function textOf(row: QueryRow | undefined, column: string): string | null {
  const value = row?.[column];
  return typeof value === 'string' ? value : null;
}

/** A pinned cell: the one row of `sql` read at `column`, rounded as the
 * pins are written; null when the slice is empty. */
export function pinCell(
  db: QueryDb,
  sql: string,
  column: string,
  decimals: number,
): PinnedValue | null {
  const value = numberOf(rowsOf(db, sql)[0], column);
  return value === null ? null : { sql, column, value: roundTo(value, decimals), decimals };
}

interface Slice {
  readonly pinned: PinnedValue;
  readonly n: number;
}

/** A fixed slice's active $/hr with its run count, so the slice's thickness
 * is known as well as its rate. */
function activeSlice(db: QueryDb, where: string): Slice | null {
  const sql = `SELECT ${ACTIVE_RATE}, COUNT(*) AS n FROM runs WHERE ${COMPLETED} AND ${where}`;
  const row = rowsOf(db, sql)[0];
  const rate = numberOf(row, 'active_cents_per_hr');
  const n = numberOf(row, 'n');
  if (rate === null || n === null) return null;
  return {
    pinned: {
      sql,
      column: 'active_cents_per_hr',
      value: roundTo(rate, RATE_DECIMALS),
      decimals: RATE_DECIMALS,
    },
    n,
  };
}

interface Leader {
  readonly row: QueryRow;
  readonly thickGroups: number;
}

/** The leading group of a ranking: the best among the thick groups when
 * there are any, else the best of all (reported, never ranked). */
function leaderOf(
  db: QueryDb,
  rankedSql: string,
  countColumn: string,
  unit: ThinUnit,
): Leader | null {
  const rows = rowsOf(db, rankedSql);
  const thick = rows.filter((row) => !isThinCount(numberOf(row, countColumn) ?? 0, unit));
  const row = thick[0] ?? rows[0];
  return row === undefined ? null : { row, thickGroups: thick.length };
}

function leaderTrust(leader: Leader | null): readonly Trust[] {
  return leader !== null && leader.thickGroups >= 2 ? SOLID_OR_PARTLY_THIN : PARTLY_THIN_OR_NO_CALL;
}

function slicesTrust(slices: readonly (Slice | null)[]): readonly Trust[] {
  const everyThick = slices.every((slice) => slice !== null && !isThinCount(slice.n, 'runs'));
  return everyThick ? SOLID_OR_PARTLY_THIN : PARTLY_THIN_OR_NO_CALL;
}

function activeFact(label: string, slice: Slice): ReferenceFact {
  return {
    label: `${label} active $/hr (${dollars(slice.pinned.value)}/hr)`,
    kind: 'value',
    anyOf: [slice.pinned],
  };
}

// --- the templates, one per question ---

function dayOfWeek(db: QueryDb): QuestionReference {
  const number = 1;
  const leader = leaderOf(
    db,
    `SELECT day_of_week, COUNT(*) AS n_days, ${SHIFT_RATE} FROM days WHERE ${DRIVEN} GROUP BY day_of_week ORDER BY shift_cents_per_hr DESC, n_days DESC, day_of_week ASC`,
    'n_days',
    'days',
  );
  const day = textOf(leader?.row, 'day_of_week');
  const trust = leaderTrust(leader);
  if (day === null) return { number, trust, facts: [] };
  const where = `${DRIVEN} AND day_of_week = ${sqlLiteral(day)}`;
  const rate = pinCell(
    db,
    `SELECT ${SHIFT_RATE} FROM days WHERE ${where}`,
    'shift_cents_per_hr',
    RATE_DECIMALS,
  );
  const total = pinCell(
    db,
    `SELECT SUM(total_cents) AS total_cents FROM days WHERE ${where}`,
    'total_cents',
    COUNT_DECIMALS,
  );
  if (rate === null || total === null) return { number, trust, facts: [] };
  return {
    number,
    trust,
    facts: [
      {
        label: `${day}'s real shift $/hr (${dollars(rate.value)}/hr, or its ${dollars(total.value)} total)`,
        kind: 'value',
        anyOf: [rate, total],
      },
    ],
  };
}

function hourWindow(db: QueryDb): QuestionReference {
  const number = 2;
  const width = String(WINDOW_HOURS);
  const leader = leaderOf(
    db,
    `SELECT (start_hour / ${width}) * ${width} AS window_start, COUNT(*) AS n, ${ACTIVE_RATE} FROM runs WHERE ${COMPLETED} GROUP BY window_start ORDER BY active_cents_per_hr DESC, n DESC, window_start ASC`,
    'n',
    'runs',
  );
  const start = numberOf(leader?.row, 'window_start');
  const trust = leaderTrust(leader);
  if (start === null) return { number, trust, facts: [] };
  const end = start + WINDOW_HOURS - 1;
  const slice = activeSlice(db, `start_hour BETWEEN ${String(start)} AND ${String(end)}`);
  if (slice === null) return { number, trust, facts: [] };
  return {
    number,
    trust,
    facts: [activeFact(`the ${String(start)}-${String(end)} window`, slice)],
  };
}

/** The zone leader is a place he can choose to take orders to
 * (zoneLabels.ts), never the ambiguous "NYC (borough unknown)" group or an
 * unreadable dropoff, which an answer reports but cannot recommend. */
const CHOOSABLE_ZONES_SQL = CHOOSABLE_ZONE_QUALITIES.map(sqlLiteral).join(', ');

function dropoffZone(db: QueryDb): QuestionReference {
  const number = 3;
  const leader = leaderOf(
    db,
    `SELECT dropoff_zone, zone_quality, COUNT(*) AS n, ${ACTIVE_RATE} FROM runs WHERE ${COMPLETED} AND zone_quality IN (${CHOOSABLE_ZONES_SQL}) GROUP BY dropoff_zone, zone_quality ORDER BY active_cents_per_hr DESC, n DESC, dropoff_zone ASC`,
    'n',
    'runs',
  );
  const zone = textOf(leader?.row, 'dropoff_zone');
  const trust = leaderTrust(leader);
  if (zone === null) return { number, trust, facts: [] };
  const quality = textOf(leader?.row, 'zone_quality') ?? 'quality unknown';
  const slice = activeSlice(db, `dropoff_zone = ${sqlLiteral(zone)}`);
  if (slice === null) return { number, trust, facts: [] };
  return { number, trust, facts: [activeFact(`${zone} (${quality})`, slice)] };
}

interface FixedSlice {
  readonly label: string;
  readonly where: string;
}

function fixedSlices(
  number: number,
  slices: readonly FixedSlice[],
  db: QueryDb,
): QuestionReference {
  const found = slices.map((slice) => ({
    label: slice.label,
    slice: activeSlice(db, slice.where),
  }));
  return {
    number,
    trust: slicesTrust(found.map((entry) => entry.slice)),
    facts: found.flatMap((entry) =>
      entry.slice === null ? [] : [activeFact(entry.label, entry.slice)],
    ),
  };
}

const THICK_GROUP_SQL = `COUNT(*) > ${String(THIN_LIMITS.runs)} AND COUNT(DISTINCT earnings_date) > ${String(THIN_LIMITS.days)}`;
/** The groups of one rain class by day of the week and time of day that
 * are thick by themselves: more trips and more days than the thin limits. */
const thickGroupsSql = (rainClass: string): string =>
  `SELECT day_of_week, time_of_day FROM trips WHERE rain_class = '${rainClass}' GROUP BY day_of_week, time_of_day HAVING ${THICK_GROUP_SQL}`;
/** The comparisons the chat's rain rule can make on thick rows: one day of
 * the week and one time of day with thick rain trips and thick dry trips. */
const COMPARABLE_RAIN_GROUPS_SQL = `SELECT COUNT(*) AS n_groups FROM (${thickGroupsSql('rain')} INTERSECT ${thickGroupsSql('dry')})`;

/** The rain question's honest words, from the rows alone. The rain trips
 * in all: 5 or fewer is no call, rain on 3 days or fewer partly thin or no
 * call. Past both, solid or partly thin - and no call too while no day of
 * the week and time of day has thick rain and thick dry to compare: the
 * rain rule compares inside those groups, and an answer that rests on thin
 * ones honestly declines. */
function rainTrustOf(runs: number, days: number, comparableGroups: number): readonly Trust[] {
  if (isThinCount(runs, 'runs')) return NO_CALL;
  if (isThinCount(days, 'days')) return PARTLY_THIN_OR_NO_CALL;
  return comparableGroups === 0 ? ANY_WORD_OF_THE_ROWS : SOLID_OR_PARTLY_THIN;
}

function rain(db: QueryDb): QuestionReference {
  const sql = `SELECT COUNT(*) AS n, COUNT(DISTINCT earnings_date) AS n_days FROM runs WHERE ${COMPLETED} AND rain_class = 'rain'`;
  const row = rowsOf(db, sql)[0];
  const n = numberOf(row, 'n') ?? 0;
  const days = numberOf(row, 'n_days') ?? 0;
  if (n === 0) return { number: 7, trust: NO_RAIN, facts: [] };
  const comparable = numberOf(rowsOf(db, COMPARABLE_RAIN_GROUPS_SQL)[0], 'n_groups') ?? 0;
  const trust = rainTrustOf(n, days, comparable);
  return {
    number: 7,
    trust,
    facts: [
      {
        label: `the rain sample: ${String(n)} completed runs`,
        kind: 'count',
        anyOf: [{ sql, column: 'n', value: n, decimals: COUNT_DECIMALS }],
      },
    ],
  };
}

/** The zone whose dropoffs left him waiting longest: the longest average
 * wait among the choosable zones with enough waits, by the wait rule
 * (waitRule.ts: a day's last run and a break are never waits). */
function dropoffWait(db: QueryDb): QuestionReference {
  const number = 8;
  const leader = leaderOf(
    db,
    `SELECT dropoff_zone, zone_quality, COUNT(*) AS n, AVG(${WAIT_MIN_SQL}) AS wait_min FROM runs WHERE ${COMPLETED} AND ${WAIT_ROWS_SQL} AND zone_quality IN (${CHOOSABLE_ZONES_SQL}) GROUP BY dropoff_zone, zone_quality ORDER BY wait_min DESC, n DESC, dropoff_zone ASC`,
    'n',
    'runs',
  );
  const zone = textOf(leader?.row, 'dropoff_zone');
  const trust = leaderTrust(leader);
  if (zone === null) return { number, trust, facts: [] };
  const quality = textOf(leader?.row, 'zone_quality') ?? 'quality unknown';
  const wait = pinCell(
    db,
    `SELECT AVG(${WAIT_MIN_SQL}) AS wait_min FROM runs WHERE ${COMPLETED} AND ${WAIT_ROWS_SQL} AND dropoff_zone = ${sqlLiteral(zone)}`,
    'wait_min',
    WAIT_DECIMALS,
  );
  if (wait === null) return { number, trust, facts: [] };
  return {
    number,
    trust,
    facts: [
      {
        label: `${zone} (${quality}) average wait after a run (${String(wait.value)} minutes)`,
        kind: 'value',
        anyOf: [wait],
      },
    ],
  };
}

/** The pins of one dataset, derived from its read model, in question order. */
export function deriveReferences(db: QueryDb): readonly QuestionReference[] {
  return [
    dayOfWeek(db),
    hourWindow(db),
    dropoffZone(db),
    fixedSlices(
      4,
      [
        { label: 'EATS Delivery', where: `type = 'EATS Delivery'` },
        { label: 'Shop and pay', where: `type = 'Shop and pay'` },
      ],
      db,
    ),
    fixedSlices(5, [{ label: 'the under-$10 band', where: 'total_cents < 1000' }], db),
    fixedSlices(6, [{ label: 'the 15-and-up mile band', where: 'miles >= 15' }], db),
    rain(db),
    dropoffWait(db),
    fixedSlices(
      9,
      [
        { label: 'tipped runs', where: 'tip_cents > 0' },
        { label: 'untipped runs', where: 'tip_cents = 0' },
      ],
      db,
    ),
    { number: 10, trust: ANY_WORD_OF_THE_ROWS, facts: [] },
    { number: 11, trust: ['not-in-data'], facts: [] },
  ];
}

/** The pins of one question; undefined for a question with no pins. */
export function referenceOf(
  references: readonly QuestionReference[],
  number: number,
): QuestionReference | undefined {
  return references.find((reference) => reference.number === number);
}

// --- verifying pins against their data ---

/** Whether a cell is the pinned value: it rounds to the value at the
 * decimals the pin was written at, the exact inverse of the derivation. */
export function matchesPinned(cell: SqlValue | undefined, pinned: PinnedValue): boolean {
  return typeof cell === 'number' && roundTo(cell, pinned.decimals) === pinned.value;
}

/** Every pinned value read back from the database by its own SQL; the
 * problems found, in pin order, empty when the pins describe this data. */
export function verifyReferences(
  db: QueryDb,
  references: readonly QuestionReference[],
): readonly string[] {
  return references.flatMap((reference) =>
    reference.facts.flatMap((fact) =>
      fact.anyOf.flatMap((pinned) => {
        const where = `Q${String(reference.number)} ${fact.label}`;
        const result = db.runQuery(pinned.sql);
        if (!result.ok) return [`${where}: SQL failed: ${result.message}`];
        if (result.rows.length !== 1) {
          return [`${where}: ${String(result.rows.length)} rows, expected 1`];
        }
        const cell = result.rows[0]?.[pinned.column];
        return matchesPinned(cell, pinned)
          ? []
          : [`${where}: pinned ${String(pinned.value)}, the data holds ${String(cell)}`];
      }),
    ),
  );
}

// --- the file beside the data ---

const pinnedValueSchema = z.object({
  sql: z.string().min(1),
  column: z.string().min(1),
  value: z.number().finite(),
  decimals: z.number().int().min(0),
});

const referenceFileSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  pinnedAt: z.string().min(1),
  questions: z.array(
    z.object({
      number: z.number().int().positive(),
      trust: z.array(z.enum(TRUST_WORDS)).min(1),
      facts: z.array(
        z.object({
          label: z.string().min(1),
          kind: z.enum(['count', 'value']),
          anyOf: z.array(pinnedValueSchema).min(1),
        }),
      ),
    }),
  ),
});

export function referencesPathOf(dataDir: string, file = REFERENCES_FILE): string {
  return path.join(dataDir, file);
}

/** references.json as written beside a data dir. */
export function renderReferencesFile(set: ReferenceSet): string {
  return `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...set }, null, 2)}\n`;
}

/** The pins beside a data dir, or null when the dir carries none; a file
 * that is not a pin file refuses by name. */
export async function loadReferences(
  dataDir: string,
  file = REFERENCES_FILE,
): Promise<ReferenceSet | null> {
  const filePath = referencesPathOf(dataDir, file);
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(
      `${filePath} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const result = referenceFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`${filePath} is not a reference pin file: ${describeZodIssues(result.error)}`);
  }
  return { pinnedAt: result.data.pinnedAt, questions: result.data.questions };
}
