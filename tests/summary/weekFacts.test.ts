import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb } from '../../src/agent/queryDb.js';
import { GOLDEN_WEB_DATA_DIR } from '../../src/config.js';
import { MEANING_REFERENCES_FILE } from '../../src/eval/questionSets.js';
import { trendOf, weekNumbersOf, weekStartsOf } from '../../src/summary/weekFacts.js';
import { loadGoldenSource } from '../agent/goldenSource.js';
import {
  FIXTURE_MISSING_WEEK,
  FIXTURE_WEEK,
  FIXTURE_WEEK_STARTS,
  openFixtureDb,
} from './weeksFixture.js';

interface Pin {
  readonly sql: string;
  readonly column: string;
  readonly value: number;
}

/** The committed pin of the golden week read by `sql`: the figure the
 * capability eval already holds every answer to. */
async function goldenPin(sql: string): Promise<number> {
  const file = path.join(GOLDEN_WEB_DATA_DIR, MEANING_REFERENCES_FILE);
  const pins = (
    JSON.parse(await readFile(file, 'utf8')) as {
      questions: { facts: { anyOf: Pin[] }[] }[];
    }
  ).questions.flatMap((question) => question.facts.flatMap((fact) => fact.anyOf));
  const pin = pins.find((candidate) => candidate.sql === sql);
  if (pin === undefined) throw new Error(`no golden pin for: ${sql}`);
  return pin.value;
}

describe('the week (unit: the week)', () => {
  let golden: QueryDb;
  let fixture: QueryDb;
  beforeAll(async () => {
    golden = openQueryDb(buildDataset([await loadGoldenSource()]));
    fixture = openFixtureDb();
  });
  afterAll(() => {
    golden.close();
    fixture.close();
  });

  it("the golden week's money is its week row, to the cent", () => {
    const numbers = weekNumbersOf(golden, '2026-06-01');

    expect(numbers).toMatchObject({
      weekStart: '2026-06-01',
      weekEnd: '2026-06-08',
      totalCents: 115088,
      fareCents: 94660,
      promotionsCents: 3523,
      tipCents: 16905,
      onlineMin: 2416,
    });
  });

  it("the golden week's rates, days, dead time and trips are the committed pins", async () => {
    const numbers = weekNumbersOf(golden, '2026-06-01');

    expect(numbers.perHrOnlineCents).toBeCloseTo(
      await goldenPin(
        'SELECT SUM(total_cents) * 60.0 / SUM(online_min) AS per_hr_online FROM day_rates',
      ),
      2,
    );
    expect(numbers.perHrOnTripCents).toBeCloseTo(
      await goldenPin(
        'SELECT SUM(total_cents) * 60.0 / SUM(duration_min) AS per_hr_on_trip FROM trips',
      ),
      2,
    );
    expect(numbers.daysWorked).toBe(await goldenPin('SELECT COUNT(*) AS n_days FROM day_rates'));
    expect(numbers.deadMin).toBe(
      await goldenPin('SELECT SUM(dead_min) AS dead_min FROM day_rates'),
    );
    expect(numbers.trips).toBe(await goldenPin('SELECT COUNT(*) AS n FROM trips'));
  });

  it('a week of the fixture: money from the week row, the rate with and without promotions, a cancel is not a trip', () => {
    const numbers = weekNumbersOf(fixture, FIXTURE_WEEK);

    expect(numbers).toStrictEqual({
      weekStart: FIXTURE_WEEK,
      weekEnd: '2026-04-13',
      daysWorked: 5,
      daysWithoutMinutes: 0,
      totalCents: 45000,
      fareCents: 30000,
      promotionsCents: 5000,
      tipCents: 10000,
      onlineMin: 1500,
      deadMin: 300,
      perHrOnlineCents: 1800,
      perHrOnlineNoPromoCents: 1600,
      trips: 9,
      perHrOnTripCents: 2400,
    });
  });

  it('a week the store does not hold is refused by name, with the weeks it does hold', () => {
    expect(() => weekNumbersOf(fixture, '2026-01-05')).toThrow(
      'no week starting 2026-01-05 in the store; its weeks start 2026-03-02, 2026-03-09, 2026-03-16, 2026-03-30, 2026-04-06',
    );
  });

  it('lists the weeks of the store in order', () => {
    expect(weekStartsOf(fixture)).toStrictEqual([...FIXTURE_WEEK_STARTS]);
  });
});

describe('trending (unit: trend)', () => {
  let fixture: QueryDb;
  beforeAll(() => {
    fixture = openFixtureDb();
  });
  afterAll(() => {
    fixture.close();
  });

  it('holds the week against the 4 worked weeks before, pooled, and names the week that is missing between them', () => {
    expect(trendOf(fixture, FIXTURE_WEEK)).toStrictEqual({
      kind: 'trend',
      weeksBefore: ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-30'],
      missingWeeks: [FIXTURE_MISSING_WEEK],
      daysBefore: 16,
      payCents: 50000,
      weeksWithoutMinutes: [],
      perHrOnlineCents: 2000,
      deadMin: 100,
    });
  });

  describe('weeks landed with no online minutes (his word of 2026-11-24)', () => {
    it("reads such a week's online clock as unknown, never 0, and keeps its pay, days and trips", () => {
      const db = openFixtureDb(undefined, [FIXTURE_WEEK]);
      try {
        const timed = weekNumbersOf(fixture, FIXTURE_WEEK);
        const untimed = weekNumbersOf(db, FIXTURE_WEEK);

        // With no minutes, a day counts as worked when it has a trip: the
        // fixture week has trips on 2 of its 5 days.
        expect(untimed).toStrictEqual({
          ...timed,
          daysWorked: 2,
          daysWithoutMinutes: 5,
          onlineMin: null,
          deadMin: null,
          perHrOnlineCents: null,
          perHrOnlineNoPromoCents: null,
        });
        expect(untimed.totalCents).toBe(45000);
        expect(timed.daysWorked).toBe(5);
      } finally {
        db.close();
      }
    });

    it('pools the usual hourly rate over the weeks that have minutes, and averages pay over all of them', () => {
      // Without 2026-03-16 the three timed weeks made $1,400.00 over 70 hours:
      // $20.00. Its $600.00 over those same 70 hours would read $28.57.
      const db = openFixtureDb(undefined, ['2026-03-16']);
      try {
        expect(trendOf(db, FIXTURE_WEEK)).toMatchObject({
          payCents: 50000,
          // 12 days with minutes, and the 2 days of 2026-03-16 that have a trip.
          daysBefore: 14,
          weeksWithoutMinutes: ['2026-03-16'],
          perHrOnlineCents: 2000,
          deadMin: 100,
        });
      } finally {
        db.close();
      }
    });

    it('has no usual hourly rate when fewer than 3 of the weeks before have minutes, as a trend needs 3 weeks', () => {
      const before = ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-30'];
      const none = openFixtureDb(undefined, before);
      const two = openFixtureDb(undefined, before.slice(0, 2));
      try {
        expect(trendOf(none, FIXTURE_WEEK)).toMatchObject({
          payCents: 50000,
          weeksWithoutMinutes: before,
          perHrOnlineCents: null,
          deadMin: null,
        });
        expect(trendOf(two, FIXTURE_WEEK)).toMatchObject({
          payCents: 50000,
          weeksWithoutMinutes: before.slice(0, 2),
          perHrOnlineCents: null,
          deadMin: null,
        });
      } finally {
        none.close();
        two.close();
      }
    });
  });

  it('with three worked weeks before, holds the week against those three', () => {
    const trend = trendOf(fixture, '2026-03-30');

    expect(trend).toMatchObject({
      kind: 'trend',
      weeksBefore: ['2026-03-02', '2026-03-09', '2026-03-16'],
      missingWeeks: [FIXTURE_MISSING_WEEK],
      daysBefore: 12,
      payCents: 50000,
    });
  });

  it('never reads a week after the one asked for', () => {
    const cut = openFixtureDb(['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-30']);
    try {
      expect(trendOf(fixture, '2026-03-30')).toStrictEqual(trendOf(cut, '2026-03-30'));
    } finally {
      cut.close();
    }
  });

  it('with two worked weeks before, says too few weeks and gives no figure', () => {
    expect(trendOf(fixture, '2026-03-16')).toStrictEqual({
      kind: 'too-few',
      weeksBefore: ['2026-03-02', '2026-03-09'],
    });
  });

  it('the first week of a record has nothing before it', () => {
    expect(trendOf(fixture, '2026-03-02')).toStrictEqual({ kind: 'first-week' });
  });
});
