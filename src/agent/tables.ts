import { DAY_START_MIN, MINUTES_PER_HOUR } from '../dayBoundary.js';
import { BREAK_GAP_MIN, WAIT_MIN_SQL, WAIT_ROWS_SQL } from './waitRule.js';
import type { DayRow, RunRow, WeekRow } from './dataset.js';

// The single column declaration of the read model: name, SQL type, and a
// one-line meaning for each column of the three tables. Both the CREATE
// TABLE statements and the schema section of the system prompt are generated
// from it, so the database and the model's description of it can never list
// different columns, and the row types (dataset.ts) are mapped over so a
// column added to a row must be declared here before anything compiles.

export type SqlType = 'TEXT' | 'INTEGER' | 'REAL';

export interface ColumnSpec {
  readonly type: SqlType;
  /** One line, written for the model. */
  readonly meaning: string;
}

/** Every key of a row type, declared. */
export type TableColumns<Row> = { readonly [K in keyof Row]: ColumnSpec };

export interface TableSpec<Row> {
  readonly name: string;
  readonly grain: string;
  readonly columns: TableColumns<Row>;
}

/** The day boundary as the model reads it, from the one constant that cuts
 * the day (dayBoundary.ts), so the description cannot drift. */
const DAY_START_LABEL = `${String(DAY_START_MIN / MINUTES_PER_HOUR)} AM`;

/** The count column an aggregate query must return (sample-size guard). */
export const RUN_COUNT_COLUMN = 'n';
export const DAY_COUNT_COLUMN = 'n_days';

const text = (meaning: string): ColumnSpec => ({ type: 'TEXT', meaning });
const integer = (meaning: string): ColumnSpec => ({ type: 'INTEGER', meaning });
const real = (meaning: string): ColumnSpec => ({ type: 'REAL', meaning });

export const RUNS_TABLE: TableSpec<RunRow> = {
  name: 'runs',
  grain: 'one accepted offer',
  columns: {
    run_id: integer(
      'position in this dataset (by earnings day, then start); a handle for this session only',
    ),
    earnings_date: text(
      `YYYY-MM-DD, the day the app files the run under (its shift day, cut ${DAY_START_LABEL} to ${DAY_START_LABEL} by this dataset)`,
    ),
    day_of_week: text('Mon..Sun of earnings_date'),
    calendar_date: text(
      'YYYY-MM-DD the start time really fell on: earnings_date, or the day after for a spillover run',
    ),
    start_time: text('clock label as the app shows it, e.g. 7:02 PM'),
    start_minute: integer('minutes after midnight of calendar_date, 0-1439'),
    start_hour: integer('clock hour of the start, 0-23'),
    is_spillover: integer(
      `1 when the start is after midnight but before ${DAY_START_LABEL}, so the run is filed under the prior evening's earnings day (the app's own day starts at ${DAY_START_LABEL})`,
    ),
    merchant: text(
      'store name, or the pickup address when the app printed one (most canceled runs)',
    ),
    type: text('offer type as shown, e.g. EATS Delivery, Shop and pay'),
    status: text(
      'completed, customer_canceled_paid, driver_canceled, or unfulfilled (accepted, listed at $0, never delivered)',
    ),
    duration_min: integer('minutes from start to dropoff; 0 for a cancel'),
    miles: real('miles driven on the run'),
    total_cents: integer(
      'payout including tip; a toll reimbursement is inside it only where toll_cents says so',
    ),
    tip_cents: integer('tip inside total_cents'),
    toll_cents: integer(
      'toll reimbursement, not earnings: paid beside total_cents (not in it) on a trip pulled from the website, whose card lists it under Refunds; inside total_cents on a row read from the app',
    ),
    dropoff_address: text('dropoff as the app prints it; Unknown on most cancels'),
    dropoff_zone: text(
      'locality where the run ended, read from dropoff_address; NULL when it could not be read',
    ),
    zone_quality: text(
      'how fine dropoff_zone is: neighborhood, borough-wide (e.g. all of Brooklyn), ambiguous (NYC, borough unknown), or unverified (a locality never seen before: reported, never recommended); NULL exactly when dropoff_zone is NULL',
    ),
    pickup_zone: text(
      'locality of the pickup address in merchant; NULL when merchant is a store name',
    ),
    gap_to_next_min: integer(
      "minutes from this run's end to the next run's start on the same earnings day; NULL for the day's last run; negative when the next offer was accepted before this run ended",
    ),
    precip_mm: real(
      'precipitation over the clock hours the run drove, mm (drizzle included); NULL without weather',
    ),
    rain_class: text(
      'wettest hour the run drove: dry, drizzle (model-only, often measured dry), snow, or rain; NULL without weather',
    ),
    temp_f: real('air temperature at the close of the first hour driven; NULL without weather'),
    apparent_f: real('feels-like temperature, same reading; NULL without weather'),
    wind_mph: real('wind speed, same reading; NULL without weather'),
  },
};

export const DAYS_TABLE: TableSpec<DayRow> = {
  name: 'days',
  grain: 'one earnings day',
  columns: {
    date: text('YYYY-MM-DD earnings day (joins runs.earnings_date)'),
    day_of_week: text('Mon..Sun'),
    online_min: integer(
      'minutes online in the app that day; NULL when they were never captured (the day keeps its pay and trips, is not in day_rates and has no per-hour-online rate: unknown, never 0)',
    ),
    active_min: integer('minutes on a run that day; NULL with online_min'),
    dead_min: integer('online_min - active_min: minutes online with no run; NULL with online_min'),
    uber_trip_count: integer("the app's trip count (a run bundles one or more trips)"),
    completed_runs: integer('runs completed that day'),
    net_fare_cents: integer('fares before tips'),
    other_earnings_cents: integer('promotions and other non-fare pay'),
    tip_cents: integer('tips'),
    total_cents: integer('net_fare_cents + other_earnings_cents + tip_cents'),
    shift_precip_mm: real(
      `precipitation over the 24 hours of the shift window (${DAY_START_LABEL} to ${DAY_START_LABEL}), mm; NULL unless every hour is stored`,
    ),
    shift_rain_hours: integer(
      'hours of the shift window classed rain; NULL unless every hour is stored',
    ),
    shift_drizzle_hours: integer(
      'hours of the shift window classed drizzle (model-only); NULL unless every hour is stored',
    ),
  },
};

export const WEEKS_TABLE: TableSpec<WeekRow> = {
  name: 'weeks',
  grain: 'one pay week',
  columns: {
    week_start: text('YYYY-MM-DD first day of the pay week'),
    week_end: text('YYYY-MM-DD last day of the pay week'),
    online_min: integer(
      'minutes online over the week; NULL when any of its days has none captured (never divide the week pay by it then)',
    ),
    active_min: integer('minutes on a run over the week; NULL with online_min'),
    uber_trip_count: integer("the app's trip count for the week"),
    net_fare_cents: integer('fares before tips'),
    other_earnings_cents: integer('promotions and other non-fare pay, incl. lagged adjustments'),
    tip_cents: integer('tips'),
    total_cents: integer('net_fare_cents + other_earnings_cents + tip_cents'),
    points: integer("the app's reward points for the week"),
  },
};

export const TABLES = [RUNS_TABLE, DAYS_TABLE, WEEKS_TABLE] as const;

/** The standing rules the model needs beside the columns. */
const SCHEMA_RULES = [
  'Money is in integer cents in every *_cents column.',
  'Not known is NULL in every column (an unreadable zone, missing weather, the last run of a day): test it with IS NULL / IS NOT NULL, because = and != never match NULL, so a != filter neither matches nor counts the unknown rows.',
  'gap_to_next_min is negative when the next offer was accepted before this run ended (stacked offers); dead time between runs is MAX(gap_to_next_min, 0), never the raw sum.',
  `The wait after a run, which is also his dead time or downtime after a trip (what a dropoff, a trip type or a mileage band leaves behind it), is one reading, the waits view: ${WAIT_MIN_SQL} over the completed runs WHERE ${WAIT_ROWS_SQL}. A NULL gap is the day's last run (the end of the shift, never a wait) and a gap over ${String(BREAK_GAP_MIN)} minutes is a break between stints, not a wait; both are left out and their count is stated, never averaged in.`,
  'Keep queries bounded: no unbounded recursive CTE and no many-way cross join; a query that never finishes cannot be interrupted.',
  'String literals take single quotes (\'EATS Delivery\'); double quotes name a column, so "evening" is an unknown column, not a label.',
  `Every aggregate or GROUP BY query returns its sample size: COUNT(*) AS ${RUN_COUNT_COLUMN} per group (runs) or COUNT(*) AS ${DAY_COUNT_COLUMN} (days); a row-level listing that uses an aggregate or window adds COUNT(*) OVER () AS ${RUN_COUNT_COLUMN}; the tool reads any MAX( or MIN( as an aggregate, the two-argument scalar form included, so a listing using MAX(gap_to_next_min, 0) needs it too. Groups at or under the thin limit (the sample-size rule states it; a row with both counts is thin when either is) are reported, never ranked. Every aggregate result comes back with its totals (n_total, groups, thin_groups), cells you may state as they are.`,
];

export function columnNamesOf(table: TableSpec<unknown>): readonly string[] {
  return Object.keys(table.columns);
}

function columnSpecsOf(table: TableSpec<unknown>): readonly (readonly [string, ColumnSpec])[] {
  return Object.entries(table.columns as Readonly<Record<string, ColumnSpec>>);
}

/** `CREATE TABLE name (col TYPE, ...)` with every column in declaration order. */
export function ddlOf(table: TableSpec<unknown>): string {
  const columns = columnSpecsOf(table).map(([name, spec]) => `${name} ${spec.type}`);
  return `CREATE TABLE ${table.name} (${columns.join(', ')})`;
}

function tableTextOf(table: TableSpec<unknown>): string {
  const lines = columnSpecsOf(table).map(
    ([name, spec]) => `  ${name} ${spec.type} - ${spec.meaning}`,
  );
  return [`${table.name} - ${table.grain}`, ...lines].join('\n');
}

/** The schema section of the system prompt: every table, every column, and
 * the standing rules. The query tool's description. */
export function schemaTextOf(tables: readonly TableSpec<unknown>[]): string {
  const rules = SCHEMA_RULES.map((rule) => `- ${rule}`).join('\n');
  return [
    'Tables (SQLite, read-only; one SELECT per query):',
    ...tables.map(tableTextOf),
    `Rules:\n${rules}`,
  ].join('\n\n');
}
