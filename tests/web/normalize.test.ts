import { describe, expect, it } from 'vitest';
import {
  FeedActivitySchema,
  TripCardSchema,
  type FeedActivity,
  type TripCard,
} from '../../src/web/schemas.js';
import {
  NormalizeError,
  clockLabelOf,
  durationMinutesOf,
  earningsDateOf,
  milesOf,
  normalizeAddress,
  normalizeWeek,
  type NormalizedRun,
  type NormalizedWeek,
} from '../../src/web/normalize.js';

// Every fixture is SYNTHETIC: invented uuids, addresses, money, and epochs in
// the shape the earnings web RPCs answer with. Builders parse through the web
// zod schemas, so a fixture that drifts from the wire shape fails at Arrange.

type JsonObject = Record<string, unknown>;

/** Epoch seconds of a UTC instant (month is 0-based, like Date.UTC). Every
 * call site states the New York clock time it stands for. */
function utcSeconds(year: number, month: number, day: number, hour: number, minute: number) {
  return Date.UTC(year, month, day, hour, minute) / 1000;
}

const UUID = {
  plain: '0a1b2c3d-1111-4222-8333-444455556666',
  twoLeg: '1b2c3d4e-2222-4333-8444-555566667777',
  driverCancel: '2c3d4e5f-3333-4444-8555-666677778888',
  customerCancel: '3d4e5f60-4444-4555-8666-777788889999',
  unfulfilled: '4e5f6071-5555-4666-8777-88889999aaaa',
  misc: '5f607182-6666-4777-8888-9999aaaabbbb',
  quest: '60718293-7777-4888-8999-aaaabbbbcccc',
} as const;

// Tue Jun 2 2026, 4:18 PM EDT.
const TUE_4_18_PM = utcSeconds(2026, 5, 2, 20, 18);
/** A Quest's MISC payout row follows its QUEST marker row by minutes. */
const QUEST_PAYOUT_DELAY_SEC = 300;

const BASE_TRIP_META = {
  formattedDuration: '36 min 40 sec',
  formattedDistance: '4.34 mi',
  pickupAddress: 'Taco Spot (12-34 Example Ave)',
  dropOffAddress: 'Sample St, Queens, NY, USA',
  mapUrl: null,
};

function tripMeta(overrides: JsonObject = {}): JsonObject {
  return { ...BASE_TRIP_META, ...overrides };
}

/** A completed plain TRIP feed row unless overridden. */
function activity(overrides: JsonObject = {}): FeedActivity {
  return FeedActivitySchema.parse({
    uuid: UUID.plain,
    recognizedAt: TUE_4_18_PM,
    activityTitle: 'EATS Delivery',
    formattedTotal: '$18.01',
    routing: null,
    breakdownDetails: null,
    tripMetaData: tripMeta(),
    type: 'TRIP',
    status: 'COMPLETED',
    ...overrides,
  });
}

/** A non-run feed row (MISC / QUEST): no status, no trip metadata. */
function nonRun(
  type: 'MISC' | 'QUEST',
  uuid: string,
  title: string,
  total: string,
  at: number,
): FeedActivity {
  return activity({
    uuid,
    type,
    status: null,
    tripMetaData: null,
    activityTitle: title,
    formattedTotal: total,
    recognizedAt: at,
  });
}

function line(label: string, formattedValue: string, items: JsonObject[] | null = null) {
  return { label, formattedValue, items };
}

/** The earnings card: a header and the breakdownListV2 the money is read from. */
function breakdownCard(items: JsonObject[]): JsonObject {
  return {
    type: 'TripBreakdownCardV2',
    components: [
      { type: 'header', header: { title: 'Your earnings' } },
      { type: 'breakdownListV2', breakdownListV2: { items } },
    ],
  };
}

interface SummaryCardFields {
  points?: number;
  tipLabel?: string;
  pickup?: string;
  dropoff?: string;
  duration?: string;
  distance?: string;
}

function statListItem(label: string, iconType: string): JsonObject {
  return { type: 'statListItemV2', statListItemV2: { label, icon: { iconType } } };
}

/** The summary card: stats, both addresses, then the optional points and tip lines. */
function summaryCard(fields: SummaryCardFields = {}): JsonObject {
  const {
    points,
    tipLabel,
    pickup = BASE_TRIP_META.pickupAddress,
    dropoff = BASE_TRIP_META.dropOffAddress,
    duration = BASE_TRIP_META.formattedDuration,
    distance = BASE_TRIP_META.formattedDistance,
  } = fields;
  const pointsLine =
    points === undefined
      ? []
      : [statListItem(`${String(points)} point${points === 1 ? '' : 's'} earned`, 'DIAMOND')];
  const tipLine = tipLabel === undefined ? [] : [statListItem(tipLabel, 'TIP')];
  return {
    type: 'TripSummaryCard',
    components: [
      { type: 'heroV2', heroV2: { title: '$0.00', subtitle: 'Delivery' } },
      {
        type: 'statTable',
        statTable: {
          stats: [
            { label: 'Duration', value: duration },
            { label: 'Distance', value: distance },
          ],
        },
      },
      {
        type: 'addressBlockV2',
        addressBlockV2: {
          addresses: [
            { address: pickup, type: 'PICKUP' },
            { address: dropoff, type: 'DROPOFF' },
          ],
        },
      },
      ...pointsLine,
      ...tipLine,
    ],
  };
}

/** A plain completed trip's card ($18.01, no tip, no points) unless overridden. */
function card(overrides: { cards?: JsonObject[]; metadata?: JsonObject } = {}): TripCard {
  return TripCardSchema.parse({
    cards: overrides.cards ?? [
      summaryCard(),
      breakdownCard([
        line('Fare', '$18.01', [line('Base', '$18.01')]),
        line('Your earnings', '$18.01'),
      ]),
    ],
    metadata: {
      tripLegCount: 0,
      formattedTotal: '$18.01',
      requestedAt: TUE_4_18_PM,
      statusType: 'COMPLETED',
      timeZone: 'America/New_York',
      uuid: UUID.plain,
      legs: [],
      ...overrides.metadata,
    },
  });
}

interface Pulled {
  activity: FeedActivity;
  card?: TripCard;
}

/** The normalizer's input: the feed rows in order, cards keyed by activity uuid. */
function weekOf(...pulled: Pulled[]) {
  return {
    activities: pulled.map((entry) => entry.activity),
    cards: new Map(
      pulled.flatMap((entry) =>
        entry.card === undefined ? [] : [[entry.activity.uuid, entry.card] as const],
      ),
    ),
  };
}

/** The single run a one-run week normalizes to. */
function onlyRun(week: NormalizedWeek): NormalizedRun {
  expect(week.runs).toHaveLength(1);
  const [only] = week.runs;
  if (only === undefined) throw new Error('expected one run');
  return only;
}

/** The NormalizeError `act` throws; fails the test if anything else happens. */
function refusalOf(act: () => unknown): NormalizeError {
  try {
    act();
  } catch (error) {
    if (error instanceof NormalizeError) return error;
    throw error;
  }
  throw new Error('expected a NormalizeError, but the week normalized');
}

// --- the shared run fixtures ---

/** Tue 7:13 PM EDT: a two-leg CT, $22.40 with a $3.25 tip, 6 points. */
const twoLeg: Pulled = {
  activity: activity({
    uuid: UUID.twoLeg,
    type: 'CT',
    recognizedAt: utcSeconds(2026, 5, 2, 23, 13),
    formattedTotal: '$22.40',
    breakdownDetails: { formattedTip: '$3.25', formattedSurge: '$1.50' },
    tripMetaData: tripMeta({
      formattedDuration: '1 hr 2 min',
      formattedDistance: '6.12 mi',
      pickupAddress: 'Noodle Shop (78 Placeholder Blvd)',
      dropOffAddress: '90 Fictional Rd, Queens, NY 11104, USA',
    }),
  }),
  card: card({
    cards: [
      summaryCard({ points: 6, tipLabel: '$3.25 tip included' }),
      breakdownCard([
        line('Fare', '$19.15', [line('Base', '$19.15')]),
        line('Tip', '$3.25'),
        line('Your earnings', '$22.40'),
      ]),
    ],
    metadata: {
      tripLegCount: 2,
      formattedTotal: '$22.40',
      uuid: UUID.twoLeg,
      legs: [
        {
          uuid: '71829304-8888-4999-8aaa-bbbbccccdddd',
          requestedAt: utcSeconds(2026, 5, 2, 22, 30),
          pickupAddress: '78 Placeholder Blvd, Queens, NY 11103, USA',
          dropoffAddress: '90 Fictional Rd, Queens, NY 11104, USA',
          status: 'COMPLETED',
          legName: 'Noodle Shop',
        },
        {
          uuid: '8293a415-9999-4aaa-8bbb-ccccddddeeee',
          requestedAt: utcSeconds(2026, 5, 2, 22, 35),
          pickupAddress: '78 Placeholder Blvd, Queens, NY 11103, USA',
          dropoffAddress: 'Sample St, Queens, NY, USA',
          status: 'COMPLETED',
          legName: 'Noodle Shop',
        },
      ],
    },
  }),
};

/** Tue 4:18 PM EDT: a plain completed TRIP, $18.01, no tip, no points. */
const plainTrip: Pulled = { activity: activity({ activityTitle: 'Shop and pay' }), card: card() };

/** Tue 8:16 PM EDT: a driver cancel paying a $4.00 fee; one summary card only. */
const driverCancel: Pulled = {
  activity: activity({
    uuid: UUID.driverCancel,
    recognizedAt: utcSeconds(2026, 5, 3, 0, 16),
    formattedTotal: '$4.00',
    status: 'DRIVER_CANCELED',
    tripMetaData: tripMeta({
      formattedDuration: '4 min 10 sec',
      formattedDistance: '---',
      dropOffAddress: 'Unknown',
    }),
  }),
  card: card({
    cards: [summaryCard({ duration: '4 min 10 sec', distance: '---', dropoff: 'Unknown' })],
    metadata: {
      tripLegCount: 1,
      formattedTotal: '$4.00',
      statusType: 'DRIVER_CANCELED',
      uuid: UUID.driverCancel,
    },
  }),
};

/** Tue 9:05 PM EDT: Uber lists it at $0 with a real dropoff; never delivered. */
const unfulfilled: Pulled = {
  activity: activity({
    uuid: UUID.unfulfilled,
    recognizedAt: utcSeconds(2026, 5, 3, 1, 5),
    formattedTotal: '$0.00',
    status: 'UNFULFILLED',
    tripMetaData: tripMeta({ formattedDuration: '0 sec', formattedDistance: '2.10 mi' }),
  }),
  card: card({
    cards: [summaryCard({ duration: '0 sec', distance: '2.10 mi' })],
    metadata: {
      tripLegCount: 1,
      formattedTotal: '$0.00',
      statusType: 'UNFULFILLED',
      uuid: UUID.unfulfilled,
    },
  }),
};

describe('earningsDateOf (unit: 4 AM day rule)', () => {
  it.each([
    [
      '3:59 AM EDT Jun 5 belongs to the evening before',
      utcSeconds(2026, 5, 5, 7, 59),
      '2026-06-04',
    ],
    ['4:00 AM EDT Jun 5 opens Jun 5', utcSeconds(2026, 5, 5, 8, 0), '2026-06-05'],
    ['11:30 PM EDT Jun 5 stays on Jun 5', utcSeconds(2026, 5, 6, 3, 30), '2026-06-05'],
    [
      '3:30 AM EST on fall-back night Nov 1 belongs to Oct 31',
      utcSeconds(2026, 10, 1, 8, 30),
      '2026-10-31',
    ],
    ['4:00 AM EST on fall-back night opens Nov 1', utcSeconds(2026, 10, 1, 9, 0), '2026-11-01'],
    [
      '3:30 AM EDT on spring-forward night Mar 8 belongs to Mar 7',
      utcSeconds(2026, 2, 8, 7, 30),
      '2026-03-07',
    ],
    ['4:00 AM EDT on spring-forward night opens Mar 8', utcSeconds(2026, 2, 8, 8, 0), '2026-03-08'],
  ])('%s', (_rule, recognizedAt, expected) => {
    // Act
    const date = earningsDateOf(recognizedAt);

    // Assert
    expect(date).toBe(expected);
  });

  it('reads the day in the time zone it is given', () => {
    // Arrange - 6:30 AM EDT Jun 5 is 3:30 AM PDT, still the Los Angeles evening of Jun 4.
    const recognizedAt = utcSeconds(2026, 5, 5, 10, 30);

    // Act
    const newYork = earningsDateOf(recognizedAt);
    const losAngeles = earningsDateOf(recognizedAt, 'America/Los_Angeles');

    // Assert
    expect(newYork).toBe('2026-06-05');
    expect(losAngeles).toBe('2026-06-04');
  });
});

describe('clockLabelOf', () => {
  it.each([
    ['4:18 PM', TUE_4_18_PM],
    ['12:05 AM', utcSeconds(2026, 5, 2, 4, 5)],
    ['12:30 PM', utcSeconds(2026, 5, 2, 16, 30)],
    ['9:00 AM', utcSeconds(2026, 5, 2, 13, 0)],
  ])('renders the app clock label %s', (expected, recognizedAt) => {
    // Act
    const label = clockLabelOf(recognizedAt);

    // Assert
    expect(label).toBe(expected);
  });

  it('renders the clock of the time zone it is given', () => {
    // Act
    const label = clockLabelOf(TUE_4_18_PM, 'America/Los_Angeles');

    // Assert
    expect(label).toBe('1:18 PM');
  });
});

describe('durationMinutesOf', () => {
  it.each([
    ['43 min 58 sec', 44],
    ['12 min 29 sec', 12],
    ['2 hr 20 min', 140],
    ['1 hr 2 min', 62],
    ['1 hr', 60],
    ['7 min', 7],
    ['30 sec', 1],
    ['0 sec', 0],
  ])('reads "%s" as %i whole minutes, seconds rounded half up', (text, expected) => {
    // Act
    const minutes = durationMinutesOf(text);

    // Assert
    expect(minutes).toBe(expected);
  });

  it.each([['--'], ['1 h']])('refuses "%s", naming the text', (text) => {
    // Act + Assert
    expect(() => durationMinutesOf(text)).toThrow(text);
  });
});

describe('milesOf', () => {
  it.each([
    ['14.38 mi', 14.38],
    ['0.8 mi', 0.8],
    ['---', 0],
  ])('reads "%s" as %d miles', (text, expected) => {
    // Act
    const miles = milesOf(text);

    // Assert
    expect(miles).toBe(expected);
  });

  it.each([['14,38 mi'], ['5 km']])('refuses "%s", naming the text', (text) => {
    // Act + Assert
    expect(() => milesOf(text)).toThrow(text);
  });
});

describe('normalizeAddress', () => {
  it.each([
    [
      'collapses inner whitespace and trims',
      '  12-34   Example Ave,  Queens ',
      '12-34 Example Ave, Queens',
    ],
    [
      'maps a trailing ", USA" to ", US"',
      'Sample St, Queens, NY, USA',
      'Sample St, Queens, NY, US',
    ],
    [
      'maps a trailing ", EE. UU." to ", US"',
      'Sample St, Queens, NY, EE. UU.',
      'Sample St, Queens, NY, US',
    ],
    [
      'keeps a USA that is not the trailing country',
      'USA Pizza (1 Demo Ct)',
      'USA Pizza (1 Demo Ct)',
    ],
    ['keeps an already-short ", US"', 'Sample St, Queens, NY, US', 'Sample St, Queens, NY, US'],
    ['keeps the app\'s "Unknown"', 'Unknown', 'Unknown'],
  ])('%s', (_rule, text, expected) => {
    // Act
    const normalized = normalizeAddress(text);

    // Assert
    expect(normalized).toBe(expected);
  });
});

describe('normalizeWeek - runs', () => {
  it('reads a two-leg CT: card money, 2 trips, 6 points, the feed clock and addresses', () => {
    // Act
    const week = normalizeWeek(weekOf(twoLeg));

    // Assert
    expect(week).toStrictEqual({
      runs: [
        {
          earningsDate: '2026-06-02',
          startTime: '7:13 PM',
          merchant: 'Noodle Shop (78 Placeholder Blvd)',
          type: 'EATS Delivery',
          durationMin: 62,
          miles: 6.12,
          totalCents: 2240,
          tipCents: 325,
          tollCents: 0,
          status: 'completed',
          dropoffArea: '90 Fictional Rd, Queens, NY 11104, US',
          runUuid: UUID.twoLeg,
          tripsInRun: 2,
          points: 6,
          otherEarningsCents: 0,
        },
      ],
      otherEarnings: [],
      notes: [],
    });
  });

  it('counts a plain completed trip (0 legs reported) as 1 trip, with no tip and no points', () => {
    // Act
    const run = onlyRun(normalizeWeek(weekOf(plainTrip)));

    // Assert
    expect(run).toMatchObject({
      type: 'Shop and pay',
      durationMin: 37,
      miles: 4.34,
      totalCents: 1801,
      tipCents: 0,
      tollCents: 0,
      status: 'completed',
      tripsInRun: 1,
      points: 0,
    });
  });

  it('reads "1 point earned" as 1 point', () => {
    // Arrange
    const onePoint = card({
      cards: [
        summaryCard({ points: 1 }),
        breakdownCard([line('Fare', '$18.01'), line('Your earnings', '$18.01')]),
      ],
    });

    // Act
    const run = onlyRun(normalizeWeek(weekOf({ activity: activity(), card: onePoint })));

    // Assert
    expect(run.points).toBe(1);
  });

  it('reads a toll nested under Fare into tollCents, still inside the total', () => {
    // Arrange - $11.93 = $4.47 pay + $7.46 toll payback.
    const tollRun: Pulled = {
      activity: activity({ formattedTotal: '$11.93' }),
      card: card({
        cards: [
          summaryCard(),
          breakdownCard([
            line('Fare', '$11.93', [line('Base', '$4.47'), line('Tolls', '$7.46')]),
            line('Your earnings', '$11.93'),
          ]),
        ],
        metadata: { formattedTotal: '$11.93' },
      }),
    };

    // Act
    const run = onlyRun(normalizeWeek(weekOf(tollRun)));

    // Assert
    expect(run).toMatchObject({ totalCents: 1193, tollCents: 746, tipCents: 0 });
  });

  it('normalizes whitespace and the trailing "USA" on merchant and dropoff area', () => {
    // Arrange
    const messy: Pulled = {
      activity: activity({
        tripMetaData: tripMeta({
          pickupAddress: 'Taco   Spot  (12-34 Example Ave) ',
          dropOffAddress: ' Sample St,  Queens, NY, USA',
        }),
      }),
      card: card(),
    };

    // Act
    const run = onlyRun(normalizeWeek(weekOf(messy)));

    // Assert
    expect(run.merchant).toBe('Taco Spot (12-34 Example Ave)');
    expect(run.dropoffArea).toBe('Sample St, Queens, NY, US');
  });

  it('reads the addresses off the card when the feed row has no trip metadata', () => {
    // Arrange - a cancel, so the missing duration text cannot matter.
    const noMeta: Pulled = {
      activity: activity({
        uuid: UUID.driverCancel,
        formattedTotal: '$0.00',
        status: 'DRIVER_CANCELED',
        tripMetaData: null,
      }),
      card: card({
        cards: [
          summaryCard({
            pickup: ' Burrito  Bar (9 Demo Ct)',
            dropoff: 'Sample St, Queens, NY, USA',
          }),
        ],
        metadata: { statusType: 'DRIVER_CANCELED', uuid: UUID.driverCancel },
      }),
    };

    // Act
    const run = onlyRun(normalizeWeek(weekOf(noMeta)));

    // Assert
    expect(run.merchant).toBe('Burrito Bar (9 Demo Ct)');
    expect(run.dropoffArea).toBe('Sample St, Queens, NY, US');
  });
});

describe('normalizeWeek - cancels and the feed fallback', () => {
  it('reads a driver cancel from the feed: its fee, 0 minutes, 0 miles, 0 trips, and a note', () => {
    // Act
    const week = normalizeWeek(weekOf(driverCancel));

    // Assert
    expect(onlyRun(week)).toMatchObject({
      earningsDate: '2026-06-02',
      startTime: '8:16 PM',
      status: 'driver_canceled',
      totalCents: 400,
      tipCents: 0,
      tollCents: 0,
      durationMin: 0,
      miles: 0,
      tripsInRun: 0,
      points: 0,
      dropoffArea: 'Unknown',
    });
    expect(week.notes).toHaveLength(1);
    expect(week.notes[0]).toContain(UUID.driverCancel);
    expect(week.notes[0]).toMatch(/feed/i);
  });

  it('reads a CANCELED row as a paid customer cancel carrying its fee', () => {
    // Arrange
    const customerCancel: Pulled = {
      activity: activity({
        uuid: UUID.customerCancel,
        formattedTotal: '$5.00',
        status: 'CANCELED',
        tripMetaData: tripMeta({ formattedDuration: '12 min 3 sec', formattedDistance: '1.20 mi' }),
      }),
      card: card({
        cards: [summaryCard()],
        metadata: { statusType: 'CANCELED', uuid: UUID.customerCancel },
      }),
    };

    // Act
    const run = onlyRun(normalizeWeek(weekOf(customerCancel)));

    // Assert
    expect(run).toMatchObject({
      status: 'customer_canceled_paid',
      totalCents: 500,
      tipCents: 0,
      durationMin: 0,
      miles: 0,
      tripsInRun: 0,
    });
  });

  it('reads an UNFULFILLED row as unfulfilled at $0, whatever its duration and distance text says', () => {
    // Act
    const run = onlyRun(normalizeWeek(weekOf(unfulfilled)));

    // Assert
    expect(run).toMatchObject({
      status: 'unfulfilled',
      totalCents: 0,
      tipCents: 0,
      durationMin: 0,
      miles: 0,
      tripsInRun: 0,
      dropoffArea: 'Sample St, Queens, NY, US',
    });
  });

  it('refuses a COMPLETED run whose card has no breakdown card: the settled money is missing, never zero', () => {
    // Arrange
    const summaryOnly: Pulled = {
      activity: activity({ breakdownDetails: { formattedTip: '$2.00', formattedSurge: null } }),
      card: card({ cards: [summaryCard()] }),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(summaryOnly)));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
    expect(refusal.message).toContain('TripBreakdownCardV2');
  });

  it('refuses a COMPLETED run whose feed row has no trip metadata: duration and miles are missing, never zero', () => {
    // Arrange
    const noMeta: Pulled = { activity: activity({ tripMetaData: null }), card: card() };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(noMeta)));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
    expect(refusal.message).toMatch(/trip metadata/);
  });
});

describe('normalizeWeek - other activity types', () => {
  it('turns a MISC row into an other-earning on its earnings day, with no card needed', () => {
    // Arrange - Wed 2:00 AM EDT, so it belongs to Tue Jun 2.
    const guarantee = nonRun(
      'MISC',
      UUID.misc,
      'Earnings Guarantee',
      '$28.87',
      utcSeconds(2026, 5, 3, 6, 0),
    );

    // Act
    const week = normalizeWeek(weekOf({ activity: guarantee }));

    // Assert
    expect(week).toStrictEqual({
      runs: [],
      otherEarnings: [
        { date: '2026-06-02', label: 'Earnings Guarantee', amountCents: 2887, uuid: UUID.misc },
      ],
      notes: [],
    });
  });

  it('drops a $0.00 QUEST row silently', () => {
    // Arrange
    const quest = nonRun('QUEST', UUID.quest, 'Quest', '$0.00', TUE_4_18_PM);

    // Act
    const week = normalizeWeek(weekOf({ activity: quest }));

    // Assert
    expect(week).toStrictEqual({ runs: [], otherEarnings: [], notes: [] });
  });

  it('lands a paid Quest once: the MISC payout row is the money, the QUEST row its marker, named in a note', () => {
    // Arrange - the feed serves both rows for one $15.00 Quest, minutes apart.
    const marker = nonRun('QUEST', UUID.quest, '25 Trip Quest', '$15.00', TUE_4_18_PM);
    const payout = nonRun(
      'MISC',
      UUID.misc,
      'Quest',
      '$15.00',
      TUE_4_18_PM + QUEST_PAYOUT_DELAY_SEC,
    );

    // Act
    const week = normalizeWeek(weekOf({ activity: marker }, { activity: payout }));

    // Assert
    expect(week.runs).toStrictEqual([]);
    expect(week.otherEarnings).toStrictEqual([
      { date: '2026-06-02', label: 'Quest', amountCents: 1500, uuid: UUID.misc },
    ]);
    expect(week.notes).toHaveLength(1);
    expect(week.notes[0]).toContain(UUID.quest);
    expect(week.notes[0]).toContain('$15.00');
    expect(week.notes[0]).toContain('not counted');
  });

  it('never turns a QUEST row into money by itself: with no payout row the week carries none, and the note says so', () => {
    // Arrange
    const marker = nonRun('QUEST', UUID.quest, '25 Trip Quest', '$5.00', TUE_4_18_PM);

    // Act
    const week = normalizeWeek(weekOf({ activity: marker }));

    // Assert - the statement gate, not this rule, refuses a week that is short.
    expect(week.otherEarnings).toStrictEqual([]);
    expect(week.notes).toHaveLength(1);
    expect(week.notes[0]).toContain(UUID.quest);
    expect(week.notes[0]).toContain('$5.00');
  });
});

describe('normalizeWeek - duplicates and refusals', () => {
  it('drops an exact repeat of a feed row (pages overlap)', () => {
    // Arrange
    const input = {
      activities: [plainTrip.activity, plainTrip.activity],
      cards: new Map([[UUID.plain, card()]]),
    };

    // Act
    const week = normalizeWeek(input);

    // Assert
    expect(week.runs.map((run) => run.runUuid)).toStrictEqual([UUID.plain]);
  });

  it('refuses a repeat whose total differs, naming the uuid and both amounts', () => {
    // Arrange
    const input = {
      activities: [plainTrip.activity, activity({ formattedTotal: '$19.01' })],
      cards: new Map([[UUID.plain, card()]]),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(input));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
    expect(refusal.message).toContain('18.01');
    expect(refusal.message).toContain('19.01');
  });

  it("takes the money from the trip card when the feed row disagrees with it, keeps the row's duration and distance, and says so in a note", () => {
    // Arrange - a tip added after the row was written: the row still says
    // $18.01, the card of the same run says $20.51 with a $2.50 tip. His call
    // of 2026-11-27: the card wins, and the statement still decides the week.
    // All of the card's money is taken: its adjustment and its toll too.
    const lateTip: Pulled = {
      activity: activity(),
      card: card({
        cards: [
          summaryCard(),
          breakdownCard([
            line('Fare', '$17.54', [line('Base', '$17.54')]),
            line('Other earnings', '$0.47', [line('Delivery Adjustment', '$0.47')]),
            line('Tip', '$2.50'),
            line('Your earnings', '$20.51'),
            line('Refunds', '$3.00', [line('Toll', '$3.00')]),
            line('Trip balance', '$23.51'),
          ]),
        ],
        metadata: { formattedTotal: '$20.51' },
      }),
    };

    // Act
    const week = normalizeWeek(weekOf(lateTip));

    // Assert
    expect(onlyRun(week)).toMatchObject({
      totalCents: 2051,
      tipCents: 250,
      tollCents: 300,
      otherEarningsCents: 47,
      durationMin: 37,
      miles: 4.34,
    });
    expect(week.notes).toStrictEqual([
      `${UUID.plain}: the feed row says $18.01 but the trip card's "Your earnings" says $20.51 - the trip card's money was used, the row's duration and distance kept`,
    ]);
  });

  it('refuses to take the money of a trip card that does not agree with itself: its own total must be its "Your earnings"', () => {
    // Arrange - the row says $18.01, the breakdown $20.51, the card's own
    // total still $18.01: nothing on the card backs the breakdown.
    const splitCard: Pulled = {
      activity: activity(),
      card: card({
        cards: [
          summaryCard(),
          breakdownCard([
            line('Fare', '$18.01', [line('Base', '$18.01')]),
            line('Tip', '$2.50'),
            line('Your earnings', '$20.51'),
          ]),
        ],
      }),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(splitCard)));

    // Assert
    expect(refusal.message).toBe(
      `${UUID.plain}: the feed row says $18.01 and the trip card's "Your earnings" says $20.51, but the card's own total says $18.01 - a card that does not agree with itself is not taken over its row`,
    );
  });

  it('refuses a run whose figures the store cannot hold, naming the run: a cancel whose trip card carries a tip', () => {
    // Arrange
    const tippedCancel: Pulled = {
      activity: activity({ status: 'CANCELED' }),
      card: card({
        cards: [
          summaryCard(),
          breakdownCard([
            line('Fare', '$18.01', [line('Base', '$18.01')]),
            line('Tip', '$1.00'),
            line('Your earnings', '$19.01'),
          ]),
        ],
        metadata: { formattedTotal: '$19.01' },
      }),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(tippedCancel)));

    // Assert
    expect(refusal.name).toBe('NormalizeError');
    expect(refusal.message).toBe(
      `${UUID.plain}: the run's figures cannot be stored - canceled runs carry no tip`,
    );
  });

  it('takes the whole run from the card when the run took on more orders after its feed row: money, duration and distance, named in a note', () => {
    // Arrange - the row still shows the first order ($18.01 over 36 min, 4.34 mi);
    // the card of the same run counts all three.
    const grown: Pulled = {
      activity: activity(),
      card: card({
        cards: [
          summaryCard({ duration: '58 min 12 sec', distance: '7.90 mi' }),
          breakdownCard([
            line('Fare', '$30.00', [line('Base', '$30.00')]),
            line('Tip', '$12.50'),
            line('Your earnings', '$42.50'),
          ]),
        ],
        metadata: { tripLegCount: 3, formattedTotal: '$42.50' },
      }),
    };

    // Act
    const week = normalizeWeek(weekOf(grown));

    // Assert
    const run = onlyRun(week);
    expect(run.totalCents).toBe(4250);
    expect(run.tipCents).toBe(1250);
    expect(run.durationMin).toBe(58);
    expect(run.miles).toBe(7.9);
    expect(run.tripsInRun).toBe(3);
    expect(week.notes).toHaveLength(1);
    expect(week.notes[0]).toContain(UUID.plain);
    expect(week.notes[0]).toContain('$18.01');
    expect(week.notes[0]).toContain('$42.50');
    expect(week.notes[0]).toContain('3 orders');
  });

  /** A bundled card saying $42.50 where the row says $18.01 over 36 min 40 sec, 4.34 mi. */
  function biggerBundledCard(summary: JsonObject): TripCard {
    return card({
      cards: [summary, breakdownCard([line('Fare', '$42.50'), line('Your earnings', '$42.50')])],
      metadata: { tripLegCount: 3, formattedTotal: '$42.50' },
    });
  }

  const LONGER = { duration: '58 min 12 sec', distance: '7.90 mi' };
  const ROW_EFFORT = { durationMin: 37, miles: 4.34 };

  // The card's duration and distance replace the row's only when every sign
  // of a grown run agrees; they have no gate behind them. Its money always
  // wins, because the statement holds the week's money to the cent.
  it.each<[string, Pulled, { totalCents: number; durationMin: number; miles: number }]>([
    [
      'a one-order run whose card is longer (nothing was added to it)',
      {
        activity: activity(),
        card: card({
          cards: [
            summaryCard(LONGER),
            breakdownCard([line('Fare', '$42.50'), line('Your earnings', '$42.50')]),
          ],
          metadata: { formattedTotal: '$42.50' },
        }),
      },
      { totalCents: 4250, ...ROW_EFFORT },
    ],
    [
      'a bundled run whose card says more money over the same duration',
      { activity: activity(), card: biggerBundledCard(summaryCard()) },
      { totalCents: 4250, ...ROW_EFFORT },
    ],
    [
      'a bundled run whose card says less money over a longer duration',
      {
        activity: activity(),
        card: card({
          cards: [
            summaryCard(LONGER),
            breakdownCard([line('Fare', '$9.00'), line('Your earnings', '$9.00')]),
          ],
          metadata: { tripLegCount: 3, formattedTotal: '$9.00' },
        }),
      },
      { totalCents: 900, ...ROW_EFFORT },
    ],
    [
      'a bundled run whose card is longer by the clock but not by the road',
      {
        activity: activity(),
        card: biggerBundledCard(summaryCard({ ...LONGER, distance: '4.34 mi' })),
      },
      { totalCents: 4250, ...ROW_EFFORT },
    ],
    [
      'a bundled run whose bigger card prints no distance',
      {
        activity: activity(),
        card: biggerBundledCard(summaryCard({ ...LONGER, distance: '---' })),
      },
      { totalCents: 4250, ...ROW_EFFORT },
    ],
    [
      'a bundled run whose bigger card prints no Duration and Distance at all',
      {
        activity: activity(),
        card: biggerBundledCard({ type: 'TripSummaryCard', components: [] }),
      },
      { totalCents: 4250, ...ROW_EFFORT },
    ],
    [
      'a cancel whose bundled card says more money (only a completed run can grow)',
      {
        activity: activity({ status: 'CANCELED' }),
        card: biggerBundledCard(summaryCard(LONGER)),
      },
      { totalCents: 4250, durationMin: 0, miles: 0 },
    ],
  ])(
    "takes the card's money and keeps the row's duration and distance for %s",
    (_name, pulled, expected) => {
      // Act
      const week = normalizeWeek(weekOf(pulled));

      // Assert
      expect(onlyRun(week)).toMatchObject(expected);
      expect(week.notes).toHaveLength(1);
      expect(week.notes[0]).toContain("the trip card's money was used");
      // A cancel has no duration or distance to keep; the note does not claim it.
      expect(week.notes[0]?.endsWith("the row's duration and distance kept")).toBe(
        expected.durationMin > 0,
      );
    },
  );

  it('refuses a bigger bundled card that prints Duration twice, naming the uuid: never the first of two', () => {
    // Arrange
    const twice: Pulled = {
      activity: activity(),
      card: biggerBundledCard({
        type: 'TripSummaryCard',
        components: [
          {
            type: 'statTable',
            statTable: {
              stats: [
                { label: 'Duration', value: '40 min 0 sec' },
                { label: 'Duration', value: '58 min 12 sec' },
                { label: 'Distance', value: '7.90 mi' },
              ],
            },
          },
        ],
      }),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(twice)));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
    expect(refusal.message).toContain('Duration');
    expect(refusal.message).toContain('2');
  });

  it('measures "longer" in seconds: a card 10 seconds longer is a grown run even where the minutes round alike', () => {
    // Arrange - 36 min 40 sec on the row, 36 min 50 sec on the card: both 37 min.
    const barely: Pulled = {
      activity: activity(),
      card: biggerBundledCard(summaryCard({ duration: '36 min 50 sec', distance: '4.90 mi' })),
    };

    // Act
    const run = onlyRun(normalizeWeek(weekOf(barely)));

    // Assert
    expect(run.totalCents).toBe(4250);
    expect(run.durationMin).toBe(37);
    expect(run.miles).toBe(4.9);
  });

  it('refuses a TRIP row whose card was not pulled, naming the uuid', () => {
    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf({ activity: activity() })));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
  });

  it('refuses a TRIP row with no status, naming the uuid', () => {
    // Arrange
    const statusless: Pulled = { activity: activity({ status: null }), card: card() };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(statusless)));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
  });

  it('refuses a run with neither trip metadata nor card addresses, naming the uuid', () => {
    // Arrange
    const addressless: Pulled = {
      activity: activity({
        uuid: UUID.driverCancel,
        formattedTotal: '$0.00',
        status: 'DRIVER_CANCELED',
        tripMetaData: null,
      }),
      card: card({
        cards: [
          {
            type: 'TripSummaryCard',
            components: [{ type: 'heroV2', heroV2: { title: '$0.00' } }],
          },
        ],
        metadata: { statusType: 'DRIVER_CANCELED', uuid: UUID.driverCancel },
      }),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(addressless)));

    // Assert
    expect(refusal.message).toContain(UUID.driverCancel);
  });
});

describe('normalizeWeek - the breakdown card', () => {
  /** One completed trip whose earnings card prints `items`. */
  function tripWith(total: string, items: JsonObject[]): Pulled {
    return {
      activity: activity({ formattedTotal: total }),
      card: card({
        cards: [summaryCard(), breakdownCard(items)],
        metadata: { formattedTotal: total },
      }),
    };
  }

  it('reads a toll paid back beside the pay (under Refunds, after Your earnings), however large: the pay is Your earnings alone', () => {
    // Arrange - the card as the site prints a toll it pays back.
    const tollBesidePay = tripWith('$18.40', [
      line('Fare', '$18.40', [line('Base', '$18.40')]),
      line('Your earnings', '$18.40'),
      line('Refunds', '$27.15', [line('Toll', '$27.15')]),
      line('Trip balance', '$45.55'),
    ]);

    // Act
    const run = onlyRun(normalizeWeek(weekOf(tollBesidePay)));

    // Assert
    expect(run).toMatchObject({ totalCents: 1840, tollCents: 2715, tipCents: 0 });
  });

  it('still refuses a toll printed inside the pay that does not fit in it', () => {
    // Arrange - a toll under Fare is part of Your earnings, so it cannot exceed it.
    const tollInsidePay = tripWith('$11.93', [
      line('Fare', '$11.93', [line('Base', '$4.47'), line('Tolls', '$12.46')]),
      line('Your earnings', '$11.93'),
    ]);

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(tollInsidePay)));

    // Assert
    expect(refusal.message).toBe(
      `${UUID.plain}: the trip card prints a toll of $12.46 inside "Your earnings" of $11.93 - a toll inside the pay cannot exceed it`,
    );
  });

  it('refuses a toll inside the pay that fits alone and not beside the tip, naming both', () => {
    // Arrange
    const tollAndTip = tripWith('$10.00', [
      line('Fare', '$4.00', [line('Base', '$4.00'), line('Tolls', '$6.00')]),
      line('Tip', '$6.00'),
      line('Your earnings', '$10.00'),
    ]);

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(tollAndTip)));

    // Assert
    expect(refusal.message).toBe(
      `${UUID.plain}: the trip card prints a toll of $6.00 and a tip of $6.00 inside "Your earnings" of $10.00 - together they cannot exceed it`,
    );
  });

  it('holds a toll beside the pay to the card\'s own sum: "Trip balance" must be "Your earnings" plus "Refunds", and must be printed', () => {
    // Arrange
    const beside = (balance: JsonObject[]): Pulled =>
      tripWith('$18.40', [
        line('Fare', '$18.40', [line('Base', '$18.40')]),
        line('Your earnings', '$18.40'),
        line('Refunds', '$27.15', [line('Toll', '$27.15')]),
        ...balance,
      ]);

    // Act
    const wrongSum = refusalOf(() =>
      normalizeWeek(weekOf(beside([line('Trip balance', '$44.55')]))),
    );
    const noBalance = refusalOf(() => normalizeWeek(weekOf(beside([]))));

    // Assert
    expect(wrongSum.message).toBe(
      `${UUID.plain}: the trip card's "Trip balance" of $44.55 is not its "Your earnings" of $18.40 plus its "Refunds" of $27.15`,
    );
    expect(noBalance.message).toBe(
      `${UUID.plain}: the trip card prints "Refunds" of $27.15 with no "Trip balance" to hold them to`,
    );
  });

  it("reads the card's Other earnings line as the run's other earnings, so the rest of its pay that is not a tip is fare", () => {
    // Arrange - Fare $6.00, a Delivery Adjustment of $0.47, Tip $3.00:
    // Your earnings $9.47.
    const adjusted = tripWith('$9.47', [
      line('Fare', '$6.00', [line('Base', '$6.00')]),
      line('Other earnings', '$0.47', [line('Delivery Adjustment', '$0.47')]),
      line('Tip', '$3.00'),
      line('Your earnings', '$9.47'),
    ]);

    // Act
    const run = onlyRun(normalizeWeek(weekOf(adjusted)));

    // Assert
    expect(run).toMatchObject({ totalCents: 947, tipCents: 300, otherEarningsCents: 47 });
    expect(onlyRun(normalizeWeek(weekOf(plainTrip))).otherEarningsCents).toBe(0);
  });

  it('refuses Other earnings on a card that leave no room for them beside the tip', () => {
    // Arrange
    const tooMuch = tripWith('$9.47', [
      line('Other earnings', '$6.00'),
      line('Tip', '$4.00'),
      line('Your earnings', '$9.47'),
    ]);

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(tooMuch)));

    // Assert
    expect(refusal.message).toBe(
      `${UUID.plain}: the trip card prints other earnings of $6.00 and a tip of $4.00, more than its "Your earnings" of $9.47`,
    );
  });

  it('reads a toll printed at the top level of the breakdown', () => {
    // Arrange
    const tollRun: Pulled = {
      activity: activity({ formattedTotal: '$11.93' }),
      card: card({
        cards: [
          summaryCard(),
          breakdownCard([
            line('Fare', '$4.47', [line('Base', '$4.47')]),
            line('Toll', '$7.46'),
            line('Your earnings', '$11.93'),
          ]),
        ],
        metadata: { formattedTotal: '$11.93' },
      }),
    };

    // Act
    const run = onlyRun(normalizeWeek(weekOf(tollRun)));

    // Assert
    expect(run).toMatchObject({ totalCents: 1193, tollCents: 746 });
  });

  it('refuses a breakdown with no "Your earnings" line, naming the uuid and the count', () => {
    // Arrange
    const noTotal: Pulled = {
      activity: activity(),
      card: card({ cards: [summaryCard(), breakdownCard([line('Fare', '$18.01')])] }),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(noTotal)));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
    expect(refusal.message).toContain('"Your earnings" 0 times');
  });

  it('refuses a breakdown printing "Your earnings" twice', () => {
    // Arrange
    const twoTotals: Pulled = {
      activity: activity(),
      card: card({
        cards: [
          summaryCard(),
          breakdownCard([
            line('Fare', '$18.01'),
            line('Your earnings', '$18.01'),
            line('Your earnings', '$18.01'),
          ]),
        ],
      }),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(weekOf(twoTotals)));

    // Assert
    expect(refusal.message).toContain('"Your earnings" 2 times');
  });

  it('refuses a card filed under a row whose uuid it does not carry', () => {
    // Arrange - the cancel's card stored under the plain trip's uuid.
    const swapped = {
      activities: [plainTrip.activity],
      cards: new Map([[UUID.plain, card({ metadata: { uuid: UUID.driverCancel } })]]),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(swapped));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
    expect(refusal.message).toContain(UUID.driverCancel);
  });

  it('refuses a repeat whose status changed between pages', () => {
    // Arrange
    const input = {
      activities: [plainTrip.activity, activity({ status: 'DRIVER_CANCELED' })],
      cards: new Map([[UUID.plain, card()]]),
    };

    // Act
    const refusal = refusalOf(() => normalizeWeek(input));

    // Assert
    expect(refusal.message).toContain(UUID.plain);
    expect(refusal.message).toContain('DRIVER_CANCELED');
  });
});

describe('normalizeWeek - ordering and the mixed week', () => {
  it('sorts by earnings day, then the 4 AM day clock: 3:30 AM after 11:30 PM, 4:10 AM first', () => {
    // Arrange - fed out of order; every row a plain completed trip.
    const at = (uuid: string, recognizedAt: number): Pulled => ({
      activity: activity({ uuid, recognizedAt }),
      card: card({ metadata: { uuid } }),
    });
    const input = weekOf(
      at('a0000000-0000-4000-8000-000000000001', utcSeconds(2026, 5, 6, 7, 30)), // Sat 3:30 AM EDT
      at('a0000000-0000-4000-8000-000000000002', utcSeconds(2026, 5, 7, 1, 0)), // Sat 9:00 PM EDT
      at('a0000000-0000-4000-8000-000000000003', utcSeconds(2026, 5, 6, 3, 30)), // Fri 11:30 PM EDT
      at('a0000000-0000-4000-8000-000000000004', utcSeconds(2026, 5, 6, 8, 10)), // Sat 4:10 AM EDT
      at('a0000000-0000-4000-8000-000000000005', utcSeconds(2026, 5, 5, 21, 0)), // Fri 5:00 PM EDT
    );

    // Act
    const week = normalizeWeek(input);

    // Assert
    expect(week.runs.map((run) => [run.earningsDate, run.startTime])).toStrictEqual([
      ['2026-06-05', '5:00 PM'],
      ['2026-06-05', '11:30 PM'],
      ['2026-06-05', '3:30 AM'],
      ['2026-06-06', '4:10 AM'],
      ['2026-06-06', '9:00 PM'],
    ]);
  });

  it('normalizes a mixed week into store-valid runs and dated other earnings, both sorted', () => {
    // Arrange - a late Thursday adjustment fed before Tuesday's guarantee,
    // a $0 quest, and a page-overlap repeat of the plain trip.
    const input = weekOf(
      unfulfilled,
      { activity: nonRun('MISC', UUID.misc, 'Adjustment', '$5.00', utcSeconds(2026, 5, 4, 22, 0)) },
      driverCancel,
      twoLeg,
      { activity: nonRun('QUEST', UUID.quest, 'Quest', '$0.00', TUE_4_18_PM) },
      plainTrip,
      {
        activity: nonRun(
          'MISC',
          '5f607182-6666-4777-8888-000000000002',
          'Earnings Guarantee',
          '$28.87',
          utcSeconds(2026, 5, 3, 6, 0),
        ),
      },
      { activity: plainTrip.activity },
    );

    // Act
    const week = normalizeWeek(input);

    // Assert
    expect(week.runs.map((run) => [run.startTime, run.runUuid])).toStrictEqual([
      ['4:18 PM', UUID.plain],
      ['7:13 PM', UUID.twoLeg],
      ['8:16 PM', UUID.driverCancel],
      ['9:05 PM', UUID.unfulfilled],
    ]);
    expect(week.otherEarnings).toStrictEqual([
      {
        date: '2026-06-02',
        label: 'Earnings Guarantee',
        amountCents: 2887,
        uuid: '5f607182-6666-4777-8888-000000000002',
      },
      { date: '2026-06-04', label: 'Adjustment', amountCents: 500, uuid: UUID.misc },
    ]);
    expect(week.notes).toHaveLength(2);
  });
});
