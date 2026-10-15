import { describe, expect, it } from 'vitest';
import {
  parseFeedPage,
  parseRpcEnvelope,
  parseStatementHistory,
  parseStatementPdf,
  parseTripCard,
} from '../../src/web/schemas.js';
import { loadEnvelopeFixture } from './fixtures.js';

// Every fixture is SYNTHETIC: invented uuids, addresses, money, and epochs in
// the shape the earnings web RPCs answer with (an envelope around `data`).

type JsonObject = Record<string, unknown>;

interface Envelope<Data> {
  status: 'success';
  data: Data;
}

interface FeedFixture {
  activities: JsonObject[];
  pagination: JsonObject;
  isBeforeCutoff: boolean;
}

interface TripFixtureCard {
  type: string;
  components: JsonObject[];
}

interface TripFixture {
  cards: TripFixtureCard[];
  metadata: JsonObject;
}

interface StatementHistoryFixture {
  statementSummary: JsonObject[];
  isBeforeCutoff: boolean;
}

interface StatementPdfFixture {
  statementPdfBase64: string;
  token: string;
}

async function loadEnvelope<Data>(name: string): Promise<Envelope<Data>> {
  return (await loadEnvelopeFixture<Data>(name)) as Envelope<Data>;
}

async function loadData<Data>(name: string): Promise<Data> {
  return (await loadEnvelope<Data>(name)).data;
}

/** The refusal message `act` throws; fails the test if it parses instead. */
function refusalOf(act: () => unknown): string {
  try {
    act();
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error('expected a refusal, but the input parsed');
}

function withFirstActivity(feed: FeedFixture, patch: JsonObject): FeedFixture {
  return {
    ...feed,
    activities: feed.activities.map((activity, index) =>
      index === 0 ? { ...activity, ...patch } : activity,
    ),
  };
}

function withComponent(
  trip: TripFixture,
  cardIndex: number,
  componentIndex: number,
  component: JsonObject,
): TripFixture {
  return {
    ...trip,
    cards: trip.cards.map((card, index) =>
      index === cardIndex
        ? {
            ...card,
            components: card.components.map((existing, position) =>
              position === componentIndex ? component : existing,
            ),
          }
        : card,
    ),
  };
}

const FEED_PREFIX = 'getWebActivityFeed response rejected:';
const TRIP_PREFIX = 'getTrip response rejected:';
const HISTORY_PREFIX = 'getStatementHistory response rejected:';
const PDF_PREFIX = 'getStatementPDF response rejected:';

// Indexes into trip-card.json: card 0 is the TripSummaryCard, its component 3
// the statTable; card 1 is the TripBreakdownCardV2, its component 1 the
// breakdownListV2.
const SUMMARY_CARD = 0;
const STAT_TABLE = 3;
const BREAKDOWN_CARD = 1;
const BREAKDOWN_LIST = 1;

describe('parseRpcEnvelope', () => {
  it('accepts a success envelope and hands its data through untouched', async () => {
    // Arrange
    const body = await loadEnvelope<FeedFixture>('feed-page.json');

    // Act
    const envelope = parseRpcEnvelope(body, 'getWebActivityFeed');

    // Assert
    expect(envelope.status).toBe('success');
    expect(envelope.data).toStrictEqual(body.data);
  });

  it('accepts a failure envelope with its message and code', () => {
    // Arrange
    const body = {
      status: 'failure',
      data: { message: 'Invalid start date', code: 'unknown type' },
    };

    // Act
    const envelope = parseRpcEnvelope(body, 'getWebActivityFeed');

    // Assert
    expect(envelope).toStrictEqual({
      status: 'failure',
      data: { message: 'Invalid start date', code: 'unknown type' },
    });
  });

  it('accepts the bot-defense failure: no data key, the challenge state and url under metadata.botdefense', () => {
    // Arrange - the 403 body getTrip answered after 28 paced cards (synthetic token)
    const body = {
      status: 'failure',
      metadata: {
        botdefense: {
          state: 'challenge',
          url: 'https://def.uber.com/en/challenge?from_service=earnings-web&q=c3ludGhldGljLWNoYWxsZW5nZQ',
        },
      },
    };

    // Act
    const envelope = parseRpcEnvelope(body, 'getTrip');

    // Assert
    if (envelope.status !== 'failure') throw new Error('expected a failure envelope');
    expect(envelope.data ?? null).toBeNull();
    expect(envelope.metadata?.botdefense?.state).toBe('challenge');
    expect(envelope.metadata?.botdefense?.url).toBe(body.metadata.botdefense.url);
  });

  it('accepts a bare failure with neither data nor metadata, so it never reads as shape drift', () => {
    // Arrange
    const body = { status: 'failure' };

    // Act
    const envelope = parseRpcEnvelope(body, 'getTrip');

    // Assert
    expect(envelope.status).toBe('failure');
    if (envelope.status !== 'failure') throw new Error('expected a failure envelope');
    expect(envelope.data ?? null).toBeNull();
    expect(envelope.metadata?.botdefense).toBeUndefined();
  });

  it('refuses an envelope whose status is neither success nor failure, naming the endpoint', () => {
    // Arrange
    const body = { status: 'weird' };

    // Act
    const message = refusalOf(() => parseRpcEnvelope(body, 'getWebActivityFeed'));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
    expect(message).toContain('status');
  });

  it('refuses a body that is not an envelope at all, naming the endpoint', () => {
    // Arrange
    const body = 'Missing csrf token.';

    // Act
    const message = refusalOf(() => parseRpcEnvelope(body, 'getWebActivityFeed'));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
  });
});

describe('parseFeedPage', () => {
  it('reads a full page: four activities, a null-status MISC row, a cancel with no breakdown, and the next cursor', async () => {
    // Arrange
    const feed = await loadData<FeedFixture>('feed-page.json');

    // Act
    const page = parseFeedPage(feed);

    // Assert
    expect(page.activities).toHaveLength(4);
    expect(page.activities?.[0]).toMatchObject({
      type: 'TRIP',
      status: 'COMPLETED',
      formattedTotal: '$14.82',
      breakdownDetails: { formattedTip: '$3.25', formattedSurge: null },
      tripMetaData: { formattedDuration: '43 min 58 sec', formattedDistance: '4.38 mi' },
    });
    expect(page.activities?.[1]).toMatchObject({
      type: 'CT',
      tripMetaData: { formattedDuration: '1 hr 2 min' },
    });
    expect(page.activities?.[2]).toMatchObject({
      type: 'TRIP',
      status: 'DRIVER_CANCELED',
      formattedTotal: '$0.00',
      breakdownDetails: null,
      tripMetaData: { formattedDistance: '---' },
    });
    expect(page.activities?.[3]).toMatchObject({ type: 'MISC', status: null, tripMetaData: null });
    expect(page.pagination).toMatchObject({
      hasMoreData: true,
      nextCursor: '1780300800|1780444444',
    });
  });

  it('passes unknown keys through instead of stripping them', async () => {
    // Arrange
    const feed = await loadData<FeedFixture>('feed-page.json');

    // Act
    const page = parseFeedPage(feed);

    // Assert
    expect(page.activities?.[0]).toHaveProperty('experimentFlag', true);
    expect(page.pagination).toHaveProperty('lastProcessedDate', null);
  });

  it('refuses an activity whose recognizedAt arrives as a string, naming the field path', async () => {
    // Arrange
    const feed = withFirstActivity(await loadData<FeedFixture>('feed-page.json'), {
      recognizedAt: '1780400000',
    });

    // Act
    const message = refusalOf(() => parseFeedPage(feed));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
    expect(message).toContain('activities.0.recognizedAt');
  });

  it('refuses an activity type outside TRIP, CT, MISC, QUEST, naming the field path', async () => {
    // Arrange
    const feed = withFirstActivity(await loadData<FeedFixture>('feed-page.json'), {
      type: 'PROMO',
    });

    // Act
    const message = refusalOf(() => parseFeedPage(feed));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
    expect(message).toContain('activities.0.type');
  });

  it('refuses a formattedTotal that is not a dollar amount, naming the field path', async () => {
    // Arrange
    const feed = withFirstActivity(await loadData<FeedFixture>('feed-page.json'), {
      formattedTotal: '14.82',
    });

    // Act
    const message = refusalOf(() => parseFeedPage(feed));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
    expect(message).toContain('activities.0.formattedTotal');
  });

  it('refuses a uuid that is not a uuid: the raw capture names a file after it', async () => {
    // Arrange
    const feed = withFirstActivity(await loadData<FeedFixture>('feed-page.json'), {
      uuid: '../../escape',
    });

    // Act
    const message = refusalOf(() => parseFeedPage(feed));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
    expect(message).toContain('activities.0.uuid');
  });

  it('refuses a breakdown whose tip key is missing: a renamed key must not read as "no tip"', async () => {
    // Arrange
    const feed = withFirstActivity(await loadData<FeedFixture>('feed-page.json'), {
      breakdownDetails: { formattedSurge: null },
    });

    // Act
    const message = refusalOf(() => parseFeedPage(feed));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
    expect(message).toContain('activities.0.breakdownDetails.formattedTip');
  });

  it('reads the end page: null activities and no more data', async () => {
    // Arrange
    const feed = await loadData<FeedFixture>('feed-page.json');
    const endPage = {
      ...feed,
      activities: null,
      pagination: { hasMoreData: false, nextCursor: null },
    };

    // Act
    const page = parseFeedPage(endPage);

    // Assert
    expect(page.activities).toBeNull();
    expect(page.pagination).toMatchObject({ hasMoreData: false, nextCursor: null });
  });

  it('refuses a page with no pagination block, naming it', async () => {
    // Arrange
    const { pagination: _dropped, ...feed } = await loadData<FeedFixture>('feed-page.json');

    // Act
    const message = refusalOf(() => parseFeedPage(feed));

    // Assert
    expect(message.startsWith(FEED_PREFIX)).toBe(true);
    expect(message).toContain('pagination');
  });
});

describe('parseTripCard', () => {
  it('reads a two-leg run: the leg count and both legs from the metadata', async () => {
    // Arrange
    const trip = await loadData<TripFixture>('trip-card.json');

    // Act
    const card = parseTripCard(trip);

    // Assert
    expect(card.cards).toHaveLength(3);
    expect(card.metadata.tripLegCount).toBe(2);
    expect(card.metadata.legs).toHaveLength(2);
    expect(card.metadata).toMatchObject({
      statusType: 'COMPLETED',
      timeZone: 'America/New_York',
      formattedTotal: '$22.40',
    });
  });

  it('reads the earnings breakdown as exactly Fare, Tip, Your earnings, with Fare nesting Base', async () => {
    // Arrange
    const trip = await loadData<TripFixture>('trip-card.json');

    // Act
    const card = parseTripCard(trip);

    // Assert
    expect(card.cards[BREAKDOWN_CARD]?.type).toBe('TripBreakdownCardV2');
    expect(card.cards[BREAKDOWN_CARD]?.components[BREAKDOWN_LIST]).toMatchObject({
      type: 'breakdownListV2',
      breakdownListV2: {
        items: [
          {
            label: 'Fare',
            formattedValue: '$19.15',
            items: [{ label: 'Base', formattedValue: '$19.15' }],
          },
          { label: 'Tip', formattedValue: '$3.25', items: null },
          { label: 'Your earnings', formattedValue: '$22.40', items: null },
        ],
      },
    });
  });

  it('reads the summary card: stats, both addresses, and the stat list labels with their icons', async () => {
    // Arrange
    const trip = await loadData<TripFixture>('trip-card.json');

    // Act
    const card = parseTripCard(trip);

    // Assert
    expect(card.cards[SUMMARY_CARD]?.components.slice(STAT_TABLE)).toMatchObject([
      {
        type: 'statTable',
        statTable: {
          stats: [
            { label: 'Duration', value: '1 hr 2 min' },
            { label: 'Distance', value: '6.12 mi' },
          ],
        },
      },
      {
        type: 'addressBlockV2',
        addressBlockV2: { addresses: [{ type: 'PICKUP' }, { type: 'DROPOFF' }] },
      },
      {
        type: 'statListItemV2',
        statListItemV2: { label: '6 points earned', icon: { iconType: 'DIAMOND' } },
      },
      {
        type: 'statListItemV2',
        statListItemV2: { label: '$3.25 tip included', icon: { iconType: 'TIP' } },
      },
    ]);
  });

  it('refuses a statTable component that lacks its statTable payload, naming the path', async () => {
    // Arrange
    const trip = withComponent(
      await loadData<TripFixture>('trip-card.json'),
      SUMMARY_CARD,
      STAT_TABLE,
      {
        type: 'statTable',
      },
    );

    // Act
    const message = refusalOf(() => parseTripCard(trip));

    // Assert
    expect(message.startsWith(TRIP_PREFIX)).toBe(true);
    expect(message).toContain('cards.0.components.3.statTable');
  });

  it('refuses a nested breakdown value that is not a string, naming the path', async () => {
    // Arrange
    const trip = withComponent(
      await loadData<TripFixture>('trip-card.json'),
      BREAKDOWN_CARD,
      BREAKDOWN_LIST,
      {
        type: 'breakdownListV2',
        breakdownListV2: {
          items: [
            {
              label: 'Fare',
              formattedValue: '$19.15',
              items: [{ label: 'Base', formattedValue: 19.15 }],
            },
          ],
        },
      },
    );

    // Act
    const message = refusalOf(() => parseTripCard(trip));

    // Assert
    expect(message.startsWith(TRIP_PREFIX)).toBe(true);
    expect(message).toContain(
      'cards.1.components.1.breakdownListV2.items.0.items.0.formattedValue',
    );
  });

  it('refuses a leg count that arrives as a string, naming the path', async () => {
    // Arrange
    const trip = await loadData<TripFixture>('trip-card.json');
    const retyped = { ...trip, metadata: { ...trip.metadata, tripLegCount: '2' } };

    // Act
    const message = refusalOf(() => parseTripCard(retyped));

    // Assert
    expect(message.startsWith(TRIP_PREFIX)).toBe(true);
    expect(message).toContain('metadata.tripLegCount');
  });

  it('passes an unknown component type through untouched', async () => {
    // Arrange
    const trip = await loadData<TripFixture>('trip-card.json');
    const sparkline = { type: 'sparkline', sparkline: { points: [1, 4, 2], color: 'GREEN' } };
    const extended = {
      ...trip,
      cards: trip.cards.map((card, index) =>
        index === SUMMARY_CARD ? { ...card, components: [...card.components, sparkline] } : card,
      ),
    };

    // Act
    const card = parseTripCard(extended);

    // Assert
    expect(card.cards[SUMMARY_CARD]?.components.at(-1)).toStrictEqual(sparkline);
  });
});

describe('parseStatementHistory', () => {
  it('reads both statements with their epochs kept as digit strings', async () => {
    // Arrange
    const history = await loadData<StatementHistoryFixture>('statement-history.json');

    // Act
    const parsed = parseStatementHistory(history);

    // Assert
    expect(parsed.statementSummary).toHaveLength(2);
    expect(parsed.statementSummary[0]).toMatchObject({
      startAt: '1780300800',
      endAt: '1780905600',
      token: 'c3ludGhldGljLXN0YXRlbWVudC10b2tlbi0x',
      requiresAsync: false,
    });
    expect(parsed.statementSummary[1]?.startAt).toBe('1780905600');
  });

  it('refuses a numeric startAt, naming the path', async () => {
    // Arrange
    const history = await loadData<StatementHistoryFixture>('statement-history.json');
    const retyped = {
      ...history,
      statementSummary: history.statementSummary.map((entry, index) =>
        index === 0 ? { ...entry, startAt: 1780300800 } : entry,
      ),
    };

    // Act
    const message = refusalOf(() => parseStatementHistory(retyped));

    // Assert
    expect(message.startsWith(HISTORY_PREFIX)).toBe(true);
    expect(message).toContain('statementSummary.0.startAt');
  });

  it('refuses data shaped as a bare array of statements', async () => {
    // Arrange
    const history = await loadData<StatementHistoryFixture>('statement-history.json');
    const bareArray = [...history.statementSummary];

    // Act
    const message = refusalOf(() => parseStatementHistory(bareArray));

    // Assert
    expect(message.startsWith(HISTORY_PREFIX)).toBe(true);
  });
});

describe('parseStatementPdf', () => {
  it('reads the base64 document and its token', async () => {
    // Arrange
    const pdf = await loadData<StatementPdfFixture>('statement-pdf.json');

    // Act
    const parsed = parseStatementPdf(pdf);

    // Assert
    expect(parsed.statementPdfBase64.startsWith('JVBERi0')).toBe(true);
    expect(parsed.token).toBe('c3ludGhldGljLXN0YXRlbWVudC10b2tlbi0x');
  });

  it('refuses an empty document, naming statementPdfBase64', async () => {
    // Arrange
    const pdf = {
      ...(await loadData<StatementPdfFixture>('statement-pdf.json')),
      statementPdfBase64: '',
    };

    // Act
    const message = refusalOf(() => parseStatementPdf(pdf));

    // Assert
    expect(message.startsWith(PDF_PREFIX)).toBe(true);
    expect(message).toContain('statementPdfBase64');
  });
});
