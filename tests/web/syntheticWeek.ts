import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseDollarsToCents } from '../../src/money.js';
import {
  FeedActivitySchema,
  TripCardSchema,
  parseFeedPage,
  parseStatementHistory,
  parseTripCard,
  type FeedActivity,
  type StatementSummary,
  type TripCard,
  type TripComponent,
} from '../../src/web/schemas.js';
import { loadEnvelopeFixture } from './fixtures.js';
import { minimalPdf, type PdfTextLine } from './minimalPdf.js';

// A SYNTHETIC captures-web week dir, the shape capture-week writes and
// ingest-web replays: feed.json, trips/<uuid>.json, statement.json. The rows
// are the fixture feed page's four (a plain trip, a two-leg CT run, a driver
// cancel, an earnings-guarantee MISC row) moved onto one earnings day, Tue
// 2026-06-02 afternoon EDT; the statement PDF's anchors are the rows' own
// sums, so the reconcile gate passes unless a test bends one. Everything is
// parsed through the web zod schemas at build time.

export const SYNTHETIC_WEEK_START = '2026-06-01';
export const SYNTHETIC_WEEK_END = '2026-06-08';
export const SYNTHETIC_DAY = '2026-06-02';

/** Tue 2026-06-02 EDT (UTC-4): 4:18 PM, 5:05 PM, 6:12 PM, 7:00 PM. */
const RECOGNIZED_AT = [
  Date.UTC(2026, 5, 2, 20, 18) / 1000,
  Date.UTC(2026, 5, 2, 21, 5) / 1000,
  Date.UTC(2026, 5, 2, 22, 12) / 1000,
  Date.UTC(2026, 5, 2, 23, 0) / 1000,
] as const;

/** Points on the plain trip's card; the two-leg fixture card carries 6. */
const PLAIN_TRIP_POINTS = 4;

/** A paid Quest in the week: the statement prints it as its own Promotion
 * group, the feed as a QUEST marker row and, minutes later, a MISC payout
 * row of the same amount. */
export interface SyntheticQuest {
  cents: number;
  /** False drops the MISC payout row: the statement then holds money the rows lack. */
  hasPayoutRow: boolean;
}

export interface SyntheticWeekOptions {
  /** Cents added to the statement PDF's Tip AND Your earnings lines (the
   * breakdown still sums), so the week's money disagrees with the rows. */
  statementTipBumpCents?: number;
  quest?: SyntheticQuest;
  /** A toll the plain trip's card pays back beside the pay: "Refunds: Toll"
   * and "Trip balance" after "Your earnings", as the site prints it. */
  plainTripTollBesidePayCents?: number;
  /** An adjustment inside the plain trip's pay: its card prints it under
   * "Other earnings", and the statement files it there, not under Fare. */
  plainTripAdjustmentCents?: number;
  /** A tip the plain trip's card has and its feed row lacks: the card's
   * "Tip" and "Your earnings" are larger than the row's by this much. */
  plainTripLateTipCents?: number;
  /** True keeps the adjustment under Fare on the statement: the trip cards
   * and the statement then split the week's money differently. */
  statementKeepsAdjustmentAsFare?: boolean;
  /** Money for trips of earlier weeks, paid on this statement: printed as
   * the statement prints it, a summary line and its own breakdown. */
  previousWeeks?: SyntheticLateMoney;
  /** True makes it a week nobody tipped in: each run's pay is its fare
   * alone, no row or card carries a tip, and the statement prints no Tip
   * line, as Uber prints such a week. */
  hasNoTips?: boolean;
}

/** Late money by part; a part of 0 or absent prints no line. */
export interface SyntheticLateMoney {
  fareCents?: number;
  otherCents?: number;
  tipCents?: number;
  /** When the trip it is for happened, as the Transactions ledger prints
   * an event: "Jun 2 6:12 PM". Null prints no ledger row for it. */
  event: string | null;
}

export const SYNTHETIC_QUEST_MARKER_UUID = '7c8d9e0f-5555-4666-8777-88889999aaaa';
const SYNTHETIC_QUEST_PAYOUT_UUID = '8d9e0f1a-6666-4777-8888-9999aaaabbbb';
const QUEST_PAYOUT_TITLE = 'Quest';
/** Tue 2026-06-02 EDT: the marker at 8:00 PM, its payout five minutes later. */
const QUEST_MARKER_AT = Date.UTC(2026, 5, 3, 0, 0) / 1000;
const QUEST_PAYOUT_DELAY_SEC = 300;

export interface SyntheticWeek {
  capturesDir: string;
  activities: readonly FeedActivity[];
  summary: StatementSummary;
}

function cents(formatted: string | null | undefined): number {
  return formatted === null || formatted === undefined ? 0 : parseDollarsToCents(formatted);
}

function dollars(amountCents: number): string {
  return `$${(amountCents / 100).toFixed(2)}`;
}

/** The Quest's feed rows, shaped like the fixture's MISC row: the marker, then the payout. */
function questActivities(template: FeedActivity, quest: SyntheticQuest): FeedActivity[] {
  const marker = FeedActivitySchema.parse({
    ...template,
    uuid: SYNTHETIC_QUEST_MARKER_UUID,
    type: 'QUEST',
    activityTitle: '25 Trip Quest',
    formattedTotal: dollars(quest.cents),
    recognizedAt: QUEST_MARKER_AT,
  });
  const payout = FeedActivitySchema.parse({
    ...template,
    uuid: SYNTHETIC_QUEST_PAYOUT_UUID,
    activityTitle: QUEST_PAYOUT_TITLE,
    formattedTotal: dollars(quest.cents),
    recognizedAt: QUEST_MARKER_AT + QUEST_PAYOUT_DELAY_SEC,
  });
  return quest.hasPayoutRow ? [marker, payout] : [marker];
}

/** The row as it would be had nobody tipped: its total less its tip, and no tip on it. */
function untippedRowOf(activity: FeedActivity): FeedActivity {
  const details = activity.breakdownDetails;
  if (details === null) return activity;
  return FeedActivitySchema.parse({
    ...activity,
    formattedTotal: dollars(cents(activity.formattedTotal) - cents(details.formattedTip)),
    breakdownDetails: { ...details, formattedTip: null },
  });
}

async function syntheticActivities(
  quest: SyntheticQuest | undefined,
  hasNoTips = false,
): Promise<FeedActivity[]> {
  const page = parseFeedPage((await loadEnvelopeFixture('feed-page.json')).data);
  if (page.activities === null) throw new Error('fixture feed page has no activities');
  const rows = page.activities
    .map((activity, index) =>
      FeedActivitySchema.parse({ ...activity, recognizedAt: RECOGNIZED_AT[index] }),
    )
    .map((activity) => (hasNoTips ? untippedRowOf(activity) : activity));
  if (quest === undefined) return rows;
  const misc = rows.find((row) => row.type === 'MISC');
  if (misc === undefined) throw new Error('fixture feed page has no MISC row');
  return [...rows, ...questActivities(misc, quest)];
}

function statListItem(label: string, iconType: string) {
  return { type: 'statListItemV2', statListItemV2: { label, icon: { iconType } } };
}

function summaryCardOf(activity: FeedActivity, points: number | null) {
  const meta = activity.tripMetaData;
  return {
    type: 'TripSummaryCard',
    components: [
      { type: 'heroV2', heroV2: { title: activity.formattedTotal, subtitle: 'Delivery' } },
      {
        type: 'addressBlockV2',
        addressBlockV2: {
          addresses: [
            { address: meta?.pickupAddress ?? 'Pickup', type: 'PICKUP' },
            { address: meta?.dropOffAddress ?? 'Dropoff', type: 'DROPOFF' },
          ],
        },
      },
      ...(points === null ? [] : [statListItem(`${String(points)} points earned`, 'DIAMOND')]),
    ],
  };
}

/** One breakdown line of a trip card, with the lines nested under it. */
function cardLine(label: string, amountCents: number, nestedLabel?: string) {
  const formattedValue = dollars(amountCents);
  return {
    label,
    formattedValue,
    items: nestedLabel === undefined ? null : [{ label: nestedLabel, formattedValue }],
  };
}

/** The card's "Your earnings": the row's total, plus a tip the row lacks. */
function cardTotalCentsOf(activity: FeedActivity, options: SyntheticWeekOptions): number {
  return cents(activity.formattedTotal) + (options.plainTripLateTipCents ?? 0);
}

/** A completed run's breakdown lines: "Your earnings" = the row's total,
 * "Tip" = its tip; an adjustment under "Other earnings" comes out of the
 * fare, a toll paid back beside the pay follows "Your earnings". */
function breakdownLinesOf(activity: FeedActivity, options: SyntheticWeekOptions) {
  const totalCents = cardTotalCentsOf(activity, options);
  const feedTipCents = cents(activity.breakdownDetails?.formattedTip);
  const tipCents = feedTipCents + (options.plainTripLateTipCents ?? 0);
  const adjustmentCents = options.plainTripAdjustmentCents ?? 0;
  const tollCents = options.plainTripTollBesidePayCents ?? 0;
  return [
    cardLine('Fare', totalCents - tipCents - adjustmentCents, 'Base'),
    ...(adjustmentCents === 0
      ? []
      : [cardLine('Other earnings', adjustmentCents, 'Delivery Adjustment')]),
    ...(tipCents === 0 ? [] : [cardLine('Tip', tipCents)]),
    cardLine('Your earnings', totalCents),
    ...(tollCents === 0
      ? []
      : [cardLine('Refunds', tollCents, 'Toll'), cardLine('Trip balance', totalCents + tollCents)]),
  ];
}

/** A completed run's card: the summary card and its earnings breakdown. */
function completedCardOf(
  activity: FeedActivity,
  points: number,
  options: SyntheticWeekOptions,
): TripCard {
  return TripCardSchema.parse({
    cards: [
      summaryCardOf(activity, points),
      {
        type: 'TripBreakdownCardV2',
        components: [
          { type: 'header', header: { title: 'Your earnings' } },
          {
            type: 'breakdownListV2',
            breakdownListV2: { items: breakdownLinesOf(activity, options) },
          },
        ],
      },
    ],
    metadata: {
      tripLegCount: 0,
      formattedTotal: dollars(cardTotalCentsOf(activity, options)),
      requestedAt: activity.recognizedAt,
      statusType: 'COMPLETED',
      timeZone: 'America/New_York',
      uuid: activity.uuid,
      legs: [],
    },
  });
}

/** A cancel's card: the summary card alone, as the site renders it. */
function cancelCardOf(activity: FeedActivity): TripCard {
  return TripCardSchema.parse({
    cards: [summaryCardOf(activity, null)],
    metadata: {
      tripLegCount: 0,
      formattedTotal: activity.formattedTotal,
      requestedAt: activity.recognizedAt,
      statusType: activity.status ?? 'CANCELED',
      timeZone: 'America/New_York',
      uuid: activity.uuid,
      legs: [],
    },
  });
}

const TIP_LINE_LABELS: readonly string[] = ['Tip', 'Customer tip'];
const TOTAL_LINE_LABEL = 'Your earnings';

/** One card component as it would be had nobody tipped: no tip line in a
 * breakdown, "Your earnings" and the headline at the untipped total. */
function untippedComponentOf(component: TripComponent, total: string): TripComponent {
  if (component.type === 'heroV2') return { ...component, heroV2: { title: total } };
  const list = component.breakdownListV2;
  if (list === undefined) return component;
  const items = list.items
    .filter((item) => !TIP_LINE_LABELS.includes(item.label))
    .map((item) => (item.label === TOTAL_LINE_LABEL ? { ...item, formattedValue: total } : item));
  return { ...component, breakdownListV2: { ...list, items } };
}

/** The fixture card with its tip taken out, paying `total`. */
function untippedCardOf(card: TripCard, total: string): TripCard {
  return {
    ...card,
    cards: card.cards.map((inner) => ({
      ...inner,
      components: inner.components
        .filter((component) => component.statListItemV2?.icon?.iconType !== 'TIP')
        .map((component) => untippedComponentOf(component, total)),
    })),
    metadata: { ...card.metadata, formattedTotal: total },
  };
}

/** The fixture's two-leg card (6 points, $22.40, tip $3.25), refiled under
 * the CT row; in a week nobody tipped in, without its tip. */
async function twoLegCardOf(
  activity: FeedActivity,
  options: SyntheticWeekOptions,
): Promise<TripCard> {
  const fixtureCard = parseTripCard((await loadEnvelopeFixture('trip-card.json')).data);
  const card =
    options.hasNoTips === true ? untippedCardOf(fixtureCard, activity.formattedTotal) : fixtureCard;
  return TripCardSchema.parse({
    ...card,
    metadata: { ...card.metadata, uuid: activity.uuid, requestedAt: activity.recognizedAt },
  });
}

async function cardOf(activity: FeedActivity, options: SyntheticWeekOptions): Promise<TripCard> {
  if (activity.status !== 'COMPLETED') return cancelCardOf(activity);
  if (activity.type === 'CT') return twoLegCardOf(activity, options);
  return completedCardOf(activity, PLAIN_TRIP_POINTS, options);
}

function labelAndValue(y: number, label: string, value: string): PdfTextLine {
  return {
    y,
    parts: [
      { x: 72, text: label },
      { x: 400, text: value },
    ],
  };
}

/** The previous-weeks lines as the statement prints them: one line in the
 * summary, then a breakdown of its own that ends on a second Your earnings. */
function previousWeeksLines(late: SyntheticLateMoney | undefined): PdfTextLine[] {
  if (late === undefined) return [];
  const parts: [string, number][] = [
    ['Fare', late.fareCents ?? 0],
    ['Other earnings', late.otherCents ?? 0],
    ['Tip', late.tipCents ?? 0],
  ];
  const printed = parts.filter(([, amount]) => amount > 0);
  const total = dollars(printed.reduce((sum, [, amount]) => sum + amount, 0));
  return [
    labelAndValue(670, 'Events from previous weeks', total),
    { y: 520, parts: [{ x: 72, text: 'Breakdown of Your earnings (from previous weeks)' }] },
    ...printed.map(([label, amount], index) =>
      labelAndValue(500 - index * 20, label, dollars(amount)),
    ),
    labelAndValue(420, 'Your earnings', total),
    ...(late.event === null
      ? []
      : [
          { y: 400, parts: [{ x: 72, text: 'Transactions' }] },
          { y: 380, parts: [{ x: 72, text: `Mon, Jun 8 Tip ${total} ${total}` }] },
          { y: 370, parts: [{ x: 72, text: `5:04 AM ${late.event} ${total}` }] },
        ]),
  ];
}

/** The statement's anchors from the rows: Fare = run totals - run tips,
 * Other earnings = the MISC rows that are not a Quest's payout, Tip = run
 * tips (no line at all when there are none, as Uber prints a week nobody
 * tipped in), Your earnings = all of it. A Quest is printed as the
 * statement prints it, whatever the feed holds: its own Promotion group
 * between Fare and Other earnings. */
function statementPdfBase64(
  activities: readonly FeedActivity[],
  tipBumpCents: number,
  quest: SyntheticQuest | undefined,
  previousWeeks?: SyntheticLateMoney,
  adjustmentCents = 0,
): string {
  const runs = activities.filter((row) => row.type === 'TRIP' || row.type === 'CT');
  const runTotalCents = runs.reduce((sum, row) => sum + cents(row.formattedTotal), 0);
  const tipCents = runs.reduce((sum, row) => sum + cents(row.breakdownDetails?.formattedTip), 0);
  const otherCents = activities
    .filter((row) => row.type === 'MISC' && row.uuid !== SYNTHETIC_QUEST_PAYOUT_UUID)
    .reduce((sum, row) => sum + cents(row.formattedTotal), 0);
  const questCents = quest?.cents ?? 0;
  const totalCents = runTotalCents + otherCents + questCents + tipBumpCents;
  const promotionLines =
    quest === undefined
      ? []
      : [
          labelAndValue(610, 'Promotion', dollars(questCents)),
          labelAndValue(605, 'Quest', dollars(questCents)),
        ];
  const statementTipCents = tipCents + tipBumpCents;
  const tipLines =
    statementTipCents === 0 ? [] : [labelAndValue(580, 'Tip', dollars(statementTipCents))];
  const pdf = minimalPdf([
    { y: 740, parts: [{ x: 72, text: 'Weekly Statement' }] },
    { y: 720, parts: [{ x: 72, text: 'Jun 1, 2026 4:00 AM - Jun 8, 2026 4:00 AM' }] },
    labelAndValue(680, 'Your earnings', dollars(totalCents)),
    { y: 640, parts: [{ x: 72, text: 'Breakdown of Your earnings' }] },
    labelAndValue(620, 'Fare', dollars(runTotalCents - tipCents - adjustmentCents)),
    ...promotionLines,
    labelAndValue(600, 'Other earnings', dollars(otherCents + adjustmentCents)),
    ...tipLines,
    labelAndValue(560, 'Your earnings', dollars(totalCents)),
    ...previousWeeksLines(previousWeeks),
  ]);
  return pdf.toString('base64');
}

async function statementSummary(): Promise<StatementSummary> {
  const history = parseStatementHistory((await loadEnvelopeFixture('statement-history.json')).data);
  const [first] = history.statementSummary;
  if (first === undefined) throw new Error('fixture statement history is empty');
  return first;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Write a synthetic captures-web week dir into a fresh temp dir. */
export async function writeSyntheticWeek(
  options: SyntheticWeekOptions = {},
): Promise<SyntheticWeek> {
  const root = await mkdtemp(path.join(tmpdir(), 'uber-agent-synthetic-week-'));
  const capturesDir = path.join(root, SYNTHETIC_WEEK_START);
  await mkdir(path.join(capturesDir, 'trips'), { recursive: true });
  const activities = await syntheticActivities(options.quest, options.hasNoTips);
  const summary = await statementSummary();
  await writeFile(
    path.join(capturesDir, 'feed.json'),
    json({
      weekStart: SYNTHETIC_WEEK_START,
      weekEnd: SYNTHETIC_WEEK_END,
      pageCount: 1,
      activities,
    }),
  );
  for (const activity of activities.filter((row) => row.type === 'TRIP' || row.type === 'CT')) {
    await writeFile(
      path.join(capturesDir, 'trips', `${activity.uuid}.json`),
      json(await cardOf(activity, options)),
    );
  }
  await writeFile(
    path.join(capturesDir, 'statement.json'),
    json({
      summary,
      statementPdfBase64: statementPdfBase64(
        activities,
        options.statementTipBumpCents ?? 0,
        options.quest,
        options.previousWeeks,
        options.statementKeepsAdjustmentAsFare === true
          ? 0
          : (options.plainTripAdjustmentCents ?? 0),
      ),
    }),
  );
  return { capturesDir, activities, summary };
}

/** Another week pulled beside `capturesDir`: its statement alone, the
 * synthetic week's own money, paying `previousWeeks` for trips of earlier
 * weeks when given. */
export async function writeLaterStatement(
  capturesDir: string,
  weekStart: string,
  previousWeeks?: SyntheticLateMoney,
): Promise<void> {
  const laterDir = path.join(path.dirname(capturesDir), weekStart);
  await mkdir(laterDir, { recursive: true });
  await writeFile(
    path.join(laterDir, 'statement.json'),
    json({
      summary: await statementSummary(),
      statementPdfBase64: statementPdfBase64(
        await syntheticActivities(undefined),
        0,
        undefined,
        previousWeeks,
      ),
    }),
  );
}
