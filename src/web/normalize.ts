import { MARKET_TIMEZONE } from '../config.js';
import { DAY_START_MIN } from '../dayBoundary.js';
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
// earnings, pure. The app's own day boundary dates every row (4 AM on the
// market clock, dayBoundary.ts's DAY_START_MIN, D10). Money comes from the
// trip card's settled breakdown; duration and distance come from the feed
// row. Where the row and the card disagree on the money, the card's is taken,
// with a note: the row can be stale (a tip added after it was written). One
// more exception, with a note: a bundled run that took on more orders after
// its feed row was written is taken whole from its card (money, duration,
// distance), because the row still describes the first order alone. Text is
// normalized here so the store never sees the
// site's double spaces or ", USA" suffixes. A completed run with a fact
// missing (no trip metadata, no breakdown card, no total line) is refused by
// uuid, never landed as a zero; only cancels, which the site renders with a
// summary card alone, fall back to the feed row's figures, with a note. A
// QUEST row is a Quest's marker and carries no money into the store: its pay
// is a MISC row. Whether the normalized numbers are TRUE is the reconcile
// gate's job against the weekly statement.

/** Raised when a week's rows cannot be turned into trusted runs: a card
 * missing, a card that does not agree with itself, a figure that cannot be
 * read or stored. */
export class NormalizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NormalizeError';
  }
}

/** A Run as the web path produces it: the store row plus the web-only facts
 * the day and week derivations need (D6 columns, the card's points, and the
 * run's own other earnings: an adjustment its trip card prints under "Other
 * earnings", inside its total, which the statement files under the week's
 * other earnings and not under fare). */
export type NormalizedRun = Run & {
  runUuid: string;
  tripsInRun: number;
  points: number;
  otherEarningsCents: number;
};

/** A MISC feed row (earnings guarantee, regulatory earnings, a Quest's pay), dated to its day. */
export interface NormalizedOtherEarning {
  date: string;
  label: string;
  amountCents: number;
  uuid: string;
}

export interface NormalizedWeek {
  runs: readonly NormalizedRun[];
  otherEarnings: readonly NormalizedOtherEarning[];
  /** Where a rule fell back (a cancel's card with no breakdown), took the
   * card over the row (money that disagrees, a run that grew) or left a
   * row's money out (a paid QUEST row), one line each. */
  notes: readonly string[];
}

export interface NormalizeInput {
  activities: readonly FeedActivity[];
  /** Trip cards by activity uuid; every TRIP and CT row needs one. */
  cards: ReadonlyMap<string, TripCard>;
}

// --- clock rules ---

// The 4 AM boundary is dayBoundary.ts's DAY_START_MIN, the one rule every
// path dates by; here it is applied to the market clock of an epoch rather
// than to a clock label, so DST nights need no arithmetic.
const MINUTES_PER_HOUR = 60;
const SECONDS_PER_MINUTE = 60;
const HOURS_ON_A_CLOCK = 12;

/** The earnings day of an epoch (seconds): the local date, moved back one
 * day when the local clock is before 4 AM. */
export function earningsDateOf(recognizedAt: number, timeZone = MARKET_TIMEZONE): string {
  const { date, hour, minute } = localDateClockOf(recognizedAt, timeZone);
  const minutes = hour * MINUTES_PER_HOUR + minute;
  return minutes < DAY_START_MIN ? shiftIsoDate(date, -1) : date;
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

/** "43 min 58 sec" -> 2638, "2 hr 20 min" -> 8400: the duration in seconds. */
function durationSecondsOf(formattedDuration: string): number {
  const trimmed = formattedDuration.trim();
  const match = DURATION_PATTERN.exec(trimmed);
  if (trimmed === '' || match === null) {
    throw new NormalizeError(`unreadable duration ${JSON.stringify(formattedDuration)}`);
  }
  const [, hours = '0', minutes = '0', seconds = '0'] = match;
  return (
    (Number(hours) * MINUTES_PER_HOUR + Number(minutes)) * SECONDS_PER_MINUTE + Number(seconds)
  );
}

/** "43 min 58 sec" -> 44, "2 hr 20 min" -> 140: whole minutes, half up, the
 * rounding the app's own daily figures use. */
export function durationMinutesOf(formattedDuration: string): number {
  return Math.round(durationSecondsOf(formattedDuration) / SECONDS_PER_MINUTE);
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
/** The group a trip card lists a toll under when it is paid back beside
 * the pay, after "Your earnings". */
const REFUNDS_LABEL = 'Refunds';
/** What the card says he is owed in all: the pay plus the refunds. */
const TRIP_BALANCE_LABEL = 'Trip balance';
const OTHER_EARNINGS_LABEL = 'Other earnings';
const POINTS_PATTERN = /^(\d+) points? earned$/;
const DURATION_LABEL = 'Duration';
const DISTANCE_LABEL = 'Distance';

function componentsOf(card: TripCard): TripComponent[] {
  return card.cards.flatMap((entry) => entry.components);
}

type BreakdownLine = Pick<BreakdownItem, 'label' | 'formattedValue'>;

/** The earnings card's top-level lines, each with the lines under it;
 * null when the card carries no breakdown card at all. */
function breakdownItemsOf(card: TripCard): BreakdownItem[] | null {
  const breakdownCard = card.cards.find((entry) => entry.type === BREAKDOWN_CARD_TYPE);
  if (breakdownCard === undefined) return null;
  return breakdownCard.components.flatMap((component) => component.breakdownListV2?.items ?? []);
}

/** The earnings breakdown lines with the nested ones ("Base" under "Fare",
 * "Toll" under "Refunds") flattened in; null with no breakdown card. */
function breakdownLinesOf(card: TripCard): BreakdownLine[] | null {
  return breakdownItemsOf(card)?.flatMap((item) => [item, ...(item.items ?? [])]) ?? null;
}

/** Whether the card pays its toll back beside the pay: a Toll line under
 * "Refunds". Any other toll line (under Fare, or on its own before "Your
 * earnings") is inside the pay. */
function isTollBesidePay(card: TripCard): boolean {
  return (breakdownItemsOf(card) ?? []).some(
    (item) =>
      item.label === REFUNDS_LABEL &&
      (item.items ?? []).some((line) => TOLL_LABEL_PATTERN.test(line.label)),
  );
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

type Effort = Pick<Run, 'durationMin' | 'miles'>;

/** A run's money and effort as the store takes them, with the fallback or
 * exception that produced them, if any. */
interface SettledRun extends Effort, RunMoney {
  note: string | null;
}

/** A run's money as its trip card prints it. */
interface RunMoney {
  totalCents: number;
  tipCents: number;
  tollCents: number;
  /** The card's "Other earnings" line: inside the total, not fare. */
  otherEarningsCents: number;
}

const dollarsOf = (cents: number): string => `$${formatCentsToDisplayDollars(cents)}`;

/** A toll printed inside the pay (under Fare, or on its own before "Your
 * earnings") is part of it, so with the tip it must fit in it. */
function assertInsideTollFits(money: RunMoney, uuid: string): void {
  const { totalCents, tipCents, tollCents } = money;
  if (tollCents === 0 || tipCents + tollCents <= totalCents) return;
  const printed =
    tipCents === 0
      ? `a toll of ${dollarsOf(tollCents)}`
      : `a toll of ${dollarsOf(tollCents)} and a tip of ${dollarsOf(tipCents)}`;
  const rule = tipCents === 0 ? 'a toll inside the pay' : 'together they';
  throw new NormalizeError(
    `${uuid}: the trip card prints ${printed} inside "${TOTAL_LABEL}" of ${dollarsOf(totalCents)} - ${rule} cannot exceed it`,
  );
}

/** A toll paid back beside the pay has no bound in the pay; the card's own
 * sum is its check: "Trip balance" = "Your earnings" + "Refunds". */
function assertTripBalanceHolds(card: TripCard, totalCents: number, uuid: string): void {
  const items = breakdownItemsOf(card) ?? [];
  const centsOf = (label: string): number | null => {
    const item = items.find((entry) => entry.label === label);
    return item === undefined ? null : parseDollarsToCents(item.formattedValue);
  };
  const refundsCents = centsOf(REFUNDS_LABEL) ?? 0;
  const balanceCents = centsOf(TRIP_BALANCE_LABEL);
  if (balanceCents === null) {
    throw new NormalizeError(
      `${uuid}: the trip card prints "${REFUNDS_LABEL}" of ${dollarsOf(refundsCents)} with no "${TRIP_BALANCE_LABEL}" to hold them to`,
    );
  }
  if (totalCents + refundsCents !== balanceCents) {
    throw new NormalizeError(
      `${uuid}: the trip card's "${TRIP_BALANCE_LABEL}" of ${dollarsOf(balanceCents)} is not its "${TOTAL_LABEL}" of ${dollarsOf(totalCents)} plus its "${REFUNDS_LABEL}" of ${dollarsOf(refundsCents)}`,
    );
  }
}

/** The card's money, held to what a card can print: a toll inside the pay
 * fits in it with the tip, a toll beside the pay agrees with the card's
 * trip balance, and other earnings with the tip do not exceed the pay. */
function cardMoneyOf(card: TripCard, lines: readonly BreakdownLine[], uuid: string): RunMoney {
  const totalCents = totalLineCents(lines, uuid);
  const money: RunMoney = {
    totalCents,
    tipCents: optionalLineCents(lines, (label) => label === TIP_LABEL, uuid),
    tollCents: optionalLineCents(lines, (label) => TOLL_LABEL_PATTERN.test(label), uuid),
    otherEarningsCents: optionalLineCents(lines, (label) => label === OTHER_EARNINGS_LABEL, uuid),
  };
  if (isTollBesidePay(card)) assertTripBalanceHolds(card, totalCents, uuid);
  else assertInsideTollFits(money, uuid);
  if (money.otherEarningsCents + money.tipCents > totalCents) {
    throw new NormalizeError(
      `${uuid}: the trip card prints other earnings of ${dollarsOf(money.otherEarningsCents)} and a tip of ${dollarsOf(money.tipCents)}, more than its "${TOTAL_LABEL}" of ${dollarsOf(totalCents)}`,
    );
  }
  return money;
}

/** A completed run's duration and distance: the feed row's trip metadata,
 * required (a card alone would leave them as zeros); cancels have none. */
function feedEffortOf(activity: FeedActivity, status: RunStatus): Effort {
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

/** The value the trip card prints under one stat label: null for none; more
 * than one is a card this code cannot read (never the first of two). */
function cardStatOf(card: TripCard, label: string, uuid: string): string | null {
  const found = componentsOf(card)
    .flatMap((component) => component.statTable?.stats ?? [])
    .filter((stat) => stat.label === label);
  if (found.length > 1) {
    throw new NormalizeError(
      `${uuid}: the trip card prints "${label}" ${String(found.length)} times, expected at most once`,
    );
  }
  return found[0]?.value ?? null;
}

/** A card figure read by a text rule, its refusal naming the run and the card. */
function cardFigureOf(uuid: string, read: () => number): number {
  try {
    return read();
  } catch (error: unknown) {
    if (error instanceof NormalizeError) {
      throw new NormalizeError(`${uuid}: on the trip card, ${error.message}`);
    }
    throw error;
  }
}

/** A bundled run carries at least this many orders. */
const MIN_BUNDLED_ORDERS = 2;

/** The card's whole-run effort when the run took on more orders after its
 * feed row was written, else null. The row then still describes the first
 * order alone while the card of the same run counts every order, and a
 * re-pull serves the same row. Every sign must agree: a completed, bundled
 * run whose card says more money over a longer duration (in seconds, not
 * rounded minutes) and a longer distance. Anything less is not this: the
 * card's money is still taken, and the row's duration and distance are
 * kept. Duration and distance have no gate behind them, which is why the
 * card must corroborate itself on all three before its own replace the
 * row's. */
function grownRunEffortOf(
  activity: FeedActivity,
  card: TripCard,
  status: RunStatus,
  cardTotalCents: number,
): Effort | null {
  const feed = activity.tripMetaData;
  if (status !== 'completed' || feed === null) return null;
  if (card.metadata.tripLegCount < MIN_BUNDLED_ORDERS) return null;
  if (cardTotalCents <= parseDollarsToCents(activity.formattedTotal)) return null;
  const duration = cardStatOf(card, DURATION_LABEL, activity.uuid);
  const distance = cardStatOf(card, DISTANCE_LABEL, activity.uuid);
  if (duration === null || distance === null) return null;
  const cardSeconds = cardFigureOf(activity.uuid, () => durationSecondsOf(duration));
  const cardMiles = cardFigureOf(activity.uuid, () => milesOf(distance));
  const isLonger = cardSeconds > durationSecondsOf(feed.formattedDuration);
  const isFarther = cardMiles > milesOf(feed.formattedDistance);
  if (!isLonger || !isFarther) return null;
  return { durationMin: Math.round(cardSeconds / SECONDS_PER_MINUTE), miles: cardMiles };
}

/** A card taken over its feed row must back its breakdown with its own
 * total, the one money figure on the card outside the breakdown: no row
 * agrees with it any more, so the card has to agree with itself. */
function assertCardBacksItsTotal(activity: FeedActivity, card: TripCard, totalCents: number): void {
  const ownTotal = card.metadata.formattedTotal;
  if (ownTotal === dollarsOf(totalCents)) return;
  throw new NormalizeError(
    `${activity.uuid}: the feed row says ${activity.formattedTotal} and the trip card's "${TOTAL_LABEL}" says ${dollarsOf(totalCents)}, but the card's own total says ${ownTotal} - a card that does not agree with itself is not taken over its row`,
  );
}

/** The card's settled breakdown, held against the feed row's total. Where
 * the two disagree the card's money is taken (his call of 2026-11-27: the
 * row can be stale, as for a tip added after it was written, and a re-pull
 * serves the same row) and a note names both amounts; the statement gate
 * then holds the week's money to the cent, so a week whose cards do not
 * sum to the statement still stays out. The row's duration and distance
 * are kept, unless the card is that of a run that grew after its row. */
function cardSettledRunOf(
  activity: FeedActivity,
  card: TripCard,
  lines: readonly BreakdownLine[],
  status: RunStatus,
  feedEffort: Effort,
): SettledRun {
  const money = cardMoneyOf(card, lines, activity.uuid);
  const { totalCents } = money;
  if (totalCents === parseDollarsToCents(activity.formattedTotal)) {
    return { ...money, ...feedEffort, note: null };
  }
  assertCardBacksItsTotal(activity, card, totalCents);
  const cardTotal = dollarsOf(totalCents);
  const grownEffort = grownRunEffortOf(activity, card, status, totalCents);
  if (grownEffort === null) {
    // A cancel has no duration or distance to keep.
    const kept = status === 'completed' ? ", the row's duration and distance kept" : '';
    return {
      ...money,
      ...feedEffort,
      note: `${activity.uuid}: the feed row says ${activity.formattedTotal} but the trip card's "${TOTAL_LABEL}" says ${cardTotal} - the trip card's money was used${kept}`,
    };
  }
  return {
    ...money,
    ...grownEffort,
    note:
      `${activity.uuid}: the feed row says ${activity.formattedTotal} over ${String(feedEffort.durationMin)} min but the trip card says ` +
      `${cardTotal} over ${String(grownEffort.durationMin)} min across ${String(card.metadata.tripLegCount)} orders - ` +
      `the run grew after its feed row, the card's money, duration and distance were used`,
  };
}

/** A cancel's card has no breakdown card: the feed row's own total and tip. */
function feedSettledRunOf(activity: FeedActivity, feedEffort: Effort): SettledRun {
  const formattedTip = activity.breakdownDetails?.formattedTip ?? null;
  return {
    totalCents: parseDollarsToCents(activity.formattedTotal),
    tipCents: formattedTip === null ? 0 : parseDollarsToCents(formattedTip),
    tollCents: 0,
    otherEarningsCents: 0,
    ...feedEffort,
    note: `${activity.uuid}: the trip card has no breakdown card, the feed row's total and tip were used`,
  };
}

function settledRunOf(activity: FeedActivity, card: TripCard, status: RunStatus): SettledRun {
  const feedEffort = feedEffortOf(activity, status);
  const lines = breakdownLinesOf(card);
  if (lines !== null) return cardSettledRunOf(activity, card, lines, status, feedEffort);
  if (status === 'completed') {
    throw new NormalizeError(
      `${activity.uuid}: a completed run whose trip card has no ${BREAKDOWN_CARD_TYPE} card - the settled breakdown is missing, re-pull the week`,
    );
  }
  return feedSettledRunOf(activity, feedEffort);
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

/** The store's row for a run, its refusal naming the run: the card's
 * figures are untrusted, and the store's rules (a canceled run carries no
 * tip, a tip fits in its total) may not hold for them. */
function storedRunOf(uuid: string, fields: Record<string, unknown>): Run {
  const parsed = RunSchema.safeParse(fields);
  if (parsed.success) return parsed.data;
  const reasons = parsed.error.issues.map((issue) => issue.message).join('; ');
  throw new NormalizeError(`${uuid}: the run's figures cannot be stored - ${reasons}`);
}

function toRun(activity: FeedActivity, card: TripCard): NormalizedRunEntry {
  const status = statusOf(activity);
  const settled = settledRunOf(activity, card, status);
  const addresses = addressesOf(activity, card);
  const tripsInRun = tripsInRunOf(status, card);
  const run = storedRunOf(activity.uuid, {
    earningsDate: earningsDateOf(activity.recognizedAt),
    startTime: clockLabelOf(activity.recognizedAt),
    merchant: normalizeAddress(addresses.pickup),
    type: activity.activityTitle,
    durationMin: settled.durationMin,
    miles: settled.miles,
    totalCents: settled.totalCents,
    tipCents: settled.tipCents,
    tollCents: settled.tollCents,
    status,
    dropoffArea: normalizeAddress(addresses.dropoff),
    runUuid: activity.uuid,
    tripsInRun,
  });
  return {
    run: {
      ...run,
      runUuid: activity.uuid,
      tripsInRun,
      points: pointsOf(card),
      otherEarningsCents: settled.otherEarningsCents,
    },
    note: settled.note,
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
  // A QUEST row is the Quest's marker, never its money: the pay arrives as a
  // MISC row of its own, so counting the marker would count the Quest twice.
  // A week whose payout row is missing comes up short against the statement
  // and the gate refuses it; the note puts the reason beside that refusal.
  const questNotes = activities
    .filter(
      (activity) => activity.type === 'QUEST' && parseDollarsToCents(activity.formattedTotal) !== 0,
    )
    .map(
      (quest) =>
        `${quest.uuid}: a QUEST row carrying ${quest.formattedTotal} is not counted, a Quest's pay is its own MISC row`,
    );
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
    notes: [...runs.flatMap((entry) => (entry.note === null ? [] : [entry.note])), ...questNotes],
  };
}
