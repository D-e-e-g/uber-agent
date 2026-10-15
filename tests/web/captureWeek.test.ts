import { access, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EarningsRpc } from '../../src/web/bridge.js';
import { captureWeek, weekStartEpochOf } from '../../src/web/captureWeek.js';
import {
  FeedActivitySchema,
  parseFeedPage,
  parseStatementHistory,
  parseStatementPdf,
  parseTripCard,
  type FeedActivity,
  type FeedPage,
  type StatementHistory,
  type StatementPdf,
  type StatementSummary,
  type TripCard,
} from '../../src/web/schemas.js';
import { loadEnvelopeFixture } from './fixtures.js';

// capture-week pulls one week's raw RPC bodies out of the driver's signed-in
// Chrome tab and files them as JSON for ingest-web to replay. The RPC is a
// fake built from vi.fn over the SYNTHETIC fixtures under tests/web/fixtures,
// so no browser and no real earnings are involved; the out dir is a fresh
// temp dir per test.

const WEEK_START = '2026-06-01';
const WEEK = { weekStart: WEEK_START, weekEnd: '2026-06-08' };
const EARNINGS_URL = 'https://drivers.uber.com/earnings/activities';
/** 2026-06-01 04:00 EDT, the golden week's statement start. */
const JUNE_1_4AM = '1780300800';
/** 2026-06-29 04:00 EDT: a week that starts in June and ends in July. */
const JUNE_29_4AM = String(Date.UTC(2026, 5, 29, 8, 0) / 1000);
const FIRST_PAGE_CURSOR = '1780300800|1780444444';
const SECOND_PAGE_CURSOR = 'c2';

interface Fixtures {
  firstPage: FeedPage;
  card: TripCard;
  history: StatementHistory;
  pdf: StatementPdf;
}

async function loadFixtures(): Promise<Fixtures> {
  return {
    firstPage: parseFeedPage((await loadEnvelopeFixture('feed-page.json')).data),
    card: parseTripCard((await loadEnvelopeFixture('trip-card.json')).data),
    history: parseStatementHistory((await loadEnvelopeFixture('statement-history.json')).data),
    pdf: parseStatementPdf((await loadEnvelopeFixture('statement-pdf.json')).data),
  };
}

function activitiesOf(page: FeedPage): FeedActivity[] {
  if (page.activities === null) throw new Error('fixture page has no activities');
  return page.activities;
}

/** Page 1: the fixture's four rows; page 2: a repeat of row 0; page 3: the end. */
function feedPages(firstPage: FeedPage): FeedPage[] {
  const [firstRow] = activitiesOf(firstPage);
  if (firstRow === undefined) throw new Error('fixture page has no first row');
  return [
    firstPage,
    parseFeedPage({
      activities: [firstRow],
      pagination: { hasMoreData: true, nextCursor: SECOND_PAGE_CURSOR },
    }),
    parseFeedPage({ activities: null, pagination: { hasMoreData: false, nextCursor: null } }),
  ];
}

/** The fixture card refiled under `uuid`, as getTrip answers for that row. */
function cardFor(card: TripCard, uuid: string): TripCard {
  return { ...card, metadata: { ...card.metadata, uuid } };
}

interface FakeRpcOptions {
  /** Statement history by "month/year"; a month not listed answers empty. */
  historyByMonth?: ReadonlyMap<string, StatementHistory>;
}

function fakeRpc(fixtures: Fixtures, options: FakeRpcOptions = {}) {
  const pages = feedPages(fixtures.firstPage);
  const historyByMonth = options.historyByMonth ?? new Map([['6/2026', fixtures.history]]);
  const pageByCursor = new Map<string | null, FeedPage | undefined>([
    [null, pages[0]],
    [FIRST_PAGE_CURSOR, pages[1]],
    [SECOND_PAGE_CURSOR, pages[2]],
  ]);
  const feedPage = vi.fn((_week: { weekStart: string; weekEnd: string }, cursor: string | null) => {
    const page = pageByCursor.get(cursor);
    if (page === undefined)
      return Promise.reject(new Error(`no page for cursor ${String(cursor)}`));
    return Promise.resolve(page);
  });
  const trip = vi.fn((uuid: string) => Promise.resolve(cardFor(fixtures.card, uuid)));
  const statementHistory = vi.fn((month: number, year: number) =>
    Promise.resolve(
      historyByMonth.get(`${String(month)}/${String(year)}`) ?? {
        statementSummary: [],
        isBeforeCutoff: false,
      },
    ),
  );
  const statementPdf = vi.fn((token: string) => Promise.resolve({ ...fixtures.pdf, token }));
  const rpc: EarningsRpc = { feedPage, trip, statementHistory, statementPdf };
  return { rpc, feedPage, trip, statementHistory, statementPdf };
}

async function freshOutDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'uber-agent-capture-week-'));
  return path.join(root, 'captures-web');
}

const onEarningsPage = () => Promise.resolve(EARNINGS_URL);

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8')) as unknown;
}

function summaryStartingAt(history: StatementHistory, startAt: string): StatementSummary {
  const entry = history.statementSummary.find((summary) => summary.startAt === startAt);
  if (entry === undefined) throw new Error(`fixture history has no entry at ${startAt}`);
  return entry;
}

function uuidsOf(activities: readonly FeedActivity[], types: readonly string[]): string[] {
  return activities.filter((row) => types.includes(row.type)).map((row) => row.uuid);
}

describe('captureWeek - the happy path', () => {
  it('pages the feed from a null cursor, keeping the week dates on every page, until the end page', async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const fake = fakeRpc(fixtures);

    // Act
    await captureWeek({
      weekStart: WEEK_START,
      outDir: await freshOutDir(),
      rpc: fake.rpc,
      pageUrl: onEarningsPage,
    });

    // Assert
    expect(fake.feedPage.mock.calls).toStrictEqual([
      [WEEK, null],
      [WEEK, FIRST_PAGE_CURSOR],
      [WEEK, SECOND_PAGE_CURSOR],
    ]);
  });

  it('writes feed.json with the week, the page count and the rows deduped by uuid in feed order', async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const fake = fakeRpc(fixtures);
    const outDir = await freshOutDir();

    // Act
    await captureWeek({ weekStart: WEEK_START, outDir, rpc: fake.rpc, pageUrl: onEarningsPage });

    // Assert - page 2 repeated row 0; the first copy wins, the repeat is dropped.
    const text = await readFile(path.join(outDir, WEEK_START, 'feed.json'), 'utf8');
    const expected = {
      weekStart: WEEK_START,
      weekEnd: '2026-06-08',
      pageCount: 2,
      activities: activitiesOf(fixtures.firstPage),
    };
    expect(text.trimEnd()).toBe(JSON.stringify(expected, null, 2));
  });

  it('writes a feed.json whose rows re-parse through FeedActivitySchema unchanged', async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const outDir = await freshOutDir();

    // Act
    await captureWeek({
      weekStart: WEEK_START,
      outDir,
      rpc: fakeRpc(fixtures).rpc,
      pageUrl: onEarningsPage,
    });

    // Assert
    const feed = (await readJson(path.join(outDir, WEEK_START, 'feed.json'))) as {
      activities: unknown;
    };
    const reparsed = z.array(FeedActivitySchema).parse(feed.activities);
    expect(reparsed).toStrictEqual(activitiesOf(fixtures.firstPage));
  });

  it('asks getTrip once per TRIP and CT row and never for a MISC row, filing each card by uuid', async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const fake = fakeRpc(fixtures);
    const outDir = await freshOutDir();
    const activities = activitiesOf(fixtures.firstPage);
    const runUuids = uuidsOf(activities, ['TRIP', 'CT']);
    const [miscUuid] = uuidsOf(activities, ['MISC']);

    // Act
    await captureWeek({ weekStart: WEEK_START, outDir, rpc: fake.rpc, pageUrl: onEarningsPage });

    // Assert - three run rows (one repeated across pages), each asked once.
    expect(runUuids).toHaveLength(3);
    expect(fake.trip.mock.calls.map(([uuid]) => uuid).sort()).toStrictEqual([...runUuids].sort());
    expect(fake.trip.mock.calls.map(([uuid]) => uuid)).not.toContain(miscUuid);
    const tripsDir = path.join(outDir, WEEK_START, 'trips');
    expect((await readdir(tripsDir)).sort()).toStrictEqual(
      runUuids.map((uuid) => `${uuid}.json`).sort(),
    );
    for (const uuid of runUuids) {
      expect(await readJson(path.join(tripsDir, `${uuid}.json`))).toStrictEqual(
        cardFor(fixtures.card, uuid),
      );
    }
  });

  it("finds the week's statement by its 4:00 AM start epoch and keeps the summary beside the PDF", async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const fake = fakeRpc(fixtures);
    const outDir = await freshOutDir();
    const summary = summaryStartingAt(fixtures.history, JUNE_1_4AM);

    // Act
    await captureWeek({ weekStart: WEEK_START, outDir, rpc: fake.rpc, pageUrl: onEarningsPage });

    // Assert - June was enough; the next month was never asked.
    expect(fake.statementHistory.mock.calls).toStrictEqual([[6, 2026]]);
    expect(fake.statementPdf.mock.calls).toStrictEqual([[summary.token]]);
    expect(await readJson(path.join(outDir, WEEK_START, 'statement.json'))).toStrictEqual({
      summary,
      statementPdfBase64: fixtures.pdf.statementPdfBase64,
    });
  });

  it('writes exactly feed.json, statement.json and trips/ under <out>/<week-start>, nothing else', async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const outDir = await freshOutDir();

    // Act
    await captureWeek({
      weekStart: WEEK_START,
      outDir,
      rpc: fakeRpc(fixtures).rpc,
      pageUrl: onEarningsPage,
    });

    // Assert
    expect(await readdir(outDir)).toStrictEqual([WEEK_START]);
    expect((await readdir(path.join(outDir, WEEK_START))).sort()).toStrictEqual([
      'feed.json',
      'statement.json',
      'trips',
    ]);
  });

  it('reports the rows, each type and status in the order seen, the statement window, and the out dir', async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const outDir = await freshOutDir();

    // Act
    const { report } = await captureWeek({
      weekStart: WEEK_START,
      outDir,
      rpc: fakeRpc(fixtures).rpc,
      pageUrl: onEarningsPage,
    });

    // Assert
    expect(report).toBe(
      [
        'Week 2026-06-01 to 2026-06-08: 4 activities over 2 feed page(s); 3 trip cards',
        '  TRIP COMPLETED: 1',
        '  CT COMPLETED: 1',
        '  TRIP DRIVER_CANCELED: 1',
        '  MISC: 1',
        'Statement: Jun 1, 4:00 AM - Jun 8, 4:00 AM (token kept in statement.json)',
        `Raw JSON -> ${path.join(outDir, WEEK_START)}`,
      ].join('\n'),
    );
  });

  it("asks the next month once when the week's statement is listed there, not in the start month", async () => {
    // Arrange - the week of Mon Jun 29 ends in July; June's history lacks it.
    const fixtures = await loadFixtures();
    const julySummary: StatementSummary = {
      startAt: JUNE_29_4AM,
      endAt: String(Number(JUNE_29_4AM) + 7 * 24 * 60 * 60),
      token: 'c3ludGhldGljLXN0YXRlbWVudC10b2tlbi0z',
      formattedStartAt: 'Jun 29, 4:00 AM',
      formattedEndAt: 'Jul 6, 4:00 AM',
      requiresAsync: false,
    };
    const fake = fakeRpc(fixtures, {
      historyByMonth: new Map([
        ['6/2026', fixtures.history],
        ['7/2026', { statementSummary: [julySummary], isBeforeCutoff: false }],
      ]),
    });

    // Act
    const { report } = await captureWeek({
      weekStart: '2026-06-29',
      outDir: await freshOutDir(),
      rpc: fake.rpc,
      pageUrl: onEarningsPage,
    });

    // Assert
    expect(fake.feedPage.mock.calls[0]).toStrictEqual([
      { weekStart: '2026-06-29', weekEnd: '2026-07-06' },
      null,
    ]);
    expect(fake.statementHistory.mock.calls).toStrictEqual([
      [6, 2026],
      [7, 2026],
    ]);
    expect(fake.statementPdf.mock.calls).toStrictEqual([[julySummary.token]]);
    expect(report).toContain('Statement: Jun 29, 4:00 AM - Jul 6, 4:00 AM');
  });
});

describe('captureWeek - resuming a pull', () => {
  it('reuses trip cards already filed from a previous pull and re-fetches only an unparseable one', async () => {
    // Arrange - an interrupted earlier pull left two whole cards and one
    // truncated file under trips/
    const fixtures = await loadFixtures();
    const fake = fakeRpc(fixtures);
    const outDir = await freshOutDir();
    const tripsDir = path.join(outDir, WEEK_START, 'trips');
    const runUuids = uuidsOf(activitiesOf(fixtures.firstPage), ['TRIP', 'CT']);
    const [firstSaved, secondSaved, truncated] = runUuids;
    if (firstSaved === undefined || secondSaved === undefined || truncated === undefined) {
      throw new Error('fixture page needs three run rows');
    }
    await mkdir(tripsDir, { recursive: true });
    for (const uuid of [firstSaved, secondSaved]) {
      await writeFile(
        path.join(tripsDir, `${uuid}.json`),
        `${JSON.stringify(cardFor(fixtures.card, uuid), null, 2)}\n`,
        'utf8',
      );
    }
    await writeFile(path.join(tripsDir, `${truncated}.json`), '{"cards": [{"type": "Trip', 'utf8');

    // Act
    const { report } = await captureWeek({
      weekStart: WEEK_START,
      outDir,
      rpc: fake.rpc,
      pageUrl: onEarningsPage,
    });

    // Assert - only the truncated card was asked for, and it is whole now
    expect(fake.trip.mock.calls).toStrictEqual([[truncated]]);
    for (const uuid of runUuids) {
      expect(await readJson(path.join(tripsDir, `${uuid}.json`))).toStrictEqual(
        cardFor(fixtures.card, uuid),
      );
    }
    expect(report.split('\n')[0]).toBe(
      'Week 2026-06-01 to 2026-06-08: 4 activities over 2 feed page(s); 3 trip cards (2 reused from a previous pull)',
    );
  });
});

describe('weekStartEpochOf', () => {
  it.each([
    ['an ordinary Monday, 4:00 AM EDT', '2026-06-01', Date.UTC(2026, 5, 1, 8, 0) / 1000],
    [
      'the Monday after spring-forward, 4:00 AM EDT',
      '2026-03-09',
      Date.UTC(2026, 2, 9, 8, 0) / 1000,
    ],
    ['the Monday after fall-back, 4:00 AM EST', '2026-11-02', Date.UTC(2026, 10, 2, 9, 0) / 1000],
  ])('stamps %s', (_label, monday, expected) => {
    // Act
    const epoch = weekStartEpochOf(monday);

    // Assert
    expect(epoch).toBe(expected);
  });
});

describe('captureWeek - refusals', () => {
  it('refuses an off-site tab before any RPC, naming the URL seen and how to select the earnings page', async () => {
    // Arrange
    const fixtures = await loadFixtures();
    const fake = fakeRpc(fixtures);
    const outDir = await freshOutDir();
    const offSite = 'https://www.example.test/some/other/page';

    // Act
    const pull = captureWeek({
      weekStart: WEEK_START,
      outDir,
      rpc: fake.rpc,
      pageUrl: () => Promise.resolve(offSite),
    });

    // Assert
    await expect(pull).rejects.toThrow(offSite);
    await expect(pull).rejects.toThrow(EARNINGS_URL);
    await expect(pull).rejects.toThrow(/chrome-devtools-axi selectpage/);
    expect(fake.feedPage).not.toHaveBeenCalled();
    expect(fake.trip).not.toHaveBeenCalled();
    expect(fake.statementHistory).not.toHaveBeenCalled();
    expect(fake.statementPdf).not.toHaveBeenCalled();
    await expect(access(outDir)).rejects.toThrow(/ENOENT/);
  });

  it('refuses a drivers.uber.com tab that is not under /earnings/', async () => {
    // Arrange
    const fake = fakeRpc(await loadFixtures());
    const outDir = await freshOutDir();

    // Act
    const pull = captureWeek({
      weekStart: WEEK_START,
      outDir,
      rpc: fake.rpc,
      pageUrl: () => Promise.resolve('https://drivers.uber.com/profile'),
    });

    // Assert
    await expect(pull).rejects.toThrow('https://drivers.uber.com/profile');
    expect(fake.feedPage).not.toHaveBeenCalled();
    await expect(access(outDir)).rejects.toThrow(/ENOENT/);
  });

  it.each([
    ['a Tuesday', '2026-06-02'],
    ['a Sunday', '2026-06-07'],
    ['not a calendar date', '2026-02-31'],
    ['not YYYY-MM-DD', '06/01/2026'],
  ])('refuses a week start that is %s, naming it, before any RPC', async (_why, weekStart) => {
    // Arrange
    const fake = fakeRpc(await loadFixtures());
    const outDir = await freshOutDir();

    // Act
    const pull = captureWeek({ weekStart, outDir, rpc: fake.rpc, pageUrl: onEarningsPage });

    // Assert
    await expect(pull).rejects.toThrow(weekStart);
    expect(fake.feedPage).not.toHaveBeenCalled();
    expect(fake.statementHistory).not.toHaveBeenCalled();
    await expect(access(outDir)).rejects.toThrow(/ENOENT/);
  });

  it('refuses when neither the start month nor the next lists the week: not published yet, pull after the week closes', async () => {
    // Arrange - Mon Jun 15: June's fixture history lists Jun 1 and Jun 8 only.
    const fixtures = await loadFixtures();
    const fake = fakeRpc(fixtures);
    const outDir = await freshOutDir();

    // Act
    const pull = captureWeek({
      weekStart: '2026-06-15',
      outDir,
      rpc: fake.rpc,
      pageUrl: onEarningsPage,
    });

    // Assert
    await expect(pull).rejects.toThrow(/not published yet/);
    await expect(pull).rejects.toThrow(/after the week closes/);
    await expect(pull).rejects.toThrow('2026-06-15');
    expect(fake.statementHistory.mock.calls).toStrictEqual([
      [6, 2026],
      [7, 2026],
    ]);
    expect(fake.statementPdf).not.toHaveBeenCalled();
    // The statement is looked up first: no paced feed or card call was spent.
    expect(fake.feedPage).not.toHaveBeenCalled();
    expect(fake.trip).not.toHaveBeenCalled();
    await expect(access(outDir)).rejects.toThrow();
  });

  it('writes an empty trips/ directory for a week with no runs, so the replay can still read it', async () => {
    // Arrange - a feed holding only the MISC row.
    const fixtures = await loadFixtures();
    const miscOnly = fixtures.firstPage.activities?.filter((row) => row.type === 'MISC') ?? [];
    const fake = fakeRpc({
      ...fixtures,
      firstPage: { ...fixtures.firstPage, activities: miscOnly },
    });
    const outDir = await freshOutDir();

    // Act
    await captureWeek({ weekStart: '2026-06-01', outDir, rpc: fake.rpc, pageUrl: onEarningsPage });

    // Assert
    expect(fake.trip).not.toHaveBeenCalled();
    expect(await readdir(path.join(outDir, '2026-06-01', 'trips'))).toStrictEqual([]);
  });
});
