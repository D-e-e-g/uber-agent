import { isThinCount, THIN_LIMITS } from '../agent/sampleSize.js';
import { MINUTES_PER_HOUR } from '../dayBoundary.js';
import { changeOf, differenceOf, type Change, type Direction } from './change.js';
import {
  MIN_RANKED,
  type GroupFigures,
  type RankedGroup,
  type Ranking,
  type RankingDimension,
} from './rankings.js';
import { MIN_TREND_WEEKS, type Trend, type WeekNumbers } from './weekFacts.js';
import type { WeeklySummary } from './weeklySummary.js';
import { thickOf, weekStandingOf, type WeekStanding } from './weekStanding.js';
import { counted, groupNameOf, MAX_REPORTED_NAMED, money } from './words.js';

// The fact sheet (M6 PR 2, his choices of 2026-11-21): one week as the
// model is handed it. The code works out every figure and every gap; the
// model runs no query and does no arithmetic, it only picks what is worth
// a sentence and words it. Whatever is not on the sheet, it cannot say
// with a number: the checks (brief.ts) hold every printed number to a fact
// cited from here.
//
// Vocabulary
// - fact: one figure with an id, his words for it, its value and how it is
//   shown. Money is in cents (unrounded for a rate), a percent is the size
//   of a gap, a count is days, trips, minutes or hours.
// - gap: how far the week is from what was usual, worked out here, with its
//   direction as a word (change.ts). The trend's usual is the worked weeks
//   before; a group's usual is his record before the week began (his G1),
//   so a big week does not pull its own usual toward itself.
// - group: a zone, a trip type or a time-of-day band. A group of
//   THIN_LIMITS.runs or fewer trips has its trips on the sheet and no
//   rate, in the week and on the record alike, so there is no thin rate to
//   print. A zone he cannot choose is on the sheet as reported, never to
//   be recommended.
// - this week alone (his notes on PR 15, 2026-11-22: "it is a weekly
//   summary"): what a group made in the week in dollars, which group the
//   most dollars came from, and the week's own ranking among the groups
//   with more than the thin limit of trips in it (weekStanding.ts). All
//   worked out here, so the model never compares two groups itself.
// - basis: the two figures a percent gap compares (this week's, the
//   usual). An answer that prints the percent must print both (brief.ts,
//   his note 4: "what is the usual ... and then what was I paid this week").
// - can keep: a ranked group thick in the week. Only such a group may be
//   named in the model's keep-doing list (the thin rule, held by code).
// - hint: his starting bars (N2 to N4) marked on the facts they pass. The
//   model picks (his P1): a hint is guidance, never a gate.
// - note: something true of the week that carries no figure of its own.

/** His N2: a group this far from its own usual is worth pointing out. */
export const STANDS_OUT_PERCENT = 15;
/** His N3: minutes online with no trip are judged in minutes; this far off
 * a usual week is worth a sentence. */
export const NO_TRIP_MINUTES_BAR = MINUTES_PER_HOUR;

/** Hours are shown to a tenth. */
const TENTHS = 10;

/** The words of the facts a gap names as its two figures. */
const WEEK_PAY = 'pay for the week';
const USUAL_PAY = 'pay in a usual week';
const WEEK_PER_HOUR_ONLINE = 'pay for each hour online';
const USUAL_PER_HOUR_ONLINE = 'pay for each hour online in a usual week';
const GROUP_WEEK_RATE = 'pay for each hour on a trip, this week';
const GROUP_USUAL_RATE = 'pay for each hour on a trip, usual before this week';

const STANDS_OUT_HINT = `${String(STANDS_OUT_PERCENT)}% or more from its usual: worth pointing out`;
const NO_TRIP_HINT = 'an hour or more off your usual: worth a sentence';
const HELD_UP_HINT = 'held up this week (at or above its usual): a candidate for keep doing';

export type FactKind = 'money' | 'percent' | 'count';

export interface Fact {
  readonly id: string;
  /** His words for the figure. */
  readonly says: string;
  /** Cents for money, percent for a gap, the plain number for a count. */
  readonly value: number;
  readonly kind: FactKind;
  /** The value as the sheet prints it. */
  readonly shown: string;
  /** The direction of a gap; null for a figure that is not a gap. */
  readonly direction: Direction | null;
  readonly hint: string | null;
  /** The group the fact is about; null for the week and the trend. */
  readonly groupId: string | null;
  /** For a percent gap, the ids of the two figures it compares: this
   * week's, then the usual. Empty for every other fact. */
  readonly basis: readonly string[];
}

export type GroupStatus = 'ranked' | 'no ranking' | 'too few trips' | 'reported, never recommend';

export interface SheetGroup {
  readonly id: string;
  readonly dimension: RankingDimension;
  /** The group as he reads it (words.ts). */
  readonly name: string;
  readonly status: GroupStatus;
  /** Its place in the ranking, 1 the best; null when it is not ranked. */
  readonly rank: number | null;
  /** What the week held for it, said in the group's line. */
  readonly weekWords: string | null;
  /** Its place in the week's own ranking; null when the week has none or
   * the group had too few trips in it. */
  readonly weekRank: { readonly place: number; readonly of: number } | null;
  /** Whether the most dollars of the week came from it. */
  readonly hasMostDollarsThisWeek: boolean;
  /** Whether it may be named in the keep-doing list. */
  readonly canKeep: boolean;
  readonly hint: string | null;
}

type SheetEntry =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'note'; readonly text: string }
  | { readonly kind: 'fact'; readonly fact: Fact }
  | { readonly kind: 'group'; readonly group: SheetGroup };

export interface FactSheet {
  readonly weekStart: string;
  readonly weekEnd: string;
  readonly daysWorked: number;
  /** The sheet in the order it is printed. */
  readonly entries: readonly SheetEntry[];
  readonly facts: readonly Fact[];
  readonly groups: readonly SheetGroup[];
  readonly notes: readonly string[];
}

// --- drafts: the entries before their ids ---

/** A fact before its id. `basisSays` names a gap's two figures by their
 * words, among the facts of the same group (or of the week). */
type FactDraft = Omit<Fact, 'id' | 'groupId' | 'basis'> & {
  readonly basisSays: readonly string[];
};
type GroupDraft = Omit<SheetGroup, 'id'>;
type Draft =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'note'; readonly text: string }
  | { readonly kind: 'fact'; readonly fact: FactDraft }
  | { readonly kind: 'group'; readonly group: GroupDraft; readonly facts: readonly FactDraft[] };

function moneyFact(says: string, cents: number): FactDraft {
  return {
    says,
    value: cents,
    kind: 'money',
    shown: money(cents),
    direction: null,
    hint: null,
    basisSays: [],
  };
}

/** A rate that may be missing (no time to divide by): its fact, or none. */
function rateFacts(says: string, cents: number | null): FactDraft[] {
  return cents === null ? [] : [moneyFact(says, cents)];
}

function countFact(says: string, value: number, singular: string): FactDraft {
  return {
    says,
    value,
    kind: 'count',
    shown: counted(value, singular),
    direction: null,
    hint: null,
    basisSays: [],
  };
}

/** What a percent gap is worked out from and marked with. */
interface GapOf {
  /** The words of the two facts it compares: this week's, the usual. */
  readonly weekSays: string;
  readonly usualSays: string;
  /** What a gap of STANDS_OUT_PERCENT or more is marked with; null for a
   * gap that carries no bar. */
  readonly hint: string | null;
}

/** How far the week is from what it is held to, in percent, or no fact
 * when there is nothing to hold it to. */
function gapFacts(
  says: string,
  week: number | null,
  before: number | null,
  of: GapOf,
): FactDraft[] {
  const change = changeOf(week, before);
  if (change === null) return [];
  return [
    {
      basisSays: [of.weekSays, of.usualSays],
      says,
      value: change.percent,
      kind: 'percent',
      shown: `${String(Math.round(change.percent))}%`,
      direction: change.direction,
      hint: Math.round(change.percent) >= STANDS_OUT_PERCENT ? of.hint : null,
    },
  ];
}

const note = (text: string): Draft => ({ kind: 'note', text });
const heading = (text: string): Draft => ({ kind: 'heading', text });
const entry = (fact: FactDraft): Draft => ({ kind: 'fact', fact });

// --- the week and the trend ---

function weekDrafts(numbers: WeekNumbers): Draft[] {
  const hours = Math.round((numbers.onlineMin / MINUTES_PER_HOUR) * TENTHS) / TENTHS;
  return [
    heading(`THE WEEK (${numbers.weekStart} to ${numbers.weekEnd})`),
    entry(moneyFact(WEEK_PAY, numbers.totalCents)),
    entry(moneyFact('fare', numbers.fareCents)),
    entry(moneyFact('promotions', numbers.promotionsCents)),
    entry(moneyFact('tips', numbers.tipCents)),
    entry(countFact('days worked', numbers.daysWorked, 'day')),
    entry(countFact('hours online', hours, 'hour')),
    ...rateFacts(WEEK_PER_HOUR_ONLINE, numbers.perHrOnlineCents).map(entry),
    ...rateFacts(
      'pay for each hour online without promotions',
      numbers.perHrOnlineNoPromoCents,
    ).map(entry),
    entry(countFact('minutes online with no trip', numbers.deadMin, 'minute')),
    entry(countFact('trips', numbers.trips, 'trip')),
    ...(isThinCount(numbers.trips, 'runs')
      ? [note('Too few trips this week to rate pay for each hour on a trip.')]
      : rateFacts('pay for each hour on a trip', numbers.perHrOnTripCents).map(entry)),
    ...(isThinCount(numbers.daysWorked, 'days')
      ? [
          note(
            `Only ${counted(numbers.daysWorked, 'day')} worked: the money is exact, the hourly rate is too thin to read as a pattern.`,
          ),
        ]
      : []),
  ];
}

function noTripGap(numbers: WeekNumbers, usualMin: number): FactDraft {
  const difference = differenceOf(numbers.deadMin, usualMin);
  return {
    ...countFact(
      'how far the minutes online with no trip are from a usual week',
      difference.size,
      'minute',
    ),
    direction: difference.direction,
    hint: difference.size >= NO_TRIP_MINUTES_BAR ? NO_TRIP_HINT : null,
  };
}

function trendDrafts(numbers: WeekNumbers, trend: Trend): Draft[] {
  if (trend.kind === 'first-week') {
    return [
      heading('TRENDING'),
      note(
        'No trend: this is the first week in your record, so there is nothing to hold it against.',
      ),
    ];
  }
  if (trend.kind === 'too-few') {
    return [
      heading('TRENDING'),
      note(
        `No trend: only ${counted(trend.weeksBefore.length, 'worked week')} before this one, and it takes ${String(MIN_TREND_WEEKS)}.`,
      ),
    ];
  }
  const weeks = trend.weeksBefore.length;
  const usualMin = Math.round(trend.deadMin);
  return [
    heading(`TRENDING (a usual week is the ${String(weeks)} worked weeks before this one)`),
    entry(countFact('worked weeks it is held against', weeks, 'week')),
    ...(trend.missingWeeks.length === 0
      ? []
      : [note(`No week of ${trend.missingWeeks.join(', ')} in your record between them.`)]),
    ...[
      moneyFact(USUAL_PAY, trend.payCents),
      ...gapFacts(
        'how far pay for the week is from a usual week',
        numbers.totalCents,
        trend.payCents,
        {
          weekSays: WEEK_PAY,
          usualSays: USUAL_PAY,
          hint: null,
        },
      ),
      ...rateFacts(USUAL_PER_HOUR_ONLINE, trend.perHrOnlineCents),
      ...gapFacts(
        'how far pay for each hour online is from usual',
        numbers.perHrOnlineCents,
        trend.perHrOnlineCents,
        { weekSays: WEEK_PER_HOUR_ONLINE, usualSays: USUAL_PER_HOUR_ONLINE, hint: null },
      ),
      countFact('minutes online with no trip in a usual week', usualMin, 'minute'),
      noTripGap(numbers, usualMin),
    ].map(entry),
  ];
}

// --- the groups ---

interface DimensionWords {
  readonly dimension: RankingDimension;
  readonly heading: string;
  /** One group, in "your best-paying ...". */
  readonly singular: string;
  readonly plural: string;
  readonly showsBeforeTips: boolean;
}

const DIMENSIONS: readonly DimensionWords[] = [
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
 * trips) and how far its rate is from its usual. */
function weekFactsOf(group: RankedGroup): FactDraft[] {
  const { week, before } = group;
  if (week === null) return [];
  const dollars = moneyFact('dollars this week', week.totalCents);
  if (!isThick(week)) return [tripsFact('trips this week', week.trips), dollars];
  const usual = thickOf(before)?.perHrOnTripCents ?? null;
  return [
    ...rateFacts(GROUP_WEEK_RATE, week.perHrOnTripCents),
    dollars,
    tripsFact('trips this week', week.trips),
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

function dimensionDrafts(ranking: Ranking, words: DimensionWords): Draft[] {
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

// --- ids ---

/** A fact with its id, its basis still named by words. */
type NumberedFact = Omit<Fact, 'basis'> & { readonly basisSays: readonly string[] };
type NumberedEntry =
  Exclude<SheetEntry, { kind: 'fact' }> | { readonly kind: 'fact'; readonly fact: NumberedFact };

interface Numbering {
  readonly entries: readonly NumberedEntry[];
  readonly facts: number;
  readonly groups: number;
}

/** One draft numbered after the ones before it. */
function numbered(state: Numbering, draft: Draft): Numbering {
  if (draft.kind === 'heading' || draft.kind === 'note') {
    return { ...state, entries: [...state.entries, draft] };
  }
  const group: SheetGroup | null =
    draft.kind === 'group' ? { ...draft.group, id: `g${String(state.groups + 1)}` } : null;
  const drafts = draft.kind === 'group' ? draft.facts : [draft.fact];
  const facts = drafts.map((fact, index): NumberedEntry => ({
    kind: 'fact',
    fact: { ...fact, id: `f${String(state.facts + index + 1)}`, groupId: group?.id ?? null },
  }));
  return {
    entries: [
      ...state.entries,
      ...(group === null ? [] : [{ kind: 'group' as const, group }]),
      ...facts,
    ],
    facts: state.facts + facts.length,
    groups: state.groups + (group === null ? 0 : 1),
  };
}

/** The drafts as entries: every fact and group given its id in the order
 * the sheet prints them, then every gap's two figures found by their words
 * among the facts of the same group (or of the week). */
function entriesOf(drafts: readonly Draft[]): readonly SheetEntry[] {
  const { entries } = drafts.reduce(numbered, { entries: [], facts: 0, groups: 0 });
  const facts = entries.flatMap((entry) => (entry.kind === 'fact' ? [entry.fact] : []));
  return entries.map((entry): SheetEntry => {
    if (entry.kind !== 'fact') return entry;
    const { basisSays, ...fact } = entry.fact;
    const basis = basisSays.flatMap((says) =>
      facts
        .filter((other) => other.groupId === fact.groupId && other.says === says)
        .map((other) => other.id),
    );
    return { kind: 'fact', fact: { ...fact, basis } };
  });
}

/** The fact sheet of one week's summary. */
export function factSheetOf(summary: WeeklySummary): FactSheet {
  const { numbers } = summary;
  const rankings: Readonly<Record<RankingDimension, Ranking>> = {
    zone: summary.zones,
    type: summary.types,
    band: summary.bands,
  };
  const entries = entriesOf([
    ...weekDrafts(numbers),
    ...trendDrafts(numbers, summary.trend),
    ...DIMENSIONS.flatMap((words) => dimensionDrafts(rankings[words.dimension], words)),
  ]);
  return {
    weekStart: numbers.weekStart,
    weekEnd: numbers.weekEnd,
    daysWorked: numbers.daysWorked,
    entries,
    facts: entries.flatMap((entry) => (entry.kind === 'fact' ? [entry.fact] : [])),
    groups: entries.flatMap((entry) => (entry.kind === 'group' ? [entry.group] : [])),
    notes: entries.flatMap((entry) => (entry.kind === 'note' ? [entry.text] : [])),
  };
}

// --- the sheet as the model reads it ---

function factLine(fact: Fact): string {
  const direction = fact.direction === null ? '' : `, direction ${fact.direction}`;
  const hint = fact.hint === null ? '' : ` [HINT: ${fact.hint}]`;
  const indent = fact.groupId === null ? '' : '  ';
  return `${indent}${fact.id} ${fact.says}: ${fact.shown}${direction}${hint}`;
}

function groupLine(group: SheetGroup): string {
  const marks = [
    group.rank === null ? group.status : `ranked ${String(group.rank)}`,
    ...(group.weekWords === null ? [] : [group.weekWords]),
    ...(group.weekRank === null
      ? []
      : [`this week ranked ${String(group.weekRank.place)} of ${String(group.weekRank.of)}`]),
    ...(group.hasMostDollarsThisWeek ? ['the most dollars this week'] : []),
    ...(group.canKeep ? ['can be named to keep doing'] : []),
  ];
  const hint = group.hint === null ? '' : ` [HINT: ${group.hint}]`;
  return `${group.id} ${group.name} [${marks.join(', ')}]${hint}`;
}

/** The sheet as text: a heading per part, an id before every fact and
 * group, a group's facts indented under it. */
export function sheetTextOf(sheet: FactSheet): string {
  return sheet.entries
    .map((entry) => {
      if (entry.kind === 'heading') return `\n${entry.text}`;
      if (entry.kind === 'note') return `NOTE: ${entry.text}`;
      return entry.kind === 'fact' ? factLine(entry.fact) : groupLine(entry.group);
    })
    .join('\n')
    .trimStart();
}
