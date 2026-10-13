import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MARKET_TIMEZONE } from '../config.js';
import { z } from 'zod';
import { DAY_START_MIN, MINUTES_PER_DAY, MINUTES_PER_HOUR } from '../dayBoundary.js';
import { IsoDateSchema, type WeekBounds } from '../schemas.js';
import { localDateClockOf, shiftIsoDate } from '../weather/localTime.js';
import type { EarningsRpc } from './bridge.js';
import {
  FeedActivitySchema,
  parseTripCard,
  StatementSummarySchema,
  type FeedActivity,
  type StatementSummary,
  type TripCard,
} from './schemas.js';

// capture-week: one attended pull of a pay week from drivers.uber.com, raw,
// into captures-web/<week>/ (gitignored: uuids, addresses, map URLs). Feed
// pages to the end, one trip card per TRIP/CT row, the week's statement
// PDF. Nothing is normalized and nothing touches ./data here: ingest-web
// replays the directory keyless, as many times as needed. The bridge's
// selected tab must already be an earnings page of the signed-in Chrome;
// this command never opens, signs in or clicks anything.

export interface CaptureWeekOptions {
  /** The pay week's Monday, YYYY-MM-DD. */
  weekStart: string;
  outDir: string;
  rpc: EarningsRpc;
  /** The bridge's selected tab URL (`location.href`). */
  pageUrl: () => Promise<string>;
}

export interface CaptureWeekResult {
  report: string;
}

const EARNINGS_PAGE_PREFIX = 'https://drivers.uber.com/earnings/';
const EARNINGS_ACTIVITIES_URL = `${EARNINGS_PAGE_PREFIX}activities`;
const DAYS_PER_WEEK = 7;
const MONTHS_PER_YEAR = 12;
const SECONDS_PER_MINUTE = 60;
const JSON_INDENT = 2;
/** Monday as Date#getUTCDay() counts it (0 = Sunday). */
const MONDAY = 1;

export const FEED_FILE = 'feed.json';
export const TRIPS_DIR = 'trips';
export const STATEMENT_FILE = 'statement.json';

/** What feed.json holds: the week and its deduped rows in feed order. The
 * one declaration of the capture file contract; ingest-web reads with it. */
export const CapturedFeedSchema = z.object({
  weekStart: IsoDateSchema,
  weekEnd: IsoDateSchema,
  pageCount: z.number().int().nonnegative(),
  activities: z.array(FeedActivitySchema),
});
export type CapturedFeed = z.infer<typeof CapturedFeedSchema>;

/** What statement.json holds. */
export const CapturedStatementSchema = z.object({
  summary: StatementSummarySchema,
  statementPdfBase64: z.string().min(1),
});
export type CapturedStatement = z.infer<typeof CapturedStatementSchema>;

/** The pay week of a Monday: the site's feed body runs Monday to Monday. */
export function weekOfMonday(weekStart: string): WeekBounds {
  const date = IsoDateSchema.safeParse(weekStart);
  if (!date.success) {
    throw new Error(`--week must be a real YYYY-MM-DD date, got ${JSON.stringify(weekStart)}`);
  }
  if (new Date(`${date.data}T00:00:00Z`).getUTCDay() !== MONDAY) {
    throw new Error(`--week must be the pay week's Monday, ${date.data} is not a Monday`);
  }
  return { weekStart: date.data, weekEnd: shiftIsoDate(date.data, DAYS_PER_WEEK) };
}

/** The epoch second the statement history stamps a week with: its Monday at
 * the app's day start (4 AM) on the market clock. Found by stepping from
 * the Monday's UTC midnight until the market clock reads that minute, so
 * DST never needs arithmetic. */
export function weekStartEpochOf(weekStart: string, timeZone = MARKET_TIMEZONE): number {
  const utcMidnight = Date.parse(`${weekStart}T00:00:00Z`) / 1000;
  // The market is west of UTC: its 4 AM is later than UTC midnight that day.
  for (let offsetMin = 0; offsetMin <= MINUTES_PER_DAY; offsetMin += 1) {
    const epoch = utcMidnight + offsetMin * SECONDS_PER_MINUTE;
    const clock = localDateClockOf(epoch, timeZone);
    const minuteOfDay = clock.hour * MINUTES_PER_HOUR + clock.minute;
    if (clock.date === weekStart && minuteOfDay === DAY_START_MIN) return epoch;
  }
  throw new Error(
    `no ${String(DAY_START_MIN / MINUTES_PER_HOUR)} AM on ${weekStart} in ${timeZone}`,
  );
}

async function assertEarningsPage(pageUrl: () => Promise<string>): Promise<void> {
  const url = await pageUrl();
  if (url.startsWith(EARNINGS_PAGE_PREFIX)) return;
  throw new Error(
    `the bridge's selected tab is ${JSON.stringify(url)}, not an earnings page - open ${EARNINGS_ACTIVITIES_URL} in the signed-in Chrome and select it with \`chrome-devtools-axi selectpage <id>\``,
  );
}

interface FeedPull {
  activities: FeedActivity[];
  pageCount: number;
}

/** Every page to the end, rows deduped by uuid (the feed repeats rows across
 * pages); the dates ride with every cursor. */
async function pullFeed(rpc: EarningsRpc, week: WeekBounds): Promise<FeedPull> {
  const seen = new Map<string, FeedActivity>();
  const cursorsSeen = new Set<string>();
  let cursor: string | null = null;
  let pageCount = 0;
  for (;;) {
    // A cursor served twice is a loop this code refuses to follow.
    if (cursor !== null) {
      if (cursorsSeen.has(cursor)) {
        throw new Error(`the feed served the cursor ${cursor} twice - refusing to loop`);
      }
      cursorsSeen.add(cursor);
    }
    const page = await rpc.feedPage(week, cursor);
    // The end page (activities: null) carries no rows and is not counted.
    if (page.activities !== null) pageCount += 1;
    for (const activity of page.activities ?? []) {
      if (!seen.has(activity.uuid)) seen.set(activity.uuid, activity);
    }
    if (page.activities === null || !page.pagination.hasMoreData) break;
    cursor = page.pagination.nextCursor;
    if (cursor === null) break;
  }
  return { activities: [...seen.values()], pageCount };
}

function monthAfter(month: number, year: number): { month: number; year: number } {
  return month === MONTHS_PER_YEAR ? { month: 1, year: year + 1 } : { month: month + 1, year };
}

/** The week's statement entry: its month first, the next month once (a week
 * can close in the next month). */
async function findStatement(rpc: EarningsRpc, week: WeekBounds): Promise<StatementSummary> {
  const startAt = String(weekStartEpochOf(week.weekStart));
  const year = Number(week.weekStart.slice(0, 4));
  const month = Number(week.weekStart.slice(5, 7));
  for (const asked of [{ month, year }, monthAfter(month, year)]) {
    const history = await rpc.statementHistory(asked.month, asked.year);
    const entry = history.statementSummary.find((summary) => summary.startAt === startAt);
    if (entry !== undefined) return entry;
  }
  throw new Error(
    `the statement for the week of ${week.weekStart} is not published yet (looked in ${String(month)}/${String(year)} and the month after) - it appears after the week closes, pull then`,
  );
}

function countsReport(activities: readonly FeedActivity[]): string[] {
  const counts = new Map<string, number>();
  for (const activity of activities) {
    const key = activity.status === null ? activity.type : `${activity.type} ${activity.status}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].map(([key, count]) => `  ${key}: ${String(count)}`);
}

function isTrip(activity: FeedActivity): boolean {
  return activity.type === 'TRIP' || activity.type === 'CT';
}

/** A card saved by an earlier pull, when it is there and still reads as a
 * card; anything else (absent, truncated, drifted) is fetched again. */
async function savedCardOf(file: string): Promise<TripCard | null> {
  try {
    return parseTripCard(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

interface CardPull {
  fetched: number;
  reused: number;
}

/** One card per TRIP/CT row, resuming past the cards already on disk: a pull
 * cut short (the bot defense, a closed tab) is finished by running again. */
async function pullCards(
  rpc: EarningsRpc,
  weekDir: string,
  activities: readonly FeedActivity[],
): Promise<CardPull> {
  // The directory exists even for a week with no runs (a top-up alone), so
  // the replay finds it and reads nothing rather than refusing.
  await mkdir(path.join(weekDir, TRIPS_DIR), { recursive: true });
  let fetched = 0;
  let reused = 0;
  for (const activity of activities.filter(isTrip)) {
    const file = path.join(weekDir, TRIPS_DIR, `${activity.uuid}.json`);
    if ((await savedCardOf(file)) !== null) {
      reused += 1;
      continue;
    }
    await writeJson(file, await rpc.trip(activity.uuid));
    fetched += 1;
  }
  return { fetched, reused };
}

function cardsReport(cards: CardPull): string {
  const total = cards.fetched + cards.reused;
  const reused = cards.reused > 0 ? ` (${String(cards.reused)} reused from a previous pull)` : '';
  return `${String(total)} trip cards${reused}`;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, JSON_INDENT)}\n`, 'utf8');
}

/** Pull one week raw. Refuses before any call unless the selected tab is an
 * earnings page, and before anything is written unless the week's statement
 * exists; every refusal after that leaves whatever was written (the
 * directory is a cache, re-pulled whole next time). */
export async function captureWeek(options: CaptureWeekOptions): Promise<CaptureWeekResult> {
  const week = weekOfMonday(options.weekStart);
  await assertEarningsPage(options.pageUrl);
  const weekDir = path.join(path.resolve(options.outDir), week.weekStart);

  // The statement first: a mid-week pull has nothing to reconcile against,
  // and that refusal must come before the paced card calls.
  const summary = await findStatement(options.rpc, week);
  const feed = await pullFeed(options.rpc, week);
  const captured: CapturedFeed = {
    ...week,
    pageCount: feed.pageCount,
    activities: feed.activities,
  };
  await writeJson(path.join(weekDir, FEED_FILE), captured);

  const cards = await pullCards(options.rpc, weekDir, feed.activities);

  const pdf = await options.rpc.statementPdf(summary.token);
  const statement: CapturedStatement = { summary, statementPdfBase64: pdf.statementPdfBase64 };
  await writeJson(path.join(weekDir, STATEMENT_FILE), statement);

  return {
    report: [
      `Week ${week.weekStart} to ${week.weekEnd}: ${String(feed.activities.length)} activities over ${String(feed.pageCount)} feed page(s); ${cardsReport(cards)}`,
      ...countsReport(feed.activities),
      `Statement: ${summary.formattedStartAt} - ${summary.formattedEndAt} (token kept in ${STATEMENT_FILE})`,
      `Raw JSON -> ${weekDir}`,
    ].join('\n'),
  };
}
