import { isThinCount } from '../agent/sampleSize.js';
import { MINUTES_PER_HOUR } from '../dayBoundary.js';
import { differenceOf, type Direction } from './change.js';
import type { Ranking, RankingDimension } from './rankings.js';
import {
  countFact,
  entry,
  gapFacts,
  heading,
  moneyFact,
  note,
  rateFacts,
  type Draft,
  type FactDraft,
} from './sheetDrafts.js';
import { recordStandingOf, type RecordStanding } from './recordStanding.js';
import {
  dimensionDrafts,
  DIMENSIONS,
  GROUP_PLACE_BEFORE,
  GROUP_PLACE_NOW,
  GROUP_RECORD_RATE,
  GROUP_RECORD_TRIPS,
  GROUP_WEEK_RATE,
  GROUP_WEEK_TRIPS,
} from './sheetGroups.js';
import { MIN_TREND_WEEKS, type Trend, type WeekNumbers } from './weekFacts.js';
import type { WeeklySummary } from './weeklySummary.js';
import { counted, groupNameOf } from './words.js';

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
// - his record, updated with the week (his round 9 of 2026-11-22): who
//   leads the ranking over his whole record, and what the week changed at
//   its top (recordStanding.ts). A group the week moved carries its places
//   as facts; no other group has a place to print.
// - basis: the two figures a percent gap compares (this week's, the
//   usual). An answer that prints the percent must print both (brief.ts,
//   his note 4: "what is the usual ... and then what was I paid this week").
// - stood out: a fact past one of his bars (N2: a group 15% or more from
//   its usual; N3: the minutes with no trip an hour or more off). Code
//   picks which are said (his pick of 2026-11-22), at most MAX_STANDOUTS.
// - kept: a group he can choose (ranked, or the one group of a dimension
//   with no ranking), thick in the week and at or above its usual (his
//   N4). Code builds the keep-doing list from these; the model never does.
// - note: something true of the week that carries no figure of its own.
//
// The sheet is laid out here; its entries are drafted in sheetDrafts.ts
// (the facts) and sheetGroups.ts (the zones, types and times of day).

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
const PAY_GAP = 'how far pay for the week is from a usual week';
const PER_HOUR_ONLINE_GAP = 'how far pay for each hour online is from usual';
const WEEK_NO_TRIP_MINUTES = 'minutes online with no trip';
const USUAL_NO_TRIP_MINUTES = 'minutes online with no trip in a usual week';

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
  /** Whether it is past one of his bars for what stands out. */
  readonly standsOut: boolean;
  /** The group the fact is about; null for the week and the trend. */
  readonly groupId: string | null;
  /** For a percent gap, the ids of the two figures it compares: this
   * week's, then the usual. Empty for every other fact. */
  readonly basis: readonly string[];
  /** What a count counts (day, hour, minute, trip, week); null for money
   * and a percent. */
  readonly unit: string | null;
}

export type GroupStatus = 'ranked' | 'no ranking' | 'too few trips' | 'reported, never recommend';

export interface SheetGroup {
  readonly id: string;
  readonly dimension: RankingDimension;
  /** The group as he reads it (words.ts). */
  readonly name: string;
  /** The name as a sentence says it: the zone, type or band alone,
   * without how fine a zone is or the hours of a band. */
  readonly saidAs: string;
  readonly status: GroupStatus;
  /** Its place in the ranking, 1 the best; null when it is not ranked. */
  readonly rank: number | null;
  /** What the week held for it, said in the group's line. */
  readonly weekWords: string | null;
  /** Whether it goes on the keep-doing list. */
  readonly isKept: boolean;
}

export type SheetEntry =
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
  /** The worked weeks of the record, the week itself included. */
  readonly weeksOnRecord: number;
  /** What "How much did I make?" owes: the week's pay and its pay for
   * each hour online, and how far each is from a usual week when there is
   * one (his call 4 of 2026-11-22: trending is folded into it). */
  readonly made: readonly Fact[];
  /** What stood out this week, as code picked it, in the order said. */
  readonly standouts: readonly Fact[];
  /** The keep-doing list, as code built it. */
  readonly keep: readonly SheetGroup[];
  /** His record updated with the week, for each dimension. */
  readonly record: Readonly<Record<RankingDimension, RecordPicture>>;
}

/** The leader of a ranking over his whole record: its rate, the trips
 * that rate rests on (his round 8: how firm it is), and what this week
 * held for it (his round 3): its rate this week when it had enough trips
 * for one, else its trips this week, 0 when it had none. */
export interface LeaderLine {
  readonly group: SheetGroup;
  readonly rate: Fact;
  readonly trips: Fact;
  readonly week: Fact;
}

/** A group the week moved at the top of a ranking, with its places. */
export interface PlaceMove {
  readonly group: SheetGroup;
  /** Null when it was not ranked before the week. */
  readonly before: Fact | null;
  readonly now: Fact;
}

export interface RecordPicture {
  /** Null when the record has no ranking. */
  readonly leader: LeaderLine | null;
  /** Null when there is no ranking, now or before the week, to compare. */
  readonly changes: readonly PlaceMove[] | null;
  /** The groups an answer about this ranking may speak of: its leader and
   * the groups that moved, or the lone group of a dimension with no
   * ranking. */
  readonly subjects: readonly SheetGroup[];
}

/** At most this many things stood out (his round 5: three runs of one
 * week named three different pairs; code now names them). */
export const MAX_STANDOUTS = 3;

// --- the week and the trend ---

/** What the sheet says of a week landed without its online minutes. */
export const NO_ONLINE_MINUTES_NOTE =
  'This week has days with no online minutes captured, so its hours online, its pay for each hour online and its minutes online with no trip are unknown. Say in "made" that the pay for each hour online is unknown this week, and print no figure for it.';

/** What the sheet says of the weeks before when some have no online
 * minutes: nothing with a digit in it, so no count of weeks can be lifted
 * into an answer. */
function untimedTrendNotes(trend: Extract<Trend, { kind: 'trend' }>): Draft[] {
  if (trend.weeksWithoutMinutes.length === 0) return [];
  return [
    note(
      trend.deadMin === null
        ? 'Too few of those weeks have online minutes captured for a usual pay for each hour online or usual minutes online with no trip: hold neither against a usual week.'
        : 'Some of those weeks have no online minutes captured: the usual pay for each hour online and the usual minutes online with no trip read the others.',
    ),
  ];
}

/** The week's online clock: hours, the two hourly rates, minutes with no
 * trip; one note in their place when the minutes were never captured. */
function onlineDrafts(numbers: WeekNumbers): Draft[] {
  if (numbers.onlineMin === null || numbers.deadMin === null) {
    return [note(NO_ONLINE_MINUTES_NOTE)];
  }
  const hours = Math.round((numbers.onlineMin / MINUTES_PER_HOUR) * TENTHS) / TENTHS;
  return [
    entry(countFact('hours online', hours, 'hour')),
    ...rateFacts(WEEK_PER_HOUR_ONLINE, numbers.perHrOnlineCents).map(entry),
    ...rateFacts(
      'pay for each hour online without promotions',
      numbers.perHrOnlineNoPromoCents,
    ).map(entry),
    entry(countFact(WEEK_NO_TRIP_MINUTES, numbers.deadMin, 'minute')),
  ];
}

function weekDrafts(numbers: WeekNumbers): Draft[] {
  return [
    heading(`THE WEEK (${numbers.weekStart} to ${numbers.weekEnd})`),
    entry(moneyFact(WEEK_PAY, numbers.totalCents)),
    entry(moneyFact('fare', numbers.fareCents)),
    entry(moneyFact('promotions', numbers.promotionsCents)),
    entry(moneyFact('tips', numbers.tipCents)),
    entry(countFact('days worked', numbers.daysWorked, 'day')),
    ...onlineDrafts(numbers),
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

function noTripGap(weekMin: number, usualMin: number): FactDraft {
  const difference = differenceOf(weekMin, usualMin);
  return {
    ...countFact(
      'how far the minutes online with no trip are from a usual week',
      difference.size,
      'minute',
    ),
    direction: difference.direction,
    standsOut: difference.size >= NO_TRIP_MINUTES_BAR,
    basisSays: [WEEK_NO_TRIP_MINUTES, USUAL_NO_TRIP_MINUTES],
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
  const usualMin = trend.deadMin === null ? null : Math.round(trend.deadMin);
  return [
    heading(`TRENDING (a usual week is the ${String(weeks)} worked weeks before this one)`),
    entry(countFact('worked weeks it is held against', weeks, 'week')),
    ...(trend.missingWeeks.length === 0
      ? []
      : [note(`No week of ${trend.missingWeeks.join(', ')} in your record between them.`)]),
    ...untimedTrendNotes(trend),
    ...[
      moneyFact(USUAL_PAY, trend.payCents),
      ...gapFacts(PAY_GAP, numbers.totalCents, trend.payCents, {
        weekSays: WEEK_PAY,
        usualSays: USUAL_PAY,
        hasBar: false,
      }),
      ...rateFacts(USUAL_PER_HOUR_ONLINE, trend.perHrOnlineCents),
      ...gapFacts(PER_HOUR_ONLINE_GAP, numbers.perHrOnlineCents, trend.perHrOnlineCents, {
        weekSays: WEEK_PER_HOUR_ONLINE,
        usualSays: USUAL_PER_HOUR_ONLINE,
        hasBar: false,
      }),
      ...(usualMin === null ? [] : [countFact(USUAL_NO_TRIP_MINUTES, usualMin, 'minute')]),
      ...(usualMin === null || numbers.deadMin === null
        ? []
        : [noTripGap(numbers.deadMin, usualMin)]),
    ].map(entry),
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

/** What "How much did I make?" owes, of the facts the week has. */
function madeOf(facts: readonly Fact[]): readonly Fact[] {
  return [WEEK_PAY, PAY_GAP, WEEK_PER_HOUR_ONLINE, PER_HOUR_ONLINE_GAP].flatMap((says) =>
    facts.filter((fact) => fact.groupId === null && fact.says === says),
  );
}

/** What stood out, as code picks it: the minutes with no trip when they
 * are past their bar, and the groups furthest from their usual, biggest
 * first, MAX_STANDOUTS in all. */
function standoutsOf(facts: readonly Fact[]): readonly Fact[] {
  const past = facts.filter((fact) => fact.standsOut);
  const ofTheWeek = past.filter((fact) => fact.groupId === null);
  const ofGroups = past
    .filter((fact) => fact.groupId !== null)
    .sort((a, b) => b.value - a.value)
    .slice(0, Math.max(0, MAX_STANDOUTS - ofTheWeek.length));
  return [...ofGroups, ...ofTheWeek];
}

function recordPictureOf(
  dimension: RankingDimension,
  standing: RecordStanding,
  groups: readonly SheetGroup[],
  facts: readonly Fact[],
): RecordPicture {
  const ofDimension = groups.filter((group) => group.dimension === dimension);
  const factOf = (group: SheetGroup, says: string): Fact | undefined =>
    facts.find((fact) => fact.groupId === group.id && fact.says === says);
  const leaderGroup = ofDimension.find((group) => group.rank === 1);
  const rate = leaderGroup && factOf(leaderGroup, GROUP_RECORD_RATE);
  const trips = leaderGroup && factOf(leaderGroup, GROUP_RECORD_TRIPS);
  const week =
    leaderGroup && (factOf(leaderGroup, GROUP_WEEK_RATE) ?? factOf(leaderGroup, GROUP_WEEK_TRIPS));
  const leader =
    leaderGroup && rate && trips && week ? { group: leaderGroup, rate, trips, week } : null;
  const changes =
    standing.changes?.flatMap((change): PlaceMove[] => {
      const group = ofDimension.find((candidate) => candidate.name === groupNameOf(change.group));
      const now = group && factOf(group, GROUP_PLACE_NOW);
      return group && now
        ? [{ group, before: factOf(group, GROUP_PLACE_BEFORE) ?? null, now }]
        : [];
    }) ?? null;
  return {
    leader,
    changes: leader === null ? null : changes,
    subjects:
      leader === null
        ? ofDimension.filter((group) => group.status === 'no ranking')
        : [...new Set([leader.group, ...(changes ?? []).map((change) => change.group)])],
  };
}

/** The fact sheet of one week's summary. */
export function factSheetOf(summary: WeeklySummary): FactSheet {
  const { numbers } = summary;
  const rankings: Readonly<Record<RankingDimension, Ranking>> = {
    zone: summary.zones,
    type: summary.types,
    band: summary.bands,
  };
  const standings: Readonly<Record<RankingDimension, RecordStanding>> = {
    zone: recordStandingOf(summary.zones),
    type: recordStandingOf(summary.types),
    band: recordStandingOf(summary.bands),
  };
  const entries = entriesOf([
    ...weekDrafts(numbers),
    ...trendDrafts(numbers, summary.trend),
    ...DIMENSIONS.flatMap((words) =>
      dimensionDrafts(rankings[words.dimension], standings[words.dimension], words),
    ),
  ]);
  const facts = entries.flatMap((entry) => (entry.kind === 'fact' ? [entry.fact] : []));
  const groups = entries.flatMap((entry) => (entry.kind === 'group' ? [entry.group] : []));
  const pictureOf = (dimension: RankingDimension): RecordPicture =>
    recordPictureOf(dimension, standings[dimension], groups, facts);
  return {
    weekStart: numbers.weekStart,
    weekEnd: numbers.weekEnd,
    daysWorked: numbers.daysWorked,
    weeksOnRecord: summary.weeksOnRecord,
    entries,
    facts,
    groups,
    notes: entries.flatMap((entry) => (entry.kind === 'note' ? [entry.text] : [])),
    made: madeOf(facts),
    standouts: standoutsOf(facts),
    keep: groups.filter((group) => group.isKept),
    record: { zone: pictureOf('zone'), type: pictureOf('type'), band: pictureOf('band') },
  };
}

// --- the sheet as the model reads it ---

/** What a fact code picked as standing out is marked with. */
const STOOD_OUT_MARK = '[STOOD OUT: say it in "standout"]';

function factLine(fact: Fact, sheet: FactSheet): string {
  const direction = fact.direction === null ? '' : `, direction ${fact.direction}`;
  const mark = sheet.standouts.includes(fact) ? ` ${STOOD_OUT_MARK}` : '';
  const indent = fact.groupId === null ? '' : '  ';
  return `${indent}${fact.id} ${fact.says}: ${fact.shown}${direction}${mark}`;
}

/** Brackets closing a name, which a sentence may leave off. */
const CLOSING_BRACKETS_PATTERN = /\s*\([^()]*\)\s*$/;

function groupLine(group: SheetGroup): string {
  const marks = [
    group.rank === null ? group.status : `ranked ${String(group.rank)}`,
    ...(group.weekWords === null ? [] : [group.weekWords]),
    // A name a sentence says otherwise than the sheet prints it.
    ...(group.name.replace(CLOSING_BRACKETS_PATTERN, '') === group.saidAs
      ? []
      : [`say "${group.saidAs}"`]),
  ];
  return `${group.id} ${group.name} [${marks.join(', ')}]`;
}

/** What stood out, in the order to say it: the picks are scattered over
 * the sheet, so the order code gave them is its own line. */
function standoutLines(sheet: FactSheet): string {
  const picks = sheet.standouts.map((fact) => fact.id).join(', then ');
  return [
    '',
    'STOOD OUT THIS WEEK (what "standout" says, in this order)',
    picks === '' ? 'NOTE: Nothing stood out this week.' : picks,
  ].join('\n');
}

/** The sheet as text: a heading per part, an id before every fact and
 * group, a group's facts indented under it. */
export function sheetTextOf(sheet: FactSheet): string {
  return sheet.entries
    .map((entry) => {
      if (entry.kind === 'heading') return `\n${entry.text}`;
      if (entry.kind === 'note') return `NOTE: ${entry.text}`;
      return entry.kind === 'fact' ? factLine(entry.fact, sheet) : groupLine(entry.group);
    })
    .concat(standoutLines(sheet))
    .join('\n')
    .trimStart();
}
