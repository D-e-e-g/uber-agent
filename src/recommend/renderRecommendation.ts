import { THIN_LIMITS, isThinCount } from '../agent/sampleSize.js';
import { counted, groupNameOf, money, ordinal } from '../summary/words.js';
import type { DayStanding } from './dayStanding.js';
import type { RainFigures, Recommendation, RecordSpan } from './recommendation.js';
import type { TimeFigures, TimesOfDay } from './timesOfDay.js';

// The recommendation as he reads it (M7): short plain sentences, his own
// numbers first, every line written here. No time is named as the pick
// (his call 7), the age of the record is on the first line (his call 6),
// and nothing uses a word he had to ask about on the plan page.

const INDENT = '  ';
const DAY_NAMES: Readonly<Record<string, string>> = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Wed: 'Wednesday',
  Thu: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
};
const RATE_WORDS = 'an hour on a trip';

const dayNameOf = (dayOfWeek: string): string => DAY_NAMES[dayOfWeek] ?? dayOfWeek;
const rateOf = (cents: number | null): string => (cents === null ? 'no rate' : money(cents));
const bandNameOf = (time: TimeFigures): string => groupNameOf({ name: time.name, quality: null });

function headingOf(forDate: string, dayName: string, record: RecordSpan): string {
  const age =
    record.ageWeeks === 0
      ? `Your record runs to ${record.lastDay}.`
      : `Your record stops ${record.lastDay}, ${counted(record.ageWeeks, 'week')} before.`;
  return `Going out ${dayName} ${forDate}? ${age}`;
}

function dayLines(day: DayStanding): string[] {
  const dayName = dayNameOf(day.dayOfWeek);
  const allDays = rateOf(day.allDays.rateCents);
  if (day.rateCents === null || day.place === null) {
    const has =
      day.days === 0
        ? `No ${dayName} on your record.`
        : `${counted(day.days, dayName)} on your record. That is too few to rate (more than ${String(THIN_LIMITS.days)} are needed).`;
    return [has, `All days: ${allDays} for each hour online, promotions left out.`];
  }
  const promotions =
    day.promotions === null
      ? 'Promotions are left out.'
      : `Promotions are left out. With them: ${money(day.promotions.rateWithCents)}. They were ${String(day.promotions.percent)}% of ${dayName} pay.`;
  return [
    `${money(day.rateCents)} for each hour online on ${dayName}s, over ${counted(day.days, 'day')}. All days: ${allDays}.`,
    `${dayName} is ${ordinal(day.place)} of the ${String(day.ratedDays)} days of the week with enough days to rate.`,
    promotions,
  ];
}

function figuresOf(time: TimeFigures): string {
  return `${bandNameOf(time)}, ${rateOf(time.rateCents)} ${RATE_WORDS}, ${counted(time.trips, 'trip')}`;
}

/** The middle wait after a trip, in his words; nothing with no wait to
 * read. */
function waitWordsOf(medianWaitMin: number | null): string {
  if (medianWaitMin === null) return '';
  const minutes = Math.round(medianWaitMin);
  return minutes === 0
    ? ' No wait after a trip half the time.'
    : ` Wait after a trip: ${counted(minutes, 'minute')} or less half the time.`;
}

function rankedLine(time: TimeFigures, index: number): string {
  const wait = waitWordsOf(time.medianWaitMin);
  return `${String(index + 1)}. ${bandNameOf(time)}: ${rateOf(time.rateCents)} ${RATE_WORDS}, ${counted(time.trips, 'trip')}.${wait}`;
}

function recentWordsOf(weeks: number): string {
  return weeks === 1 ? 'your last week' : `your last ${String(weeks)} weeks`;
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
    ...(times.notDriven.length === 0
      ? []
      : [
          `Not driven in ${recentWordsOf(times.recentWeeks)}: ${times.notDriven.map(figuresOf).join('; ')}.`,
        ]),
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

function rainLines(rain: RainFigures | null): string[] {
  const forecast = 'No forecast here. Check yours.';
  if (rain === null) return ['No trips in rain on your record to compare.', forecast];
  const on = `${counted(rain.rain.trips, 'trip')} on ${counted(rain.rain.days, 'day')}`;
  if (isThinCount(rain.rain.trips, 'runs')) {
    return [`${on} in rain on your record. That is too few to rate.`, forecast];
  }
  return [
    `${money(rain.rain.rateCents)} ${RATE_WORDS} in rain, ${on}. Dry: ${money(rain.dry.rateCents)}, ${counted(rain.dry.trips, 'trip')}.`,
    forecast,
  ];
}

function sureLines(record: RecordSpan): string[] {
  return [
    `Your record is ${counted(record.days, 'day')} and ${counted(record.trips, 'trip')}, ${record.firstDay} to ${record.lastDay}.`,
    ...(record.ageWeeks === 0
      ? []
      : [
          `It stops ${counted(record.ageWeeks, 'week')} before this day. Land the weeks since to keep this current.`,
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
