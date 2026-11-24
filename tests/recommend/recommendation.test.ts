import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { recommendationOf } from '../../src/recommend/recommendation.js';
import {
  openEmptyDb,
  openRecordDb,
  RECORD_DAYS,
  RECORD_FIRST_DAY,
  RECORD_LAST_DAY,
  RECORD_TRIPS,
} from './recordFixture.js';

// The pre-session recommendation (M7, his answers of 2026-11-23): for the
// day he asks about, what his record says of that day of the week, of the
// times of day he drives now, and of where well-paid orders went. Code
// works out every line; no time is named as the pick in version 1.

const A_SATURDAY = '2026-04-18';
const A_WEDNESDAY = '2026-04-15';
const A_MONDAY = '2026-04-13';
const A_TUESDAY = '2026-04-14';

describe('the recommendation for a day (unit: one test per rule)', () => {
  let db: QueryDb;
  beforeAll(() => {
    db = openRecordDb();
  });
  afterAll(() => {
    db.close();
  });

  describe('the day of the week', () => {
    it('rates the day by pay for each hour online with promotions left out, and places it among the days with more than 3 days', () => {
      const { day } = recommendationOf(db, A_SATURDAY);

      expect(day).toStrictEqual({
        dayOfWeek: 'Sat',
        days: 4,
        rateCents: 2200,
        place: 1,
        ratedDays: 3,
        promotions: null,
        allDays: { days: RECORD_DAYS, rateCents: 2000 },
      });
    });

    it('does not let a promotion paid on one day lift that day: Wednesday is first with promotions and last without, and both are said', () => {
      const { day } = recommendationOf(db, A_WEDNESDAY);

      expect(day.rateCents).toBe(1800);
      expect(day.place).toBe(3);
      expect(day.promotions).toStrictEqual({ percent: 28, rateWithCents: 2500 });
    });

    it('does not rate a day of the week with 3 days or fewer: one Monday is reported, never placed', () => {
      const { day } = recommendationOf(db, A_MONDAY);

      expect(day).toMatchObject({ dayOfWeek: 'Mon', days: 1, rateCents: null, place: null });
      expect(day.ratedDays).toBe(3);
    });

    it('says a day of the week he never worked has no day on record', () => {
      const { day } = recommendationOf(db, A_TUESDAY);

      expect(day).toMatchObject({ dayOfWeek: 'Tue', days: 0, rateCents: null, place: null });
    });
  });

  describe('the times of day', () => {
    it('ranks the times he drives now by pay for each hour on a trip over that day of the week, with the median wait after a trip', () => {
      const { times } = recommendationOf(db, A_SATURDAY);

      expect(times.scope).toBe('day of week');
      expect(times.ranked).toStrictEqual([
        { name: 'morning', trips: 8, rateCents: 2400, waits: 4, medianWaitMin: 10 },
        { name: 'lunch', trips: 6, rateCents: 2000, waits: 4, medianWaitMin: 10 },
      ]);
    });

    it('leaves a time with 5 trips or fewer on that day out of the ranking, and says it', () => {
      const { times } = recommendationOf(db, A_SATURDAY);

      expect(times.tooFew).toStrictEqual([
        { name: 'afternoon', trips: 3, rateCents: 3000, waits: 2, medianWaitMin: 0 },
      ]);
    });

    it('sets apart a time with 5 trips or fewer in the last 4 worked weeks, however well it paid (his mornings: "no more nights")', () => {
      const { times } = recommendationOf(db, A_SATURDAY);

      expect(times.recentWeeks).toBe(4);
      expect(times.notDriven).toStrictEqual([
        { name: 'dinner', trips: 7, rateCents: 2800, waits: 5, medianWaitMin: 0 },
      ]);
    });

    it('falls back to every day when the day of the week cannot be rated, and says which it reads', () => {
      const { times } = recommendationOf(db, A_MONDAY);

      expect(times.scope).toBe('all days');
      expect(
        times.ranked.map(({ name, trips, rateCents }) => [name, trips, rateCents]),
      ).toStrictEqual([
        ['afternoon', 7, 3000],
        ['morning', 11, 2400],
        ['lunch', 12, 2000],
      ]);
      expect(times.tooFew).toStrictEqual([]);
    });
  });

  describe('where orders went', () => {
    it('gives the first three zones of his record, the ranking the weekly summary builds', () => {
      const { zones } = recommendationOf(db, A_SATURDAY);

      expect(zones.map((zone) => [zone.name, zone.quality, zone.record.trips])).toStrictEqual([
        ['Forest Hills', 'neighborhood', 7],
        ['Brooklyn', 'borough-wide', 7],
        ['Astoria', 'neighborhood', 11],
      ]);
      expect(zones.map((zone) => Math.round(zone.record.perHrOnTripCents ?? 0))).toStrictEqual([
        3000, 2800, 2400,
      ]);
    });
  });

  describe('rain', () => {
    it('gives the record its rain line as a fact: trips in rain and dry, with the days the rain rests on', () => {
      const { rain } = recommendationOf(db, A_SATURDAY);

      expect(rain).toStrictEqual({
        rain: { trips: 11, days: 2, rateCents: 2711 },
        dry: { trips: 26, rateCents: 2377 },
      });
    });

    it('has no rain line for a record with no weather', () => {
      const dry = openRecordDb({ hasWeather: false });
      try {
        expect(recommendationOf(dry, A_SATURDAY).rain).toBeNull();
      } finally {
        dry.close();
      }
    });
  });

  describe('the record it rests on', () => {
    it('says how much record there is and how old it is on the day asked about, in whole weeks', () => {
      expect(recommendationOf(db, A_SATURDAY).record).toStrictEqual({
        days: RECORD_DAYS,
        trips: RECORD_TRIPS,
        firstDay: RECORD_FIRST_DAY,
        lastDay: RECORD_LAST_DAY,
        ageWeeks: 1,
      });
      expect(recommendationOf(db, '2026-05-30').record.ageWeeks).toBe(7);
      // A day inside the record is not ahead of it.
      expect(recommendationOf(db, '2026-03-21').record.ageWeeks).toBe(0);
    });

    it('refuses a store with nothing landed, and a day that is not a date', () => {
      const empty = openEmptyDb();
      try {
        expect(() => recommendationOf(empty, A_SATURDAY)).toThrow(
          'no worked day on record to recommend from',
        );
      } finally {
        empty.close();
      }
      expect(() => recommendationOf(db, '2026-02-30')).toThrow('not a date: "2026-02-30"');
    });
  });
});
