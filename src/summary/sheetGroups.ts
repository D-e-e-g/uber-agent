import { THIN_LIMITS } from '../agent/sampleSize.js';
import { changeOf, type Change } from './change.js';
import type { GroupStatus, SheetGroup } from './factSheet.js';
import {
  MIN_RANKED,
  type GroupFigures,
  type RankedGroup,
  type Ranking,
  type RankingDimension,
} from './rankings.js';
import {
  countFact,
  gapFacts,
  heading,
  moneyFact,
  note,
  rateFacts,
  STANDS_OUT_PERCENT,
  type Draft,
  type FactDraft,
} from './sheetDrafts.js';
import { thickOf, weekStandingOf, type WeekStanding } from './weekStanding.js';
import { counted, groupNameOf, MAX_REPORTED_NAMED } from './words.js';

// The zones, trip types and times of day of a fact sheet (factSheet.ts):
// each ranked group with its record, its week and its gap from usual, the
// groups that are only reported, and what the week alone held for the
// dimension (weekStanding.ts).

/** The words of a group's week facts, which the sheet's week picture and a
 * gap's two figures are found by. */
export const GROUP_WEEK_RATE = 'pay for each hour on a trip, this week';
export const GROUP_WEEK_DOLLARS = 'dollars this week';
export const GROUP_WEEK_TRIPS = 'trips this week';
const GROUP_USUAL_RATE = 'pay for each hour on a trip, usual before this week';

const STANDS_OUT_HINT = `${String(STANDS_OUT_PERCENT)}% or more from its usual: worth pointing out`;
const HELD_UP_HINT = 'held up this week (at or above its usual): a candidate for keep doing';

interface DimensionWords {
  readonly dimension: RankingDimension;
  readonly heading: string;
  /** One group, in "your best-paying ...". */
  readonly singular: string;
  readonly plural: string;
  readonly showsBeforeTips: boolean;
}

export const DIMENSIONS: readonly DimensionWords[] = [
  {
    dimension: 'zone',
    heading: 'ZONES (a zone is where a trip ended), by pay for each hour on a trip on your record',
    singular: 'zone',
    plural: 'zones',
    showsBeforeTips: false,
  },
  {
    dimension: 'type',
    heading: 'TRIP TYPES, by pay for each hour on a trip on your record',
    singular: 'trip type',
    plural: 'trip types',
    showsBeforeTips: true,
  },
  {
    dimension: 'band',
    heading:
      'TIMES OF DAY (the hours a trip started in), by pay for each hour on a trip on your record',
    singular: 'time of day',
    plural: 'times of day',
    showsBeforeTips: false,
  },
];

/** Brackets closing a name: "NYC (borough unknown)". */
const CLOSING_BRACKETS_PATTERN = /\s*\([^()]*\)\s*$/;

/** A group's name as a sentence says it: the zone, type or band alone, any
 * closing brackets left off. */
function saidAsOf(group: RankedGroup): string {
  return (group.name ?? groupNameOf(group)).replace(CLOSING_BRACKETS_PATTERN, '');
}

function isThick(figures: GroupFigures | null): boolean {
  return thickOf(figures) !== null;
}

function tripsFact(says: string, trips: number): FactDraft {
  return countFact(says, trips, 'trip');
}

/** How far a group's week rate is from its usual; null when either rests
 * on too few trips to be a rate. */
function usualGapOf(group: RankedGroup): Change | null {
  return changeOf(
    thickOf(group.week)?.perHrOnTripCents ?? null,
    thickOf(group.before)?.perHrOnTripCents ?? null,
  );
}

/** A ranked group's own week (its rate when thick, what it made, its
 * trips) and how far its rate is from its usual. A week with no trip is a
 * figure too, 0 trips, so an answer can cite it (his note of round 3). */
function weekFactsOf(group: RankedGroup): FactDraft[] {
  const { week, before } = group;
  if (week === null) return [tripsFact(GROUP_WEEK_TRIPS, 0)];
  const dollars = moneyFact(GROUP_WEEK_DOLLARS, week.totalCents);
  if (!isThick(week)) return [tripsFact(GROUP_WEEK_TRIPS, week.trips), dollars];
  const usual = thickOf(before)?.perHrOnTripCents ?? null;
  return [
    ...rateFacts(GROUP_WEEK_RATE, week.perHrOnTripCents),
    dollars,
    tripsFact(GROUP_WEEK_TRIPS, week.trips),
    ...rateFacts(GROUP_USUAL_RATE, usual),
    ...gapFacts('how far this week is from its usual', week.perHrOnTripCents, usual, {
      weekSays: GROUP_WEEK_RATE,
      usualSays: GROUP_USUAL_RATE,
      hint: STANDS_OUT_HINT,
    }),
  ];
}

function weekWordsOf(group: RankedGroup): string | null {
  if (group.week === null) return 'no trips this week';
  return isThick(group.week) ? null : 'too few trips this week to rate';
}

/** His N4: thick in the week and before it, and at or above its usual.
 * Read off the gap's own direction, so a week the sheet calls level is
 * held up whichever side of its usual the unrounded rate fell. */
function heldUp(group: RankedGroup): boolean {
  const gap = usualGapOf(group);
  return gap !== null && gap.direction !== 'down';
}

/** A group's place in the week's own ranking; null when the week has no
 * ranking or the group is not in it. */
function weekRankOf(group: RankedGroup, standing: WeekStanding): SheetGroup['weekRank'] {
  const index = standing.thick.indexOf(group);
  if (!standing.isRanked || index === -1) return null;
  return { place: index + 1, of: standing.thick.length };
}

/** A thick group he can choose. `rank` is its place among them, null when
 * it stands alone: one group is no ranking (the numbers report's rule). */
function rankedDraft(
  group: RankedGroup,
  rank: number | null,
  standing: WeekStanding,
  words: DimensionWords,
): Draft {
  const { record } = group;
  return {
    kind: 'group',
    group: {
      dimension: words.dimension,
      name: groupNameOf(group),
      saidAs: saidAsOf(group),
      status: rank === null ? 'no ranking' : 'ranked',
      rank,
      weekWords: weekWordsOf(group),
      weekRank: weekRankOf(group, standing),
      hasMostDollarsThisWeek: standing.mostDollars === group,
      canKeep: isThick(group.week),
      hint: heldUp(group) ? HELD_UP_HINT : null,
    },
    facts: [
      ...rateFacts('pay for each hour on a trip, on your record', record.perHrOnTripCents),
      ...(words.showsBeforeTips
        ? rateFacts(
            'pay for each hour on a trip before tips, on your record',
            record.perHrOnTripNoTipCents,
          )
        : []),
      moneyFact('dollars on your record', record.totalCents),
      tripsFact('trips on your record', record.trips),
      ...weekFactsOf(group),
    ],
  };
}

/** A group that is only reported: its trips, never a rate. */
function reportedDrafts(
  groups: readonly RankedGroup[],
  status: GroupStatus,
  words: DimensionWords,
): Draft[] {
  const rest = groups.slice(MAX_REPORTED_NAMED);
  const restTrips = rest.reduce((sum, group) => sum + group.record.trips, 0);
  return [
    ...groups.slice(0, MAX_REPORTED_NAMED).map((group): Draft => ({
      kind: 'group',
      group: {
        dimension: words.dimension,
        name: groupNameOf(group),
        saidAs: saidAsOf(group),
        status,
        rank: null,
        weekWords: null,
        weekRank: null,
        hasMostDollarsThisWeek: false,
        canKeep: false,
        hint: null,
      },
      facts: [tripsFact('trips on your record', group.record.trips)],
    })),
    ...(rest.length === 0
      ? []
      : [
          note(
            `And ${String(rest.length)} more ${words.plural} (${status}), ${counted(restTrips, 'trip')} between them.`,
          ),
        ]),
  ];
}

/** What the week alone held for the dimension, said as notes: its own
 * ranking or why there is none, and where the most dollars came from when
 * that group is too thin on his record to carry the mark itself. */
function weekNotes(ranking: Ranking, standing: WeekStanding, words: DimensionWords): Draft[] {
  const names = standing.thick.map(groupNameOf);
  const limit = counted(THIN_LIMITS.runs, 'trip');
  const noRanking = `so there is no ranking of ${words.plural} for this week.`;
  const { mostDollars } = standing;
  return [
    note(
      standing.isRanked
        ? `This week alone, by pay for each hour on a trip: ${names.join(', then ')}.`
        : `This week alone: ${names.length === 0 ? `no ${words.singular}` : `only ${names.join()}`} had more than ${limit}, ${noRanking}`,
    ),
    ...(mostDollars !== null && !ranking.ranked.includes(mostDollars)
      ? [
          note(
            `The most dollars this week by ${words.singular} came from ${groupNameOf(mostDollars)}, which has too few trips on your record to rate.`,
          ),
        ]
      : []),
  ];
}

export function dimensionDrafts(ranking: Ranking, words: DimensionWords): Draft[] {
  const [best] = ranking.ranked;
  const hasRanking = ranking.ranked.length >= MIN_RANKED;
  const standing = weekStandingOf(ranking);
  return [
    heading(words.heading),
    ...(hasRanking
      ? []
      : [
          note(
            `No ranking of ${words.plural}: fewer than two have more than ${counted(THIN_LIMITS.runs, 'trip')}.`,
          ),
        ]),
    ...ranking.ranked.map((group, index) =>
      rankedDraft(group, hasRanking ? index + 1 : null, standing, words),
    ),
    ...weekNotes(ranking, standing, words),
    ...(hasRanking && best !== undefined && best.week === null
      ? [
          note(
            `Your best-paying ${words.singular} on your record, ${groupNameOf(best)}, had no trips this week.`,
          ),
        ]
      : []),
    ...reportedDrafts(ranking.thin, 'too few trips', words),
    ...reportedDrafts(ranking.apart, 'reported, never recommend', words),
  ];
}
