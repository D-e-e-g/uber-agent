import { sampleTextOf, trustTextOf, type SampleUnit, type TrustLabel } from '../agent/protocol.js';
import { isThinCount, THIN_LIMITS } from '../agent/sampleSize.js';
import { MINUTES_PER_HOUR } from '../dayBoundary.js';
import { changeOf, type Change } from './change.js';
import { MIN_RANKED, type GroupFigures, type RankedGroup, type Ranking } from './rankings.js';
import { MIN_TREND_WEEKS, type Trend, type WeekNumbers } from './weekFacts.js';
import type { WeeklySummary } from './weeklySummary.js';
import { counted, groupNameOf, MAX_REPORTED_NAMED, money } from './words.js';

// The weekly summary as he reads it: five short sections in the order he
// asked for them, plain lines, every section closed by a trust line in the
// chat's own words (solid, partly thin: N of M, no call), computed from the
// counts the section rests on. No money or rate is computed here: the facts
// arrive whole (weeklySummary.ts) and are put into words, with the percent
// change of the trend and the trust counts worked out from them.
//
// The rules the lines keep
// - a group thin in the week is shown with its trips and no rate: a rate on
//   5 or fewer trips is never printed beside a ranked one.
// - a thin group on the record, and a zone he cannot choose, are listed
//   with their trips only, never in rate order.
// - fewer than two thick groups is no ranking, and the section says so.
// - a zone always carries how fine it is; Brooklyn is one zone the size of
//   a borough.

const INDENT = '   ';
/** How many ranked groups a section lists (his record has 11 thick zones
 * after 9 weeks, and the zone he drove to most this week is not always in
 * the first five). */
const MAX_RANKED_SHOWN = 12;

function rate(cents: number | null): string {
  return cents === null ? 'no rate' : money(cents);
}

/** A trust label from the counts a section rests on, in the chat's words
 * (protocol.ts TRUST_WORDS): no call when none is thick, solid when all
 * are, partly thin with the share otherwise. */
function trustFromCounts(thin: number, of: number): TrustLabel {
  if (of === 0 || thin === of) return { trust: 'no call', thinShare: null };
  if (thin === 0) return { trust: 'solid', thinShare: null };
  return { trust: 'partly thin', thinShare: { thin, of } };
}

function trustLine(label: TrustLabel, n: number, unit: SampleUnit, slice: string): string {
  return `${INDENT}Trust: ${trustTextOf(label)} - ${sampleTextOf({ n, unit, slice })}`;
}

// --- section 1: the week ---

/** The week's online clock in two lines; one line saying it is unknown,
 * never 0, when a day of the week has no online minutes. */
function onlineLines(numbers: WeekNumbers): string[] {
  if (numbers.onlineMin === null || numbers.deadMin === null) {
    const untimed = numbers.daysWithoutMinutes;
    return [
      `${INDENT}Hours online and pay for each hour online: unknown, ${String(untimed)} of this week's days ${untimed === 1 ? 'has' : 'have'} no online minutes.`,
    ];
  }
  const hours = Math.floor(numbers.onlineMin / MINUTES_PER_HOUR);
  const minutes = numbers.onlineMin % MINUTES_PER_HOUR;
  return [
    `${INDENT}${String(hours)} h ${String(minutes)} m online, ${rate(numbers.perHrOnlineCents)} for each hour online (${rate(numbers.perHrOnlineNoPromoCents)} without promotions).`,
    `${INDENT}${counted(numbers.deadMin, 'minute')} online with no trip.`,
  ];
}

const ONLINE_TREND = 'For each hour online, and online with no trip';

/** The trend's two online lines. One line in their place when this week
 * has a day with no online minutes, or when too few of the weeks before
 * have them to be a usual; a line more when the usual leaves weeks out. */
function onlineTrendLines(
  numbers: WeekNumbers,
  trend: Extract<Trend, { kind: 'trend' }>,
): string[] {
  const untimed = trend.weeksWithoutMinutes;
  const timed = trend.weeksBefore.length - untimed.length;
  if (numbers.deadMin === null) {
    return [`${INDENT}${ONLINE_TREND}: unknown this week, it has days with no online minutes.`];
  }
  if (trend.deadMin === null) {
    const have = timed === 0 ? 'none' : `only ${String(timed)}`;
    return [
      `${INDENT}${ONLINE_TREND}: no usual to hold them to, ${have} of the weeks before ${timed === 1 ? 'has' : 'have'} online minutes and it takes ${String(MIN_TREND_WEEKS)}.`,
    ];
  }
  return [
    againstLine('For each hour online', numbers.perHrOnlineCents, trend.perHrOnlineCents, ''),
    `${INDENT}Online with no trip: ${counted(numbers.deadMin, 'minute')} against ${String(Math.round(trend.deadMin))} a week.`,
    ...(untimed.length === 0
      ? []
      : [
          `${INDENT}The usual for each hour online reads ${String(timed)} of those weeks: ${untimed.join(', ')} ${untimed.length === 1 ? 'has' : 'have'} no online minutes.`,
        ]),
  ];
}

function weekSection(numbers: WeekNumbers): string[] {
  const isThin = isThinCount(numbers.daysWorked, 'days');
  // The same rule the rankings keep: 5 or fewer trips carry no rate.
  const isThinOnTrips = isThinCount(numbers.trips, 'runs');
  const onTrip = isThinOnTrips
    ? 'too few to rate for each hour on a trip'
    : `${rate(numbers.perHrOnTripCents)} for each hour on a trip`;
  return [
    '1. The week',
    `${INDENT}${money(numbers.totalCents)}: fare ${money(numbers.fareCents)}, promotions ${money(numbers.promotionsCents)}, tips ${money(numbers.tipCents)}.`,
    ...onlineLines(numbers),
    `${INDENT}${counted(numbers.trips, 'trip')}, ${onTrip}.`,
    ...(isThin
      ? [
          `${INDENT}${counted(numbers.daysWorked, 'day')} is too few to read the hourly rate as a pattern; the money is exact.`,
        ]
      : []),
    // Two counts carry the section: the days behind the rate for each hour
    // online, the trips behind the rate for each hour on a trip.
    trustLine(
      trustFromCounts([isThin, isThinOnTrips].filter(Boolean).length, 2),
      numbers.daysWorked,
      'days',
      'the week',
    ),
  ];
}

// --- section 2: trending ---

/** A change in words: "down 6%", "up 12%", or "level" when it rounds to no
 * percent (change.ts). */
function changeWordsOf(change: Change): string {
  if (change.direction === 'level') return 'level';
  return `${change.direction} ${String(Math.round(change.percent))}%`;
}

function againstLine(
  label: string,
  week: number | null,
  before: number | null,
  per: string,
): string {
  const change = changeOf(week, before);
  if (week === null || before === null || change === null) {
    return `${INDENT}${label}: ${rate(week)} against ${rate(before)}${per}.`;
  }
  return `${INDENT}${label}: ${changeWordsOf(change)} (${money(week)} against ${money(before)}${per}).`;
}

function trendSection(numbers: WeekNumbers, trend: Trend): string[] {
  if (trend.kind === 'first-week') {
    return [
      '2. Trending',
      `${INDENT}This is the first week in your record, so there is nothing to hold it against yet.`,
      trustLine(trustFromCounts(0, 0), 0, 'weeks', 'before this one'),
    ];
  }
  if (trend.kind === 'too-few') {
    const before = trend.weeksBefore;
    return [
      '2. Trending',
      `${INDENT}Too few weeks for a trend: ${counted(before.length, 'worked week')} before this one (${before.join(', ')}), and it takes ${String(MIN_TREND_WEEKS)}.`,
      trustLine(trustFromCounts(0, 0), before.length, 'weeks', 'before this one'),
    ];
  }
  const weeks = `${String(trend.weeksBefore.length)} worked weeks before`;
  const missing =
    trend.missingWeeks.length === 0
      ? ''
      : `; no week of ${trend.missingWeeks.join(', ')} in your record`;
  const thin = [numbers.daysWorked, trend.daysBefore].filter((days) =>
    isThinCount(days, 'days'),
  ).length;
  return [
    `2. Trending (against the ${weeks}: ${trend.weeksBefore.join(', ')}${missing})`,
    againstLine('Pay for the week', numbers.totalCents, trend.payCents, ' a week'),
    ...onlineTrendLines(numbers, trend),
    trustLine(
      trustFromCounts(thin, 2),
      numbers.daysWorked + trend.daysBefore,
      'days',
      `the week and the ${String(trend.weeksBefore.length)} weeks before`,
    ),
  ];
}

// --- sections 3 to 5: the rankings ---

interface RankingWords {
  readonly number: number;
  readonly title: string;
  /** What the groups are, said before the record in the heading; empty
   * when the title already says it. */
  readonly subject: string;
  /** What follows "over your N weeks" in the heading. */
  readonly how: string;
  /** The groups in the plural, for the lines that count them. */
  readonly plural: string;
  /** The trust line's slice. */
  readonly slice: string;
  readonly showsBeforeTips: boolean;
  readonly apartLabel: string | null;
}

const ZONE_WORDS: RankingWords = {
  number: 3,
  title: 'Where you make the most',
  subject: 'dropoff zones ',
  how: 'by pay for each hour on a trip; a zone is where a trip ended',
  plural: 'zones',
  slice: 'the zones you can choose',
  showsBeforeTips: false,
  apartLabel: 'Reported, never ranked (not a place you can choose)',
};
const TYPE_WORDS: RankingWords = {
  number: 4,
  title: 'Delivery types',
  subject: '',
  how: 'by pay for each hour on a trip, before tips beside it',
  plural: 'trip types',
  slice: 'every trip type',
  showsBeforeTips: true,
  apartLabel: null,
};
const BAND_WORDS: RankingWords = {
  number: 5,
  title: 'Time of day',
  subject: '',
  how: 'by pay for each hour on a trip; a band is the hours a trip started in',
  plural: 'bands',
  slice: 'every time of day',
  showsBeforeTips: false,
  apartLabel: null,
};

function weekBesideOf(week: GroupFigures | null): string {
  if (week === null) return ' This week: none.';
  if (isThinCount(week.trips, 'runs')) {
    return ` This week: ${counted(week.trips, 'trip')}, too few to rate.`;
  }
  return ` This week: ${rate(week.perHrOnTripCents)}/hr over ${counted(week.trips, 'trip')}.`;
}

function groupLine(group: RankedGroup, words: RankingWords, showsWeek: boolean): string {
  const { record } = group;
  const beforeTips = words.showsBeforeTips
    ? ` (${rate(record.perHrOnTripNoTipCents)} before tips)`
    : '';
  const beside = showsWeek ? weekBesideOf(group.week) : '';
  return `${groupNameOf(group)}: ${rate(record.perHrOnTripCents)}/hr${beforeTips}, ${money(record.totalCents)} over ${counted(record.trips, 'trip')}.${beside}`;
}

/** The groups a section only reports: the first few by name with their
 * trips, the rest counted. */
function reportedLine(label: string, groups: readonly RankedGroup[], plural: string): string[] {
  if (groups.length === 0) return [];
  const named = groups
    .slice(0, MAX_REPORTED_NAMED)
    .map((group) => `${groupNameOf(group)}, ${counted(group.record.trips, 'trip')}`);
  const rest = groups.slice(MAX_REPORTED_NAMED);
  const restTrips = rest.reduce((sum, group) => sum + group.record.trips, 0);
  const more =
    rest.length === 0
      ? []
      : [`and ${String(rest.length)} more ${plural}, ${counted(restTrips, 'trip')}`];
  return [`${INDENT}${label}: ${[...named, ...more].join('; ')}.`];
}

function rankedLines(ranking: Ranking, words: RankingWords, showsWeek: boolean): string[] {
  const thick = `more than ${counted(THIN_LIMITS.runs, 'trip')}`;
  if (ranking.ranked.length < MIN_RANKED) {
    return [
      `${INDENT}No ranking yet: fewer than two ${words.plural} have ${thick}.`,
      ...ranking.ranked.map((group) => `${INDENT}${groupLine(group, words, showsWeek)}`),
    ];
  }
  const rest = ranking.ranked.length - MAX_RANKED_SHOWN;
  return [
    ...ranking.ranked
      .slice(0, MAX_RANKED_SHOWN)
      .map(
        (group, index) => `${INDENT}${String(index + 1)}. ${groupLine(group, words, showsWeek)}`,
      ),
    ...(rest > 0 ? [`${INDENT}and ${String(rest)} more ${words.plural} with ${thick}.`] : []),
  ];
}

function rankingSection(ranking: Ranking, words: RankingWords, weeksOnRecord: number): string[] {
  const isFirstWeek = weeksOnRecord === 1;
  const over = isFirstWeek
    ? 'over this week alone, the first in your record'
    : `over your ${String(weeksOnRecord)} weeks`;
  const considered = [...ranking.ranked, ...ranking.thin];
  const trips = considered.reduce((sum, group) => sum + group.record.trips, 0);
  return [
    `${String(words.number)}. ${words.title} (${words.subject}${over}, ${words.how})`,
    ...rankedLines(ranking, words, !isFirstWeek),
    ...reportedLine('Too few trips to rank', ranking.thin, words.plural),
    ...(words.apartLabel === null
      ? []
      : reportedLine(words.apartLabel, ranking.apart, words.plural)),
    // No ranking is no call, whatever the one thick group shows.
    trustLine(
      ranking.ranked.length < MIN_RANKED
        ? trustFromCounts(0, 0)
        : trustFromCounts(ranking.thin.length, considered.length),
      trips,
      'trips',
      words.slice,
    ),
  ];
}

// --- the whole ---

/** The summary as text: a heading line, then the five sections, a blank
 * line between them. */
export function renderWeeklySummary(summary: WeeklySummary): string {
  const { numbers, trend, weeksOnRecord } = summary;
  const heading = `Weekly summary: week ${numbers.weekStart} to ${numbers.weekEnd}, ${counted(numbers.daysWorked, 'day')} worked`;
  return [
    [heading],
    weekSection(numbers),
    trendSection(numbers, trend),
    rankingSection(summary.zones, ZONE_WORDS, weeksOnRecord),
    rankingSection(summary.types, TYPE_WORDS, weeksOnRecord),
    rankingSection(summary.bands, BAND_WORDS, weeksOnRecord),
  ]
    .map((section) => section.join('\n'))
    .join('\n\n');
}
