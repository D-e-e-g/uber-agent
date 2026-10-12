import { MARKET_TIMEZONE } from '../config.js';
import { formatCentsToDisplayDollars, parseDollarsToCents } from '../money.js';
import { RunSchema, type Run, type RunStatus } from '../schemas.js';
import { localDateClockOf, shiftIsoDate } from '../weather/localTime.js';
import type {
  BreakdownItem,
  FeedActivity,
  FeedActivityStatus,
  TripCard,
  TripComponent,
} from './schemas.js';

// Feed rows and trip cards -> the store's Run rows and the day's other
// earnings, pure. The web app's own day boundary dates every row (4 AM on
// the market clock, D10: the screenshot path's 6 AM cutoff moves to 4 AM in
// PR 3). Money comes from the trip card's settled breakdown, cross-checked
// against the feed row; text is normalized here so the store never sees the
// site's double spaces or ", USA" suffixes. A completed run with a fact
// missing (no trip metadata, no breakdown card, no total line) is refused by
// uuid, never landed as a zero; only cancels, which the site renders with a
// summary card alone, fall back to the feed row's figures, with a note.
// Whether the normalized numbers are TRUE is the reconcile gate's job
// against the weekly statement.

/** Raised when a week's rows cannot be turned into trusted runs: a card
 * missing, settled money disagreeing, a row kind this code has no rule for. */
export class NormalizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NormalizeError';
  }
}

/** A Run as the web path produces it: the store row plus the web-only facts
 * the day and week derivations need (D6 columns, the card's points). */
export type NormalizedRun = Run & { runUuid: string; tripsInRun: number; points: number };

/** A MISC feed row (earnings guarantee, regulatory earnings), dated to its day. */
export interface NormalizedOtherEarning {
  date: string;
  label: string;
  amountCents: number;
  uuid: string;
}

export interface NormalizedWeek {
  runs: readonly NormalizedRun[];
  otherEarnings: readonly NormalizedOtherEarning[];
  /** Where a rule fell back (a cancel's card with no breakdown), one line each. */
  notes: readonly string[];
}

export interface NormalizeInput {
  activities: readonly FeedActivity[];
  /** Trip cards by activity uuid; every TRIP and CT row needs one. */
  cards: ReadonlyMap<string, TripCard>;
}

// --- clock rules ---

/** The app's earnings day starts at 4 AM: a 3:59 AM row belongs to the
 * evening before. A wall-clock rule, so DST nights need no arithmetic.
 * SEAM (D10, PR 3): assemble.ts's SPILLOVER_CUTOFF_MIN is still 6 AM and
 * three readers assume it - the store's run sort (store/csv.ts), the weather
 * join's spillover dating (weather/join.ts) and the read model's gap to the
 * next run (agent/dataset.ts). PR 3 collapses the two constants into one
 * before ingest-web lands web rows in the store. */
const WEB_DAY_START_MIN = 4 * 60;
const MINUTES_PER_HOUR = 60;
const SECONDS_PER_MINUTE = 60;
const HOURS_ON_A_CLOCK = 12;

/** The earnings day of an epoch (seconds): the local date, moved back one
 * day when the local clock is before 4 AM. */
export function earningsDateOf(recognizedAt: number, timeZone = MARKET_TIMEZONE): string {
  const { date, hour, minute } = localDateClockOf(recognizedAt, timeZone);
  const minutes = hour * MINUTES_PER_HOUR + minute;
  return minutes < WEB_DAY_START_MIN ? shiftIsoDate(date, -1) : date;
}

/** The app's clock label: "4:18 PM", "12:05 AM". */
export function clockLabelOf(recognizedAt: number, timeZone = MARKET_TIMEZONE): string {
  const { hour, minute } = localDateClockOf(recognizedAt, timeZone);
  const clockHour = hour % HOURS_ON_A_CLOCK === 0 ? HOURS_ON_A_CLOCK : hour % HOURS_ON_A_CLOCK;
  const meridiem = hour < HOURS_ON_A_CLOCK ? 'AM' : 'PM';
  return `${String(clockHour)}:${String(minute).padStart(2, '0')} ${meridiem}`;
}

// --- text rules ---

const DURATION_PATTERN = /^(?:(\d+) hr)?\s*(?:(\d+) min)?\s*(?:(\d+) sec)?$/;

/** "43 min 58 sec" -> 44, "2 hr 20 min" -> 140: whole minutes, half up, the
 * rounding the app's own daily figures use. */
export function durationMinutesOf(formattedDuration: string): number {
  const trimmed = formattedDuration.trim();
  const match = DURATION_PATTERN.exec(trimmed);
  if (trimmed === '' || match === null) {
    throw new NormalizeError(`unreadable duration ${JSON.stringify(formattedDuration)}`);
  }
  const [, hours = '0', minutes = '0', seconds = '0'] = match;
  return Math.round(
    Number(hours) * MINUTES_PER_HOUR + Number(minutes) + Number(seconds) / SECONDS_PER_MINUTE,
  );
}

const DISTANCE_PATTERN = /^(\d+(?:\.\d+)?) mi$/;
/** The site's "no distance" marker on cancels. */
const NO_DISTANCE = '---';

/** "14.38 mi" -> 14.38; the cancel marker "---" -> 0. */
export function milesOf(formattedDistance: string): number {
  const trimmed = formattedDistance.trim();
  if (trimmed === NO_DISTANCE) return 0;
  const match = DISTANCE_PATTERN.exec(trimmed);
  if (match === null || match[1] === undefined) {
    throw new NormalizeError(`unreadable distance ${JSON.stringify(formattedDistance)}`);
  }
  return Number(match[1]);
}

/** Country suffixes the site renders by locale; the store spells them "US". */
const COUNTRY_SUFFIXES = [/, USA$/, /, EE\. UU\.$/];

/** One space between words, no edge whitespace, the country as "US". */
export function normalizeAddress(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return COUNTRY_SUFFIXES.reduce((value, suffix) => value.replace(suffix, ', US'), collapsed);
}

// --- card reading ---

const BREAKDOWN_CARD_TYPE = 'TripBreakdownCardV2';
const TOTAL_LABEL = 'Your earnings';
const TIP_LABEL = 'Tip';
const TOLL_LABEL_PATTERN = /^Toll/;
const POINTS_PATTERN = /^(\d+) points? earned$/;

function componentsOf(card: TripCard): TripComponent[] {
  return card.cards.flatMap((entry) => entry.components);
}

type BreakdownLine = Pick<BreakdownItem, 'label' | 'formattedValue'>;

/** The earnings breakdown lines with "Base" (nested under "Fare") flattened
 * in; null when the card carries no breakdown card at all. */
function breakdownLinesOf(card: TripCard): BreakdownLine[] | null {
  const breakdownCard = card.cards.find((entry) => entry.type === BREAKDOWN_CARD_TYPE);
  if (breakdownCard === undefined) return null;
  return breakdownCard.components
    .flatMap((component) => component.breakdownListV2?.items ?? [])
    .flatMap((item) => [item, ...(item.items ?? [])]);
}

/** The cents under exactly one matching line; 0 for none (a tip or toll the
 * card does not print); more than one is a card this code cannot read. */
function optionalLineCents(
  lines: readonly BreakdownLine[],
  matches: (label: string) => boolean,
  uuid: string,
): number {
  const found = lines.filter((line) => matches(line.label));
  if (found.length > 1) {
    throw new NormalizeError(
      `${uuid}: the trip card prints ${String(found.length)} lines for ${found.map((line) => `"${line.label}"`).join(', ')}, expected at most one`,
    );
  }
  const [line] = found;
  return line === undefined ? 0 : parseDollarsToCents(line.formattedValue);
}

/** The card's "Your earnings" line, required exactly once. */
function totalLineCents(lines: readonly BreakdownLine[], uuid: string): number {
  const found = lines.filter((line) => line.label === TOTAL_LABEL);
  if (found.length !== 1) {
    throw new NormalizeError(
      `${uuid}: the trip card's breakdown prints "${TOTAL_LABEL}" ${String(found.length)} times, expected exactly once`,
    );
  }
  const [line] = found;
  return line === undefined ? 0 : parseDollarsToCents(line.formattedValue);
}

function pointsOf(card: TripCard): number {
  for (const component of componentsOf(card)) {
    const label = component.statListItemV2?.label;
    const match = label === undefined ? null : POINTS_PATTERN.exec(label);
    if (match !== null && match[1] !== undefined) return Number(match[1]);
  }
  return 0;
}

interface Addresses {
  pickup: string;
  dropoff: string;
}

function cardAddressesOf(card: TripCard): Addresses | null {
  const addresses = componentsOf(card).flatMap(
    (component) => component.addressBlockV2?.addresses ?? [],
  );
  const pickup = addresses.find((entry) => entry.type === 'PICKUP');
  const dropoff = addresses.find((entry) => entry.type === 'DROPOFF');
  if (pickup === undefined || dropoff === undefined) return null;
  return { pickup: pickup.address, dropoff: dropoff.address };
}

// --- row rules ---

const STATUS_MAP: Readonly<Record<FeedActivityStatus, RunStatus>> = {
  COMPLETED: 'completed',
  DRIVER_CANCELED: 'driver_canceled',
  CANCELED: 'customer_canceled_paid',
  UNFULFILLED: 'unfulfilled',
};

interface SettledMoney {
  totalCents: number;
  tipCents: number;
  tollCents: number;
  note: string | null;
}

/** A cancel's card has no breakdown card: the feed row's own total and tip. */
function feedMoneyOf(activity: FeedActivity): SettledMoney {
  const formattedTip = activity.breakdownDetails?.formattedTip ?? null;
  return {
    totalCents: parseDollarsToCents(activity.formattedTotal),
    tipCents: formattedTip === null ? 0 : parseDollarsToCents(formattedTip),
    tollCents: 0,
    note: `${activity.uuid}: the trip card has no breakdown card, the feed row's total and tip were used`,
  };
}

/** The card's settled breakdown, cross-checked against the feed row's total. */
function cardMoneyOf(activity: FeedActivity, lines: readonly BreakdownLine[]): SettledMoney {
  const totalCents = totalLineCents(lines, activity.uuid);
  const feedTotalCents = parseDollarsToCents(activity.formattedTotal);
  if (totalCents !== feedTotalCents) {
    throw new NormalizeError(
      `${activity.uuid}: the feed row says ${activity.formattedTotal} but the trip card's "${TOTAL_LABEL}" says $${formatCentsToDisplayDollars(totalCents)} - settled money disagrees, re-pull the week`,
    );
  }
  return {
    totalCents,
    tipCents: optionalLineCents(lines, (label) => label === TIP_LABEL, activity.uuid),
    tollCents: optionalLineCents(lines, (label) => TOLL_LABEL_PATTERN.test(label), activity.uuid),
    note: null,
  };
}

function settledMoneyOf(activity: FeedActivity, card: TripCard, status: RunStatus): SettledMoney {
  const lines = breakdownLinesOf(card);
  if (lines !== null) return cardMoneyOf(activity, lines);
  if (status === 'completed') {
    throw new NormalizeError(
      `${activity.uuid}: a completed run whose trip card has no ${BREAKDOWN_CARD_TYPE} card - the settled breakdown is missing, re-pull the week`,
    );
  }
  return feedMoneyOf(activity);
}

function addressesOf(activity: FeedActivity, card: TripCard): Addresses {
  if (activity.tripMetaData !== null) {
    return {
      pickup: activity.tripMetaData.pickupAddress,
      dropoff: activity.tripMetaData.dropOffAddress,
    };
  }
  const fromCard = cardAddressesOf(card);
  if (fromCard === null) {
    throw new NormalizeError(
      `${activity.uuid}: neither the feed row nor the trip card carries pickup and dropoff addresses`,
    );
  }
  return fromCard;
}

function tripsInRunOf(status: RunStatus, card: TripCard): number {
  if (status !== 'completed') return 0;
  // A plain trip reports 0 legs; a bundled run reports its leg count.
  return card.metadata.tripLegCount > 0 ? card.metadata.tripLegCount : 1;
}

function statusOf(activity: FeedActivity): RunStatus {
  if (activity.status === null) {
    throw new NormalizeError(`${activity.uuid}: a ${activity.type} row with no status`);
  }
  return STATUS_MAP[activity.status];
}

/** A completed run's duration and distance: the feed row's trip metadata,
 * required (a card alone would leave them as zeros); cancels have none. */
function effortOf(activity: FeedActivity, status: RunStatus): Pick<Run, 'durationMin' | 'miles'> {
  if (status !== 'completed') return { durationMin: 0, miles: 0 };
  if (activity.tripMetaData === null) {
    throw new NormalizeError(
      `${activity.uuid}: a completed run with no trip metadata on its feed row - duration and distance are missing, re-pull the week`,
    );
  }
  return {
    durationMin: durationMinutesOf(activity.tripMetaData.formattedDuration),
    miles: milesOf(activity.tripMetaData.formattedDistance),
  };
}

function cardOf(activity: FeedActivity, cards: NormalizeInput['cards']): TripCard {
  const card = cards.get(activity.uuid);
  if (card === undefined) {
    throw new NormalizeError(
      `${activity.uuid}: no trip card was captured for this ${activity.type} row`,
    );
  }
  if (card.metadata.uuid !== activity.uuid) {
    throw new NormalizeError(
      `${activity.uuid}: the trip card filed under this row belongs to ${card.metadata.uuid}`,
    );
  }
  return card;
}

interface NormalizedRunEntry {
  run: NormalizedRun;
  note: string | null;
}

function toRun(activity: FeedActivity, card: TripCard): NormalizedRunEntry {
  const status = statusOf(activity);
  const money = settledMoneyOf(activity, card, status);
  const addresses = addressesOf(activity, card);
  const tripsInRun = tripsInRunOf(status, card);
  const run = RunSchema.parse({
    earningsDate: earningsDateOf(activity.recognizedAt),
    startTime: clockLabelOf(activity.recognizedAt),
    merchant: normalizeAddress(addresses.pickup),
    type: activity.activityTitle,
    ...effortOf(activity, status),
    totalCents: money.totalCents,
    tipCents: money.tipCents,
    tollCents: money.tollCents,
    status,
    dropoffArea: normalizeAddress(addresses.dropoff),
    runUuid: activity.uuid,
    tripsInRun,
  });
  return {
    run: { ...run, runUuid: activity.uuid, tripsInRun, points: pointsOf(card) },
    note: money.note,
  };
}

function toOtherEarning(activity: FeedActivity): NormalizedOtherEarning {
  return {
    date: earningsDateOf(activity.recognizedAt),
    label: activity.activityTitle,
    amountCents: parseDollarsToCents(activity.formattedTotal),
    uuid: activity.uuid,
  };
}

/** The feed repeats rows across pages; an exact repeat is dropped, a repeat
 * whose read facts changed is a lie one of the two pages told. */
function dedupe(activities: readonly FeedActivity[]): FeedActivity[] {
  const readFacts = (activity: FeedActivity) =>
    [
      activity.formattedTotal,
      activity.breakdownDetails?.formattedTip ?? '',
      String(activity.recognizedAt),
      activity.status ?? '',
      activity.type,
    ].join(' | ');
  const seen = new Map<string, FeedActivity>();
  for (const activity of activities) {
    const first = seen.get(activity.uuid);
    if (first === undefined) {
      seen.set(activity.uuid, activity);
    } else if (readFacts(first) !== readFacts(activity)) {
      throw new NormalizeError(
        `${activity.uuid}: the feed lists this row twice with different facts, (${readFacts(first)}) and (${readFacts(activity)})`,
      );
    }
  }
  return [...seen.values()];
}

/** Store order: earnings day, then the row's own instant - within one
 * earnings day the epochs are one contiguous interval, so the small hours
 * follow the evening and a repeated fall-back hour still orders. */
function sortedByDay<T>(entries: readonly { date: string; recognizedAt: number; value: T }[]): T[] {
  return [...entries]
    .sort((a, b) =>
      a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.recognizedAt - b.recognizedAt,
    )
    .map((entry) => entry.value);
}

/** Normalize one week's deduped feed rows and their cards. Pure: the
 * inputs stay untouched; refusals throw NormalizeError. */
export function normalizeWeek(input: NormalizeInput): NormalizedWeek {
  const activities = dedupe(input.activities);
  const quests = activities.filter((activity) => activity.type === 'QUEST');
  const paidQuest = quests.find((quest) => parseDollarsToCents(quest.formattedTotal) !== 0);
  if (paidQuest !== undefined) {
    throw new NormalizeError(
      `${paidQuest.uuid}: a QUEST row carrying ${paidQuest.formattedTotal} - unknown money, no rule places it`,
    );
  }
  const runEntries = activities
    .filter((activity) => activity.type === 'TRIP' || activity.type === 'CT')
    .map((activity) => ({
      date: earningsDateOf(activity.recognizedAt),
      recognizedAt: activity.recognizedAt,
      value: toRun(activity, cardOf(activity, input.cards)),
    }));
  const otherEarnings = activities
    .filter((activity) => activity.type === 'MISC')
    .map((activity) => ({
      date: earningsDateOf(activity.recognizedAt),
      recognizedAt: activity.recognizedAt,
      value: toOtherEarning(activity),
    }));
  const runs = sortedByDay(runEntries);
  return {
    runs: runs.map((entry) => entry.run),
    otherEarnings: sortedByDay(otherEarnings),
    notes: runs.flatMap((entry) => (entry.note === null ? [] : [entry.note])),
  };
}
