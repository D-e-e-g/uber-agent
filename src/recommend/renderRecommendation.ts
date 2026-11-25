import { THIN_LIMITS, isThinCount } from '../agent/sampleSize.js';
import { counted, groupNameOf, money, ordinal } from '../summary/words.js';
import type { DayStanding } from './dayStanding.js';
import type {
  RainClassFigures,
  RainFigures,
  Recommendation,
  RecordSpan,
} from './recommendation.js';
import type { TimeFigures, TimesOfDay } from './timesOfDay.js';

// The recommendation as he reads it (M7): short plain sentences, his own
// numbers first, every line written here. No time is named as the pick
// (his call 7), the age of the record is on the first line (his call 6),
// and nothing uses a word he had to ask about on the plan page.

const INDENT = '  ';
export const DAY_NAMES: Readonly<Record<string, string>> = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Wed: 'Wednesday',
  Thu: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
};
const RATE_WORDS = 'an hour on a trip';
const DAYS_PER_WEEK = 7;
/** Under this many days the age of the record is said in days. */
const WEEKS_FROM_DAYS = 14;

const dayNameOf = (dayOfWeek: string): string => DAY_NAMES[dayOfWeek] ?? dayOfWeek;
const rateOf = (cents: number | null): string => (cents === null ? 'no rate' : money(cents));
const bandNameOf = (time: TimeFigures): string => groupNameOf({ name: time.name, quality: null });

/** How far the record stops before the day asked about: days at first,
 * whole weeks from two weeks on. */
function ageWordsOf(ageDays: number): string {
  return ageDays < WEEKS_FROM_DAYS
    ? counted(ageDays, 'day')
    : counted(Math.floor(ageDays / DAYS_PER_WEEK), 'week');
}

function headingOf(forDate: string, dayName: string, record: RecordSpan): string {
  const age =
    record.ageDays === 0
      ? `Your record runs to ${record.lastDay}.`
      : `Your record stops ${record.lastDay}, ${ageWordsOf(record.ageDays)} before.`;
  return `Going out ${dayName} ${forDate}? ${age}`;
}

/** What a day of the week too thin to rate has on record. Days landed
 * with no online minutes are on record and in no rate, so they are said
 * apart: "1 Monday" would be wrong of a man who drove eight. */
function thinDayLine(day: DayStanding, dayName: string): string {
  const needed = `more than ${String(THIN_LIMITS.days)}`;
  if (day.daysWithoutMinutes > 0) {
    const all = counted(day.days + day.daysWithoutMinutes, dayName);
    return `${all} on your record, ${String(day.days)} with online minutes. That is too few to rate (${needed} with minutes are needed).`;
  }
  return day.days === 0
    ? `No ${dayName} on your record.`
    : `${counted(day.days, dayName)} on your record. That is too few to rate (${needed} are needed).`;
}

function dayLines(day: DayStanding): string[] {
  const dayName = dayNameOf(day.dayOfWeek);
  const allDays = rateOf(day.allDaysRateCents);
  if (day.rateCents === null || day.place === null) {
    return [
      thinDayLine(day, dayName),
      `All days: ${allDays} for each hour online, promotions left out.`,
    ];
  }
  const untimed = day.daysWithoutMinutes;
  const promotions =
    day.promotions === null
      ? 'Promotions are left out.'
      : `Promotions are left out. With them: ${money(day.promotions.rateWithCents)}. They were ${String(day.promotions.percent)}% of ${dayName} pay.`;
  return [
    `${money(day.rateCents)} for each hour online on ${dayName}s, over ${counted(day.days, 'day')}. All days: ${allDays}.`,
    day.ratedDays === 1
      ? `${dayName} is the only day of the week with enough days to rate.`
      : `${dayName} is ${ordinal(day.place)} of the ${String(day.ratedDays)} days of the week with enough days to rate.`,
    promotions,
    ...(untimed === 0
      ? []
      : [
          `${String(untimed)} more ${dayName}${untimed === 1 ? ' has' : 's have'} no online minutes and ${untimed === 1 ? 'is' : 'are'} not in this rate.`,
        ]),
  ];
}

/** The middle wait after a trip, with the waits it is read from; nothing
 * when they are too few to say. */
function waitWordsOf(time: TimeFigures): string {
  if (time.medianWaitMin === null || isThinCount(time.waits, 'runs')) return '';
  const minutes = Math.round(time.medianWaitMin);
  const half = minutes === 0 ? 'no wait at all' : `${counted(minutes, 'minute')} or less`;
  return ` Of ${String(time.waits)} waits after a trip, half were ${half}.`;
}

function rankedLine(time: TimeFigures, index: number): string {
  return `${String(index + 1)}. ${bandNameOf(time)}: ${rateOf(time.rateCents)} ${RATE_WORDS}, ${counted(time.trips, 'trip')}.${waitWordsOf(time)}`;
}

/** A time left out of the ranking: its figures in the scope (no rate on
 * too few trips), and the trips it did have in the last weeks. */
function leftOutWords(time: TimeFigures, those: string): string {
  const rate = isThinCount(time.trips, 'runs') ? '' : `${rateOf(time.rateCents)} ${RATE_WORDS}, `;
  const recent = time.recentTrips === 0 ? 'none' : String(time.recentTrips);
  return `${bandNameOf(time)}, ${rate}${counted(time.trips, 'trip')}, ${recent} in ${those}`;
}

function leftOutLine(times: TimesOfDay): string[] {
  if (times.leftOut.length === 0) return [];
  const isOneWeek = times.recentWeeks === 1;
  const span = isOneWeek ? 'your last week' : `your last ${String(times.recentWeeks)} weeks`;
  const those = isOneWeek ? 'that week' : 'those weeks';
  return [
    `Left out, ${String(THIN_LIMITS.runs)} trips or fewer in ${span}: ${times.leftOut.map((time) => leftOutWords(time, those)).join('; ')}.`,
  ];
}

function timeLines(times: TimesOfDay, day: DayStanding): string[] {
  const dayName = dayNameOf(day.dayOfWeek);
  const isOneDay = times.scope === 'day of week';
  const over = isOneDay ? `on ${dayName}s` : `over every day (too few ${dayName}s to split)`;
  const tooFew = times.tooFew.map((time) => `${bandNameOf(time)}, ${counted(time.trips, 'trip')}`);
  return [
    `The times of day you drive now, ${over}:`,
    ...(times.ranked.length === 0
      ? ['None has enough trips to rate.']
      : times.ranked.map(rankedLine)),
    ...(tooFew.length === 0
      ? []
      : [`Too few ${isOneDay ? `${dayName} ` : ''}trips to rate: ${tooFew.join('; ')}.`]),
    ...leftOutLine(times),
    'No time is picked for you yet. Your record is too short to check a pick.',
  ];
}

function zoneLines({ zones }: Recommendation): string[] {
  if (zones.length === 0) {
    return [
      `No zone ranking yet: it takes two zones with more than ${String(THIN_LIMITS.runs)} trips.`,
    ];
  }
  return [
    ...zones.map(
      (zone, index) =>
        `${String(index + 1)}. ${groupNameOf(zone)}: ${rateOf(zone.record.perHrOnTripCents)} ${RATE_WORDS}, ${counted(zone.record.trips, 'trip')}.`,
    ),
    'This is where well-paid orders ended, over your whole record. It is not where to wait.',
  ];
}

/** Whether trips of a rain class are enough to rate: more than the thin
 * limit of trips, on more than the thin limit of days. */
function isRated(figures: RainClassFigures): boolean {
  return (
    figures.rateCents !== null &&
    !isThinCount(figures.trips, 'runs') &&
    !isThinCount(figures.days, 'days')
  );
}

function rainLines(rain: RainFigures): string[] {
  const forecast = 'No forecast here. Check yours.';
  if (rain.kind === 'no weather') {
    return ['No weather on your record. Run fetch-weather to add it.', forecast];
  }
  const { rain: wet, dry } = rain;
  if (wet.trips === 0) return ['No trip in rain on your record.', forecast];
  const on = (figures: RainClassFigures): string =>
    `${counted(figures.trips, 'trip')} on ${counted(figures.days, 'day')}`;
  if (!isRated(wet) || !isRated(dry)) {
    return [
      `${on(wet)} in rain and ${on(dry)} dry on your record. That is too few to compare.`,
      forecast,
    ];
  }
  return [
    `${rateOf(wet.rateCents)} ${RATE_WORDS} in rain, ${on(wet)}. Dry: ${rateOf(dry.rateCents)}, ${on(dry)}.`,
    forecast,
  ];
}

/** How many days of the record a rate for each hour online can read. */
function untimedRecordLines(record: RecordSpan): string[] {
  const untimed = record.days - record.daysWithMinutes;
  if (untimed === 0) return [];
  if (record.daysWithMinutes === 0) {
    return ['None of those days has online minutes: there is no pay for each hour online to read.'];
  }
  return [
    `${String(untimed)} of those days ${untimed === 1 ? 'has' : 'have'} no online minutes: pay for each hour online reads the other ${String(record.daysWithMinutes)}.`,
  ];
}

function sureLines(record: RecordSpan): string[] {
  return [
    `Your record is ${counted(record.days, 'day')} and ${counted(record.trips, 'trip')}, ${record.firstDay} to ${record.lastDay}.`,
    ...untimedRecordLines(record),
    ...(record.ageDays === 0
      ? []
      : [
          `It stops ${ageWordsOf(record.ageDays)} before this day. Land the weeks since to keep this current.`,
        ]),
    'Not on record: online time by hour, where you waited, offers you declined.',
  ];
}

function section(title: string, lines: readonly string[]): string[] {
  return ['', title, ...lines.map((line) => `${INDENT}${line}`)];
}

export function renderRecommendation(recommendation: Recommendation): string {
  const { forDate, record, day, times, rain } = recommendation;
  return [
    headingOf(forDate, dayNameOf(day.dayOfWeek), record),
    ...section('THE DAY', dayLines(day)),
    ...section('WHEN', timeLines(times, day)),
    ...section('WHERE ORDERS WENT', zoneLines(recommendation)),
    ...section('RAIN', rainLines(rain)),
    ...section('HOW SURE', sureLines(record)),
  ].join('\n');
}
