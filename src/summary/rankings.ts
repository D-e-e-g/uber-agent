import { measureExpressionOf } from '../agent/meaning.js';
import type { QueryDb, QueryRow } from '../agent/queryDb.js';
import { isThinCount } from '../agent/sampleSize.js';
import { CHOOSABLE_ZONE_QUALITIES } from '../agent/zoneLabels.js';
import {
  allRowsOf,
  beforeWeekSql,
  inWeekSql,
  numberOf,
  textOf,
  throughWeekSql,
  wholeOf,
} from './read.js';

// The rankings of the weekly summary (sections 3 to 5): where, which trip
// type and which time of day pay the most for each hour on a trip.
//
// Vocabulary
// - dimension: what the trips are grouped by: the dropoff zone, the trip
//   type, or his time-of-day band.
// - the record: every trip up to the end of the week asked for (his D3 of
//   2026-11-19). A week alone is too thin to rank on, zones above all, so
//   the ranking is over the record and the week's own figure sits beside.
// - ranked: a group thick on the record (over the thin limit of
//   sampleSize.ts), in rate order. A thin group is reported, never ranked,
//   however well it paid.
// - apart: a zone he cannot choose to take orders to (zoneLabels.ts: the
//   borough is unknown, the locality was never seen before, or the app
//   printed no dropoff). Reported, never ranked, thick or not.
// - the rate is per_hr_on_trip (agent/meaning.ts), the only per-hour rate
//   that exists below a day (the grain rule); the before-tips rate is read
//   beside it because that is the bar an offer is held against.

export type RankingDimension = 'zone' | 'type' | 'band';

const GROUP_COLUMNS: Readonly<Record<RankingDimension, string>> = {
  zone: 'dropoff_zone AS name, zone_quality AS quality',
  type: 'type AS name, NULL AS quality',
  band: 'time_of_day AS name, NULL AS quality',
};
const GROUP_BY: Readonly<Record<RankingDimension, string>> = {
  zone: 'dropoff_zone, zone_quality',
  type: 'type',
  band: 'time_of_day',
};

/** A ranking takes two thick groups; one alone has nothing to lead. */
export const MIN_RANKED = 2;

export interface GroupFigures {
  readonly trips: number;
  /** Cents for each hour on a trip, unrounded. */
  readonly perHrOnTripCents: number | null;
  /** The same with tips left out: the bar for an offer. */
  readonly perHrOnTripNoTipCents: number | null;
  readonly totalCents: number;
}

export interface RankedGroup {
  /** The zone, type or band; null is a dropoff no zone was read from. */
  readonly name: string | null;
  /** How fine a zone is; null for a type, a band or a dropoff with no zone. */
  readonly quality: string | null;
  readonly record: GroupFigures;
  /** The week's own figures; null when the group had no trip that week. */
  readonly week: GroupFigures | null;
  /** The record before the week began: what was usual for the group (his
   * G1 of 2026-11-21: a big week must not pull its own usual toward
   * itself). Null when the group had no trip before it. */
  readonly before: GroupFigures | null;
}

export interface Ranking {
  /** Thick on the record, best rate first. */
  readonly ranked: readonly RankedGroup[];
  /** Thin on the record: reported, most trips first, never ranked. */
  readonly thin: readonly RankedGroup[];
  /** Zones he cannot choose: reported, most trips first, never ranked. */
  readonly apart: readonly RankedGroup[];
}

function groupsSql(dimension: RankingDimension, where: string): string {
  return `SELECT ${GROUP_COLUMNS[dimension]}, COUNT(*) AS n, ${measureExpressionOf('per_hr_on_trip')} AS per_hr_on_trip, ${measureExpressionOf('per_hr_on_trip_no_tip')} AS per_hr_on_trip_no_tip, SUM(total_cents) AS total_cents FROM trips WHERE ${where} GROUP BY ${GROUP_BY[dimension]} ORDER BY per_hr_on_trip DESC, n DESC, name ASC`;
}

function figuresOf(row: QueryRow): GroupFigures {
  return {
    trips: wholeOf(row, 'n'),
    perHrOnTripCents: numberOf(row, 'per_hr_on_trip'),
    perHrOnTripNoTipCents: numberOf(row, 'per_hr_on_trip_no_tip'),
    totalCents: wholeOf(row, 'total_cents'),
  };
}

/** A group's identity within a dimension: its name and, for a zone, its
 * quality. */
function keyOf(row: QueryRow): string {
  return JSON.stringify([textOf(row, 'name'), textOf(row, 'quality')]);
}

function isChoosable(dimension: RankingDimension, group: RankedGroup): boolean {
  if (dimension !== 'zone') return true;
  return (CHOOSABLE_ZONE_QUALITIES as readonly (string | null)[]).includes(group.quality);
}

/** Most trips first, then by name, a dropoff with no zone last: the order of
 * the groups that are reported and never put in rate order. */
function byTripsThenName(a: RankedGroup, b: RankedGroup): number {
  if (a.record.trips !== b.record.trips) return b.record.trips - a.record.trips;
  if (a.name === null || b.name === null) return a.name === null ? 1 : -1;
  return a.name.localeCompare(b.name);
}

/** One dimension's ranking over the record that ends with the week, the
 * week's own figures beside each group. */
export function rankingOf(db: QueryDb, dimension: RankingDimension, weekStart: string): Ranking {
  const weekRows = allRowsOf(db, groupsSql(dimension, inWeekSql('earnings_date', weekStart)));
  const weekByKey = new Map(weekRows.map((row) => [keyOf(row), figuresOf(row)]));
  const beforeRows = allRowsOf(db, groupsSql(dimension, beforeWeekSql('earnings_date', weekStart)));
  const beforeByKey = new Map(beforeRows.map((row) => [keyOf(row), figuresOf(row)]));
  const groups = allRowsOf(
    db,
    groupsSql(dimension, throughWeekSql('earnings_date', weekStart)),
  ).map((row): RankedGroup => ({
    name: textOf(row, 'name'),
    quality: textOf(row, 'quality'),
    record: figuresOf(row),
    week: weekByKey.get(keyOf(row)) ?? null,
    before: beforeByKey.get(keyOf(row)) ?? null,
  }));
  const choosable = groups.filter((group) => isChoosable(dimension, group));
  const isThin = (group: RankedGroup): boolean => isThinCount(group.record.trips, 'runs');
  return {
    ranked: choosable.filter((group) => !isThin(group)),
    thin: choosable.filter(isThin).sort(byTripsThenName),
    apart: groups.filter((group) => !isChoosable(dimension, group)).sort(byTripsThenName),
  };
}
