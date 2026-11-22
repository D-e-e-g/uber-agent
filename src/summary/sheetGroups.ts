import { THIN_LIMITS } from '../agent/sampleSize.js';
import { changeOf, type Change } from './change.js';
import type { GroupStatus } from './factSheet.js';
import {
  MIN_RANKED,
  type GroupFigures,
  type RankedGroup,
  type Ranking,
  type RankingDimension,
} from './rankings.js';
import { thickOf, type PlaceChange, type RecordStanding } from './recordStanding.js';
import {
  countFact,
  gapFacts,
  heading,
  moneyFact,
  note,
  placeFact,
  rateFacts,
  type Draft,
  type FactDraft,
} from './sheetDrafts.js';
import { counted, groupNameOf, MAX_REPORTED_NAMED, ordinal } from './words.js';

// The zones, trip types and times of day of a fact sheet (factSheet.ts):
// each ranked group with its record, its week and its gap from usual, the
// groups that are only reported, and what the week changed at the top of
// the record's ranking (recordStanding.ts).

/** The words of a group's facts, which the sheet's record picture and a
 * gap's two figures are found by. */
export const GROUP_RECORD_RATE = 'pay for each hour on a trip, on your record';
export const GROUP_RECORD_TRIPS = 'trips on your record';
export const GROUP_WEEK_RATE = 'pay for each hour on a trip, this week';
export const GROUP_WEEK_TRIPS = 'trips this week';
export const GROUP_PLACE_NOW = 'place on your record now';
export const GROUP_PLACE_BEFORE = 'place on your record before this week';
const GROUP_USUAL_RATE = 'pay for each hour on a trip, usual before this week';

/** A zone that is a whole borough, not a neighborhood (his round 8 of
 * 2026-11-22: "it's not a neighborhood, it's literally a borough"). */
const BOROUGH_WIDE = 'borough-wide';

export interface DimensionWords {
  readonly dimension: RankingDimension;
  readonly heading: string;
  readonly plural: string;
  readonly showsBeforeTips: boolean;
}

export const DIMENSIONS: readonly DimensionWords[] = [
  {
    dimension: 'zone',
    heading: 'ZONES (a zone is where a trip ended), by pay for each hour on a trip on your record',
    plural: 'zones',
    showsBeforeTips: false,
  },
  {
    dimension: 'type',
    heading: 'TRIP TYPES, by pay for each hour on a trip on your record',
    plural: 'trip types',
    showsBeforeTips: true,
  },
  {
    dimension: 'band',
    heading:
      'TIMES OF DAY (the hours a trip started in), by pay for each hour on a trip on your record',
    plural: 'times of day',
    showsBeforeTips: false,
  },
];

/** Brackets closing a name: "NYC (borough unknown)". */
const CLOSING_BRACKETS_PATTERN = /\s*\([^()]*\)\s*$/;

/** A group's name as a sentence says it: the zone, type or band alone, any
 * closing brackets left off; a whole borough as "all of Brooklyn", so it
 * is never read as one more neighborhood. */
function saidAsOf(group: RankedGroup): string {
  const name = (group.name ?? groupNameOf(group)).replace(CLOSING_BRACKETS_PATTERN, '');
  return group.quality === BOROUGH_WIDE ? `all of ${name}` : name;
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
 * figure too, 0 trips, so an answer can cite it. */
function weekFactsOf(group: RankedGroup): FactDraft[] {
  const { week, before } = group;
  if (week === null) return [tripsFact(GROUP_WEEK_TRIPS, 0)];
  const dollars = moneyFact('dollars this week', week.totalCents);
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
      hasBar: true,
    }),
  ];
}

function weekWordsOf(group: RankedGroup): string | null {
  if (group.week === null) return 'no trips this week';
  return isThick(group.week) ? null : 'too few trips this week to rate';
}

/** His N4, now the keep-doing list itself (his pick of 2026-11-22: code
 * builds it): thick in the week and before it, and at or above its usual.
 * Read off the gap's own direction, so a week the sheet calls level is
 * held up whichever side of its usual the unrounded rate fell. */
function heldUp(group: RankedGroup): boolean {
  const gap = usualGapOf(group);
  return gap !== null && gap.direction !== 'down';
}

/** The places of a group the week moved at the top of the ranking. */
function placeFactsOf(change: PlaceChange | undefined): FactDraft[] {
  if (change === undefined) return [];
  return [
    ...(change.before === null ? [] : [placeFact(GROUP_PLACE_BEFORE, change.before)]),
    placeFact(GROUP_PLACE_NOW, change.now),
  ];
}

/** A thick group he can choose. `rank` is its place among them, null when
 * it stands alone: one group is no ranking (the numbers report's rule). */
function rankedDraft(
  group: RankedGroup,
  rank: number | null,
  change: PlaceChange | undefined,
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
      isKept: heldUp(group),
      hasMoved: change !== undefined,
    },
    facts: [
      ...rateFacts(GROUP_RECORD_RATE, record.perHrOnTripCents),
      ...(words.showsBeforeTips
        ? rateFacts(
            'pay for each hour on a trip before tips, on your record',
            record.perHrOnTripNoTipCents,
          )
        : []),
      moneyFact('dollars on your record', record.totalCents),
      tripsFact(GROUP_RECORD_TRIPS, record.trips),
      ...weekFactsOf(group),
      ...placeFactsOf(change),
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
        isKept: false,
        hasMoved: false,
      },
      facts: [tripsFact(GROUP_RECORD_TRIPS, group.record.trips)],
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

/** What the week changed at the top of the ranking, said as one note. */
function changeNote(standing: RecordStanding): Draft[] {
  const { changes } = standing;
  if (standing.leader === null) return [];
  if (changes === null) {
    return [note('No ranking before this week to hold this one against: say nothing of change.')];
  }
  if (changes.length === 0) return [note('No change at the top of this ranking this week.')];
  const moves = changes.map((change) => {
    const was = change.before === null ? 'new to the ranking' : `was ${ordinal(change.before)}`;
    return `${groupNameOf(change.group)} (${was}, now ${ordinal(change.now)})`;
  });
  return [note(`Changed at the top of this ranking this week: ${moves.join('; ')}.`)];
}

export function dimensionDrafts(
  ranking: Ranking,
  standing: RecordStanding,
  words: DimensionWords,
): Draft[] {
  const hasRanking = ranking.ranked.length >= MIN_RANKED;
  const changeOfGroup = (group: RankedGroup): PlaceChange | undefined =>
    standing.changes?.find((change) => change.group === group);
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
      rankedDraft(group, hasRanking ? index + 1 : null, changeOfGroup(group), words),
    ),
    ...changeNote(standing),
    ...reportedDrafts(ranking.thin, 'too few trips', words),
    ...reportedDrafts(ranking.apart, 'reported, never recommend', words),
  ];
}
