import { isThinCount } from '../agent/sampleSize.js';
import { MIN_RANKED, type GroupFigures, type RankedGroup, type Ranking } from './rankings.js';

// How one dimension's groups stood in the week alone (his notes on PR 15,
// 2026-11-22: "it is a weekly summary", so each answer should carry this
// week's own picture beside the all-time one). Worked out by code, so the
// model never compares two groups itself.
//
// - the week's ranking: the ranked groups with more than the thin limit of
//   trips in the week, by the week's own pay for each hour on a trip. Fewer
//   than MIN_RANKED of them is no ranking, the rule the record's ranking
//   keeps.
// - the most dollars: the group the week's money came from most, over every
//   group he can choose (ranked or too thin to rate). A total is not a
//   rate, so the thin limit does not apply to it: it says where the money
//   came from, not where it pays best.

export interface WeekStanding {
  /** The groups thick in the week, best week rate first. */
  readonly thick: readonly RankedGroup[];
  /** Whether `thick` is a ranking (MIN_RANKED or more). */
  readonly isRanked: boolean;
  /** The group with the most dollars this week; null when none had a trip. */
  readonly mostDollars: RankedGroup | null;
}

/** The figures when they rest on more than the thin limit of trips; null
 * otherwise, so a thin rate cannot be read by mistake. */
export function thickOf(figures: GroupFigures | null): GroupFigures | null {
  return figures !== null && !isThinCount(figures.trips, 'runs') ? figures : null;
}

function byNumberThenName(
  numberOf: (group: RankedGroup) => number,
): (a: RankedGroup, b: RankedGroup) => number {
  return (a, b) => numberOf(b) - numberOf(a) || (a.name ?? '').localeCompare(b.name ?? '');
}

export function weekStandingOf(ranking: Ranking): WeekStanding {
  const weekRateOf = (group: RankedGroup): number | null =>
    thickOf(group.week)?.perHrOnTripCents ?? null;
  const thick = ranking.ranked
    .filter((group) => weekRateOf(group) !== null)
    .sort(byNumberThenName((group) => weekRateOf(group) ?? 0));
  const [mostDollars = null] = [...ranking.ranked, ...ranking.thin]
    .filter((group) => group.week !== null)
    .sort(byNumberThenName((group) => group.week?.totalCents ?? 0));
  return { thick, isRanked: thick.length >= MIN_RANKED, mostDollars };
}
