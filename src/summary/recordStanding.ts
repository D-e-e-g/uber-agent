import { isThinCount } from '../agent/sampleSize.js';
import { MIN_RANKED, type GroupFigures, type RankedGroup, type Ranking } from './rankings.js';

// His record updated with the week (his round 9 of 2026-11-22: "after
// every week there should be an update on the summary of all the data in
// aggregate ... where do I make the most now"). Worked out by code, so the
// model never ranks two groups itself.
//
// - the leader: the top of the ranking over his whole record, the week
//   included. Fewer than MIN_RANKED groups is no ranking, so no leader.
// - what the week changed: the same groups ranked as they stood before the
//   week began (each on its record before it, when that rests on more than
//   the thin limit of trips), held against the ranking with the week. A
//   change is the old leader when it no longer leads, and any group in the
//   top TOP_PLACES now that was not there before: new to the ranking, or
//   moved up. Moves below the top are not news.

/** How far down the ranking a move is worth a sentence. */
export const TOP_PLACES = 3;

export interface PlaceChange {
  readonly group: RankedGroup;
  /** Its place before the week, 1 the best; null when it was not ranked. */
  readonly before: number | null;
  readonly now: number;
}

export interface RecordStanding {
  /** Null when the record has no ranking. */
  readonly leader: RankedGroup | null;
  /** Null when there is no ranking, now or before the week, to compare. */
  readonly changes: readonly PlaceChange[] | null;
}

/** The figures when they rest on more than the thin limit of trips; null
 * otherwise, so a thin rate cannot be read by mistake. */
export function thickOf(figures: GroupFigures | null): GroupFigures | null {
  return figures !== null && !isThinCount(figures.trips, 'runs') ? figures : null;
}

/** The ranking's own order (rankings.ts), on the record before the week. */
function byRecordBefore(a: RankedGroup, b: RankedGroup): number {
  return (
    (b.before?.perHrOnTripCents ?? 0) - (a.before?.perHrOnTripCents ?? 0) ||
    (b.before?.trips ?? 0) - (a.before?.trips ?? 0) ||
    (a.name ?? '').localeCompare(b.name ?? '')
  );
}

function changesOf(
  now: readonly RankedGroup[],
  before: readonly RankedGroup[],
): readonly PlaceChange[] {
  const placeOf = (list: readonly RankedGroup[], group: RankedGroup): number | null =>
    list.includes(group) ? list.indexOf(group) + 1 : null;
  const changeOf = (group: RankedGroup): PlaceChange => ({
    group,
    before: placeOf(before, group),
    now: now.indexOf(group) + 1,
  });
  const [oldLeader] = before;
  const wasAtTheTop = (group: RankedGroup): boolean =>
    (placeOf(before, group) ?? TOP_PLACES + 1) <= TOP_PLACES;
  return [
    ...(oldLeader === undefined || oldLeader === now[0] ? [] : [changeOf(oldLeader)]),
    ...now
      .slice(0, TOP_PLACES)
      .filter((group) => !wasAtTheTop(group))
      .map(changeOf),
  ];
}

export function recordStandingOf(ranking: Ranking): RecordStanding {
  const now = ranking.ranked;
  if (now.length < MIN_RANKED) return { leader: null, changes: null };
  const before = now.filter((group) => thickOf(group.before) !== null).sort(byRecordBefore);
  return {
    leader: now[0] ?? null,
    changes: before.length < MIN_RANKED ? null : changesOf(now, before),
  };
}
