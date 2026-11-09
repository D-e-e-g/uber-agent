import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import { buildDataset } from '../../src/agent/dataset.js';
import {
  glossaryTextOf,
  LATE_START_COLUMN,
  LIKE_LENGTH_MINUTES,
  LATE_START_HOUR,
  MEANING_ENTRIES,
  MEANING_VIEWS,
  PER_HOUR_ROUTES,
  perHourRoutesTextOf,
  TIME_OF_DAY_BANDS,
  TIME_OF_DAY_SQL,
  TWO_CLOCKS_RULE,
} from '../../src/agent/meaning.js';
import { buildSystemPrompt } from '../../src/agent/prompts.js';
import {
  openQueryDb,
  type QueryDb,
  type QueryResult,
  type QueryRow,
} from '../../src/agent/queryDb.js';

// The meaning layer (diagnosis step 6): one declaration per idea, in his
// words, from which the database creates its views and the prompt its
// glossary, so "wait", "dead time", "per hour" and "dinner" mean one SQL
// each. Proven on the golden week (the offline fixture): the values below
// were read with raw SQL on golden-web before the views existed. His real
// snapshot is never read by a test.

let db: QueryDb;

beforeAll(async () => {
  db = openQueryDb(buildDataset([await loadGoldenSource()]));
});

afterAll(() => {
  db.close();
});

function rowsOf(result: QueryResult): readonly QueryRow[] {
  if (!result.ok) throw new Error(`query failed (${result.kind}): ${result.message}`);
  return result.rows;
}

function rowOf(sql: string): QueryRow {
  const rows = rowsOf(db.runQuery(sql));
  expect(rows).toHaveLength(1);
  return rows[0] ?? {};
}

describe('the views exist, read-only', () => {
  it('creates every declared view, in declaration order, as a view in sqlite_master', () => {
    const rows = rowsOf(db.runQuery("SELECT name FROM sqlite_master WHERE type = 'view'"));

    expect(rows.map((row) => row.name)).toStrictEqual(MEANING_VIEWS.map((view) => view.name));
    expect(MEANING_VIEWS.map((view) => view.name)).toStrictEqual([
      'trips',
      'waits',
      'day_rates',
      'day_shape',
    ]);
  });

  it.each(MEANING_VIEWS.map((view) => [view.name, view] as const))(
    'every column %s declares exists in the view, beside the base columns',
    (_, view) => {
      const result = db.runQuery(`SELECT * FROM ${view.name} LIMIT 1`);

      expect(result.ok).toBe(true);
      const columns = result.ok ? result.columns : [];
      for (const [column] of view.columns) expect(columns).toContain(column);
    },
  );

  it("a SELECT on a view passes the allow-list; the model's own CREATE VIEW and DROP VIEW are refused", () => {
    expect(db.runQuery('SELECT COUNT(*) AS n FROM trips').ok).toBe(true);
    expect(db.runQuery('CREATE VIEW mine AS SELECT 1 AS x')).toMatchObject({
      ok: false,
      kind: 'not-authorized',
    });
    expect(db.runQuery('DROP VIEW trips')).toMatchObject({ ok: false, kind: 'not-authorized' });
    expect(db.runQuery('SELECT COUNT(*) AS n FROM trips').ok).toBe(true);
  });

  it('opens over an empty dataset with empty views', () => {
    const empty = openQueryDb(buildDataset([]));

    for (const view of MEANING_VIEWS) {
      expect(rowsOf(empty.runQuery(`SELECT COUNT(*) AS n FROM ${view.name}`))).toStrictEqual([
        { n: 0 },
      ]);
    }
    empty.close();
  });
});

describe('trips and per_hr_on_trip over the golden week', () => {
  it('trips are the 48 completed golden runs that drove, at $29.28 for each hour on a trip', () => {
    const row = rowOf(
      'SELECT COUNT(*) AS n, ROUND(SUM(total_cents) * 60.0 / SUM(duration_min), 2) AS per_hr FROM trips',
    );

    expect(row).toStrictEqual({ n: 48, per_hr: 2927.9 });
  });

  it('by type: EATS Delivery $33.74 over 28 trips, Shop and pay $24.28 over 16', () => {
    const rows = rowsOf(
      db.runQuery(
        "SELECT type, COUNT(*) AS n, ROUND(SUM(total_cents) * 60.0 / SUM(duration_min), 2) AS per_hr FROM trips WHERE type IN ('EATS Delivery', 'Shop and pay') GROUP BY type ORDER BY n DESC",
      ),
    );

    expect(rows).toStrictEqual([
      { type: 'EATS Delivery', n: 28, per_hr: 3373.86 },
      { type: 'Shop and pay', n: 16, per_hr: 2427.87 },
    ]);
  });

  it('every golden-web dropoff zone is known: no trip ends in an unverified zone', () => {
    expect(
      rowOf("SELECT COUNT(*) AS n FROM trips WHERE zone_quality = 'unverified'"),
    ).toStrictEqual({ n: 0 });
  });

  it('a cancel is never a trip: no trip has a zero duration or a status but completed', () => {
    expect(
      rowOf("SELECT COUNT(*) AS n FROM trips WHERE duration_min <= 0 OR status != 'completed'"),
    ).toStrictEqual({ n: 0 });
  });
});

describe('time_of_day: his bands by start hour on the 4 AM day', () => {
  it('declares morning 4-10, lunch 11-13, afternoon 14-16, dinner 17-20, late 21-3', () => {
    expect(TIME_OF_DAY_BANDS).toStrictEqual([
      { name: 'morning', fromHour: 4, toHour: 10 },
      { name: 'lunch', fromHour: 11, toHour: 13 },
      { name: 'afternoon', fromHour: 14, toHour: 16 },
      { name: 'dinner', fromHour: 17, toHour: 20 },
      { name: 'late', fromHour: 21, toHour: 3 },
    ]);
  });

  it('labels all 24 clock hours, the small hours as late', () => {
    const rows = rowsOf(
      db.runQuery(
        `WITH RECURSIVE h(start_hour) AS (SELECT 0 UNION ALL SELECT start_hour + 1 FROM h WHERE start_hour < 23) SELECT start_hour, ${TIME_OF_DAY_SQL} AS band FROM h`,
      ),
    );
    const bandOf = Object.fromEntries(rows.map((row) => [row.start_hour, row.band]));

    expect(bandOf).toStrictEqual({
      0: 'late',
      1: 'late',
      2: 'late',
      3: 'late',
      4: 'morning',
      5: 'morning',
      6: 'morning',
      7: 'morning',
      8: 'morning',
      9: 'morning',
      10: 'morning',
      11: 'lunch',
      12: 'lunch',
      13: 'lunch',
      14: 'afternoon',
      15: 'afternoon',
      16: 'afternoon',
      17: 'dinner',
      18: 'dinner',
      19: 'dinner',
      20: 'dinner',
      21: 'late',
      22: 'late',
      23: 'late',
    });
  });

  it('splits the golden trips: late 25, dinner 15, afternoon 4, morning 2, lunch 2', () => {
    const rows = rowsOf(
      db.runQuery(
        'SELECT time_of_day, COUNT(*) AS n FROM trips GROUP BY time_of_day ORDER BY n DESC, time_of_day',
      ),
    );

    expect(rows).toStrictEqual([
      { time_of_day: 'late', n: 25 },
      { time_of_day: 'dinner', n: 15 },
      { time_of_day: 'afternoon', n: 4 },
      { time_of_day: 'lunch', n: 2 },
      { time_of_day: 'morning', n: 2 },
    ]);
  });
});

describe("day_rates: Uber's day summary with per hour online, promotions in and out", () => {
  it('6 golden days: $28.58 per hour online, $27.71 without the $35.23 of promotions, $1,150.88 in all', () => {
    const row = rowOf(
      'SELECT COUNT(*) AS n_days, ROUND(SUM(total_cents) * 60.0 / SUM(online_min), 2) AS per_hr_online, ROUND(SUM(total_cents - promotions_cents) * 60.0 / SUM(online_min), 2) AS no_promo, SUM(promotions_cents) AS promotions_cents, SUM(total_cents) AS total_cents FROM day_rates',
    );

    expect(row).toStrictEqual({
      n_days: 6,
      per_hr_online: 2858.15,
      no_promo: 2770.65,
      promotions_cents: 3523,
      total_cents: 115088,
    });
  });

  it("each day's own rate columns agree with the pooled formula on that day", () => {
    const rows = rowsOf(
      db.runQuery(
        'SELECT date FROM day_rates WHERE ROUND(per_hr_online, 6) != ROUND(total_cents * 60.0 / online_min, 6) OR ROUND(per_hr_online_no_promo, 6) != ROUND((total_cents - promotions_cents) * 60.0 / online_min, 6)',
      ),
    );

    expect(rows).toStrictEqual([]);
  });

  it("dead_min is a day's dead time: 183 minutes over the 6 days, median 28.5, from 12 to 52", () => {
    const row = rowOf(
      'SELECT SUM(dead_min) AS dead, median(dead_min) AS med, MIN(dead_min) AS mn, MAX(dead_min) AS mx FROM day_rates',
    );

    expect(row).toStrictEqual({ dead: 183, med: 28.5, mn: 12, mx: 52 });
  });

  it("waits_min is that day's between-trip waits summed, so the two clocks compare over every worked day: 199 wait minutes against 183 dead over all 6 golden days (his verdict on M5 of 2026-11-07)", () => {
    // Act
    const byDay = rowsOf(db.runQuery('SELECT date, waits_min FROM day_rates ORDER BY date'));
    const totals = rowOf(
      'SELECT COUNT(*) AS n_days, SUM(waits_min) AS waits, SUM(dead_min) AS dead FROM day_rates',
    );

    // Assert: each day's waits_min is the waits view summed for that day; the totals are the whole
    expect(byDay.map((row) => row.waits_min)).toStrictEqual([0, 54, 9, 17, 84, 35]);
    expect(totals).toStrictEqual({ n_days: 6, waits: 199, dead: 183 });
    expect(rowOf('SELECT SUM(wait_min) AS waits FROM waits')).toStrictEqual({ waits: 199 });
  });

  it('a worked day with no wait row (one trip, so nothing to wait for) keeps its row with waits_min 0: never dropped from the comparison', async () => {
    // Arrange: the golden week with 2026-06-02 cut to its first completed run
    const golden = await loadGoldenSource();
    const oneTripDay = '2026-06-02';
    const firstRun = golden.store.runs.find(
      (run) => run.earningsDate === oneTripDay && run.status === 'completed',
    );
    const runs = golden.store.runs.filter(
      (run) => run.earningsDate !== oneTripDay || run === firstRun,
    );
    const trimmed = openQueryDb(buildDataset([{ ...golden, store: { ...golden.store, runs } }]));

    try {
      // Act
      const result = trimmed.runQuery(
        `SELECT waits_min, dead_min, (SELECT COUNT(*) FROM trips WHERE earnings_date = '${oneTripDay}') AS n_trips, (SELECT COUNT(*) FROM waits WHERE earnings_date = '${oneTripDay}') AS n_waits FROM day_rates WHERE date = '${oneTripDay}'`,
      );

      // Assert: the day summary still carries its 25 dead minutes; the trip list has one trip and no wait
      expect(rowsOf(result)).toStrictEqual([
        { waits_min: 0, dead_min: 25, n_trips: 1, n_waits: 0 },
      ]);
    } finally {
      trimmed.close();
    }
  });
});

describe('waits: the wait after a trip, by the wait rule', () => {
  it('38 golden waits, median 0.5 minutes, average 5.2, never negative', () => {
    const row = rowOf(
      'SELECT COUNT(*) AS n, median(wait_min) AS med, ROUND(AVG(wait_min), 1) AS avg, MIN(wait_min) AS mn FROM waits',
    );

    expect(row).toStrictEqual({ n: 38, med: 0.5, avg: 5.2, mn: 0 });
  });

  it("left out, counted from trips: the 6 days' last trips and the 4 breaks over 60 minutes", () => {
    const row = rowOf(
      'SELECT SUM(gap_to_next_min IS NULL) AS last_trips, SUM(gap_to_next_min > 60) AS breaks FROM trips',
    );

    expect(row).toStrictEqual({ last_trips: 6, breaks: 4 });
    expect(rowOf('SELECT COUNT(*) AS n FROM trips')).toStrictEqual({ n: 48 });
  });

  it('carries every trips column (zone, quality, type, band, miles, pay) plus wait_min, so a wait slices without a join', () => {
    const result = db.runQuery('SELECT * FROM waits LIMIT 1');
    const trips = db.runQuery('SELECT * FROM trips LIMIT 1');

    expect(result.ok ? result.columns : []).toStrictEqual([
      ...(trips.ok ? trips.columns : []),
      'wait_min',
    ]);
  });

  it('a wait may end at a cancel: the next accepted offer, not the next trip', () => {
    const row = rowOf(
      'SELECT COUNT(*) AS n FROM waits w WHERE NOT EXISTS (SELECT 1 FROM trips t WHERE t.earnings_date = w.earnings_date AND t.run_id = w.run_id + 1)',
    );

    expect(row.n).toBeGreaterThan(0);
  });
});

describe('day_shape: when a day started and how long it ran, on the 4 AM day', () => {
  it('2 golden days started before 2 PM and 4 at 2 PM or later', () => {
    const rows = rowsOf(
      db.runQuery(
        'SELECT started_after_2pm AS late, COUNT(*) AS n_days FROM day_shape GROUP BY late ORDER BY late',
      ),
    );

    expect(LATE_START_HOUR).toBe(14);
    expect(LATE_START_COLUMN).toBe('started_after_2pm');
    expect(rows).toStrictEqual([
      { late: 0, n_days: 2 },
      { late: 1, n_days: 4 },
    ]);
  });

  it('a spillover trip ends the day after the evening, never before it: last end is past first start on every day', () => {
    const row = rowOf(
      'SELECT COUNT(*) AS n_days, SUM(last_end_min > first_start_min) AS ordered, SUM(hours_spanned > 0) AS spans FROM day_shape',
    );

    expect(row).toStrictEqual({ n_days: 6, ordered: 6, spans: 6 });
  });

  it("counts each day's trips and its evening (dinner and late) trips", () => {
    const row = rowOf('SELECT SUM(n_trips) AS trips, SUM(evening_trips) AS evening FROM day_shape');

    expect(row).toStrictEqual({ trips: 48, evening: 40 });
  });
});

describe('the glossary: generated from the same entries as the views', () => {
  const glossary = glossaryTextOf(MEANING_ENTRIES);

  it('names every entry with its kind and every one of his words', () => {
    for (const entry of MEANING_ENTRIES) {
      expect(glossary).toContain(`${entry.name} (${entry.kind})`);
      for (const word of entry.words) expect(glossary).toContain(word);
      expect(glossary).toContain(entry.meaning);
      expect(glossary).toContain(entry.limits);
    }
  });

  it("states every view's SELECT and every declared column, and each measure as name := expression FROM view", () => {
    for (const view of MEANING_VIEWS) {
      expect(glossary).toContain(view.select);
      for (const [column, meaning] of view.columns)
        expect(glossary).toContain(`${column} - ${meaning}`);
    }
    expect(glossary).toContain(
      'per_hr_on_trip := SUM(total_cents) * 60.0 / SUM(duration_min) FROM trips',
    );
    expect(glossary).toContain(
      'per_hr_online := SUM(total_cents) * 60.0 / SUM(online_min) FROM day_rates',
    );
    expect(glossary).toContain(
      'per_hr_on_trip_no_tip := SUM(total_cents - tip_cents) * 60.0 / SUM(duration_min) FROM trips',
    );
  });

  it('is one entry per idea: no two entries share a name', () => {
    const names = MEANING_ENTRIES.map((entry) => entry.name);

    expect(new Set(names).size).toBe(names.length);
  });

  it('sits in the system prompt beside the generated schema', () => {
    const prompt = buildSystemPrompt();

    expect(prompt).toContain(glossary);
    expect(prompt.indexOf('Tables (SQLite')).toBeLessThan(prompt.indexOf('Meaning ('));
  });

  it('states the two-clock rule once: the dead_min entry and the prompt quote TWO_CLOCKS_RULE, day_rates and waits point at it (review of 2026-11-07)', () => {
    const deadMin = MEANING_ENTRIES.find((entry) => entry.name === 'dead_min');

    expect(deadMin?.limits).toContain(TWO_CLOCKS_RULE);
    expect(buildSystemPrompt()).toContain(TWO_CLOCKS_RULE);
    expect(TWO_CLOCKS_RULE).toContain(
      'SUM(waits_min) with SUM(dead_min) over every row of day_rates',
    );
  });

  it('an offer is held against both before-tips bars, every trip and the trips of about its length, the band declared once and stated in the measure and the prompt (his ruling of 2026-11-08 after the 19 of 20 run)', () => {
    const noTip = MEANING_ENTRIES.find((entry) => entry.name === 'per_hr_on_trip_no_tip');

    expect(LIKE_LENGTH_MINUTES).toBe(5);
    expect(noTip?.limits).toContain('over every trip and over the trips of about its length');
    expect(noTip?.limits).toContain('within 5 minutes of the offer');
    expect(buildSystemPrompt()).toContain('within 5 minutes of the offer');
  });

  it('"a good place to drop off" means the wait after a dropoff there first, with pay before tips beside it: the dropoff_zone entry carries the words and the rule, the wait rule fires on it (his D2 of 2026-11-08); the two clocks keep their names apart (K5, K6)', () => {
    const prompt = buildSystemPrompt();
    const zones = MEANING_ENTRIES.find((entry) => entry.name === 'dropoff_zone');
    const dayRates = MEANING_VIEWS.find((view) => view.name === 'day_rates');

    expect(zones?.words).toContain('a good place to drop off');
    expect(zones?.limits).toContain('the waits view by dropoff_zone: count, median, average');
    expect(zones?.limits).toContain('per_hr_on_trip_no_tip');
    expect(prompt).toContain('whether a zone is a good place to drop off, or about dead time');
    expect(PER_HOUR_ROUTES[2]).toContain("a day's dead time, dead_min");
    expect(prompt).toContain("(a wait, a gap, a day's dead time)");
    expect(dayRates?.columns.map(([column]) => column)).toContain('active_min');
  });

  it('routes a per-hour question in one declared order, stated in the rate entries and the prompt alike: "online" named picks per_hr_online; a trip type, zone, band or window named without it picks per_hr_on_trip, never not-in-data; a plain per hour gives both (his verdict on Q19 of 2026-11-07)', () => {
    // Arrange
    const prompt = buildSystemPrompt();
    const entryOf = (name: string): string =>
      MEANING_ENTRIES.find((entry) => entry.name === name)?.meaning ?? '';

    // Assert: three routes, in order, each naming its measure
    expect(PER_HOUR_ROUTES).toHaveLength(3);
    const [online, slice, plain] = PER_HOUR_ROUTES;
    expect(online).toMatch(/"online"/);
    expect(online).toContain('per_hr_online');
    expect(slice).toContain('trip type');
    expect(slice).toContain('per_hr_on_trip');
    expect(slice).toContain('never not-in-data');
    expect(plain).toContain('per_hr_online');
    expect(plain).toContain('per_hr_on_trip');

    // the entries carry their own route, the prompt the three in order
    expect(entryOf('per_hr_on_trip')).toContain(slice);
    expect(entryOf('per_hr_online')).toContain(online);
    expect(entryOf('per_hr_online')).toContain(plain);
    const routesText = perHourRoutesTextOf();
    expect(prompt).toContain(routesText);
    expect(routesText.indexOf(online)).toBeLessThan(routesText.indexOf(slice));
    expect(routesText.indexOf(slice)).toBeLessThan(routesText.indexOf(plain));
  });
});
