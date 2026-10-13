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

export interface SyntheticWeekOptions {
  /** Cents added to the statement PDF's Tip AND Your earnings lines (the
   * breakdown still sums), so the week's money disagrees with the rows. */
  statementTipBumpCents?: number;
}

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

async function syntheticActivities(): Promise<FeedActivity[]> {
  const page = parseFeedPage((await loadEnvelopeFixture('feed-page.json')).data);
  if (page.activities === null) throw new Error('fixture feed page has no activities');
  return page.activities.map((activity, index) =>
    FeedActivitySchema.parse({ ...activity, recognizedAt: RECOGNIZED_AT[index] }),
  );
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

/** A completed run's card: "Your earnings" = the row's total, "Tip" = its tip. */
function completedCardOf(activity: FeedActivity, points: number): TripCard {
  const totalCents = cents(activity.formattedTotal);
  const tipCents = cents(activity.breakdownDetails?.formattedTip);
  const fare = dollars(totalCents - tipCents);
  const tipLine =
    tipCents === 0 ? [] : [{ label: 'Tip', formattedValue: dollars(tipCents), items: null }];
  return TripCardSchema.parse({
    cards: [
      summaryCardOf(activity, points),
      {
        type: 'TripBreakdownCardV2',
        components: [
          { type: 'header', header: { title: 'Your earnings' } },
          {
            type: 'breakdownListV2',
            breakdownListV2: {
              items: [
                {
                  label: 'Fare',
                  formattedValue: fare,
                  items: [{ label: 'Base', formattedValue: fare }],
                },
                ...tipLine,
                { label: 'Your earnings', formattedValue: activity.formattedTotal, items: null },
              ],
            },
          },
        ],
      },
    ],
    metadata: {
      tripLegCount: 0,
      formattedTotal: activity.formattedTotal,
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

/** The fixture's two-leg card (6 points, $22.40, tip $3.25), refiled under the CT row. */
async function twoLegCardOf(activity: FeedActivity): Promise<TripCard> {
  const card = parseTripCard((await loadEnvelopeFixture('trip-card.json')).data);
  return TripCardSchema.parse({
    ...card,
    metadata: { ...card.metadata, uuid: activity.uuid, requestedAt: activity.recognizedAt },
  });
}

async function cardOf(activity: FeedActivity): Promise<TripCard> {
  if (activity.status !== 'COMPLETED') return cancelCardOf(activity);
  if (activity.type === 'CT') return twoLegCardOf(activity);
  return completedCardOf(activity, PLAIN_TRIP_POINTS);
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

/** The statement's four anchors from the rows: Fare = run totals - run tips,
 * Other earnings = the MISC rows, Tip = run tips, Your earnings = all of it. */
function statementPdfBase64(activities: readonly FeedActivity[], tipBumpCents: number): string {
  const runs = activities.filter((row) => row.type === 'TRIP' || row.type === 'CT');
  const runTotalCents = runs.reduce((sum, row) => sum + cents(row.formattedTotal), 0);
  const tipCents = runs.reduce((sum, row) => sum + cents(row.breakdownDetails?.formattedTip), 0);
  const otherCents = activities
    .filter((row) => row.type === 'MISC')
    .reduce((sum, row) => sum + cents(row.formattedTotal), 0);
  const totalCents = runTotalCents + otherCents + tipBumpCents;
  const pdf = minimalPdf([
    { y: 740, parts: [{ x: 72, text: 'Weekly Statement' }] },
    { y: 720, parts: [{ x: 72, text: 'Jun 1, 2026 4:00 AM - Jun 8, 2026 4:00 AM' }] },
    labelAndValue(680, 'Your earnings', dollars(totalCents)),
    { y: 640, parts: [{ x: 72, text: 'Breakdown of Your earnings' }] },
    labelAndValue(620, 'Fare', dollars(runTotalCents - tipCents)),
    labelAndValue(600, 'Other earnings', dollars(otherCents)),
    labelAndValue(580, 'Tip', dollars(tipCents + tipBumpCents)),
    labelAndValue(560, 'Your earnings', dollars(totalCents)),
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
  const activities = await syntheticActivities();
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
      json(await cardOf(activity)),
    );
  }
  await writeFile(
    path.join(capturesDir, 'statement.json'),
    json({
      summary,
      statementPdfBase64: statementPdfBase64(activities, options.statementTipBumpCents ?? 0),
    }),
  );
  return { capturesDir, activities, summary };
}
