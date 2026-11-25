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
        daysWithoutMinutes: 0,
        rateCents: 2200,
        place: 1,
        ratedDays: 3,
        promotions: null,
        allDaysRateCents: 2000,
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

    it('rates a day of the week at 4 days and not at 3: the thin limit is 3 days or fewer', () => {
      const cut = openRecordDb({ withoutDays: ['2026-03-25'] });
      try {
        expect(recommendationOf(cut, A_WEDNESDAY).day).toMatchObject({
          days: 3,
          rateCents: null,
          place: null,
          ratedDays: 2,
        });
      } finally {
        cut.close();
      }
    });

    it('gives two days of the week with the same rate the same place', () => {
      const tied = openRecordDb({ fridayPayCents: 22000 });
      try {
        expect(recommendationOf(tied, A_SATURDAY).day.place).toBe(1);
        expect(recommendationOf(tied, '2026-04-17').day.place).toBe(1);
        expect(recommendationOf(tied, A_WEDNESDAY).day.place).toBe(3);
      } finally {
        tied.close();
      }
    });

    it('says a day of the week he never worked has no day on record', () => {
      const { day } = recommendationOf(db, A_TUESDAY);

      expect(day).toMatchObject({ dayOfWeek: 'Tue', days: 0, rateCents: null, place: null });
    });
  });

  describe('the times of day', () => {
    it('ranks the times he drives now by pay for each hour on a trip over that day of the week, each with its trips in the last 4 worked weeks', () => {
      const { times } = recommendationOf(db, A_SATURDAY);

      expect(times.scope).toBe('day of week');
      expect(times.recentWeeks).toBe(4);
      expect(times.ranked).toStrictEqual([
        {
          name: 'morning',
          trips: 12,
          recentTrips: 9,
          rateCents: 2400,
          waits: 8,
          medianWaitMin: 11,
        },
        { name: 'lunch', trips: 6, recentTrips: 6, rateCents: 2000, waits: 4, medianWaitMin: 10 },
      ]);
    });

    it('reads the wait as the middle one: of 8 waits from 0 to 20 minutes, 11, not their average of 10.25', () => {
      const [morning] = recommendationOf(db, A_SATURDAY).times.ranked;

      expect(morning?.medianWaitMin).toBe(11);
    });

    it('leaves a time with 5 trips or fewer on that day out of the ranking, and says it', () => {
      const { times } = recommendationOf(db, A_SATURDAY);

      expect(times.tooFew).toStrictEqual([
        {
          name: 'afternoon',
          trips: 3,
          recentTrips: 7,
          rateCents: 3000,
          waits: 2,
          medianWaitMin: 0,
        },
      ]);
    });

    it('leaves out a time with 5 trips or fewer in the last 4 worked weeks, however well it paid, with how many it had (his mornings: "no more nights")', () => {
      const { times } = recommendationOf(db, A_SATURDAY);

      expect(times.leftOut).toStrictEqual([
        { name: 'dinner', trips: 7, recentTrips: 0, rateCents: 2800, waits: 5, medianWaitMin: 0 },
      ]);
    });

    it('draws that line at 5: lunch with 6 trips in those weeks is ranked, with 5 it is left out and its 5 are counted', () => {
      const cut = openRecordDb({ withoutTrips: [['2026-04-11', '1:20 PM']] });
      try {
        const { times } = recommendationOf(cut, A_SATURDAY);

        expect(times.ranked.map((time) => time.name)).toStrictEqual(['morning']);
        expect(
          times.leftOut.map(({ name, trips, recentTrips }) => [name, trips, recentTrips]),
        ).toStrictEqual([
          ['lunch', 5, 5],
          ['dinner', 7, 0],
        ]);
      } finally {
        cut.close();
      }
    });

    it('falls back to every day when the day of the week cannot be rated, and says which it reads', () => {
      const { times } = recommendationOf(db, A_MONDAY);

      expect(times.scope).toBe('all days');
      expect(
        times.ranked.map(({ name, trips, rateCents, waits, medianWaitMin }) => [
          name,
          trips,
          rateCents,
          waits,
          medianWaitMin,
        ]),
      ).toStrictEqual([
        ['afternoon', 7, 3000, 4, 0],
        ['morning', 15, 2400, 10, 10],
        ['lunch', 12, 2000, 8, 10],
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
        ['Astoria', 'neighborhood', 15],
      ]);
      expect(zones.map((zone) => Math.round(zone.record.perHrOnTripCents ?? 0))).toStrictEqual([
        3000, 2800, 2400,
      ]);
    });
  });

  describe('rain', () => {
    it('gives the record its rain line as a fact: trips in rain and dry, each with its days', () => {
      const { rain } = recommendationOf(db, A_SATURDAY);

      expect(rain).toStrictEqual({
        kind: 'figures',
        rain: { trips: 19, days: 4, rateCents: 2523 },
        dry: { trips: 22, days: 5, rateCents: 2482 },
      });
    });

    it('tells a record with no weather stored from one where it never rained on a trip', () => {
      const bare = openRecordDb({ hasWeather: false });
      const sunny = openRecordDb({ rainDays: [] });
      try {
        expect(recommendationOf(bare, A_SATURDAY).rain).toStrictEqual({ kind: 'no weather' });
        expect(recommendationOf(sunny, A_SATURDAY).rain).toStrictEqual({
          kind: 'figures',
          rain: { trips: 0, days: 0, rateCents: null },
          dry: { trips: RECORD_TRIPS, days: 9, rateCents: 2504 },
        });
      } finally {
        bare.close();
        sunny.close();
      }
    });
  });

  describe('the record it rests on', () => {
    it('says how much record there is and how many days it stops before the day asked about', () => {
      expect(recommendationOf(db, A_SATURDAY).record).toStrictEqual({
        days: RECORD_DAYS,
        daysWithMinutes: RECORD_DAYS,
        trips: RECORD_TRIPS,
        firstDay: RECORD_FIRST_DAY,
        lastDay: RECORD_LAST_DAY,
        ageDays: 7,
      });
      expect(recommendationOf(db, '2026-05-30').record.ageDays).toBe(49);
      // A day inside the record is not ahead of it.
      expect(recommendationOf(db, '2026-03-21').record.ageDays).toBe(0);
    });

    describe('days landed with no online minutes (his word of 2026-11-24)', () => {
      // The last week of the record, as the website serves it with no
      // minutes typed: a Monday, a Friday and a Saturday.
      const LAST_WEEK = ['2026-04-06', '2026-04-10', '2026-04-11'];
      let untimed: QueryDb;
      beforeAll(() => {
        untimed = openRecordDb({ withoutMinutes: LAST_WEEK });
      });
      afterAll(() => {
        untimed.close();
      });

      it('keeps such days on the record, so it still runs to its last trip, and counts the days a rate can read apart', () => {
        expect(recommendationOf(untimed, A_SATURDAY).record).toStrictEqual({
          days: RECORD_DAYS,
          daysWithMinutes: RECORD_DAYS - LAST_WEEK.length,
          trips: RECORD_TRIPS,
          firstDay: RECORD_FIRST_DAY,
          lastDay: RECORD_LAST_DAY,
          ageDays: 7,
        });
      });

      it("leaves such a day out of its day of the week's rate, never as a day of 0 minutes: 3 Saturdays with minutes are too few to rate", () => {
        const { day } = recommendationOf(untimed, A_SATURDAY);

        expect(day).toMatchObject({
          days: 3,
          daysWithoutMinutes: 1,
          rateCents: null,
          place: null,
          // Wednesday alone keeps more than 3 days with minutes.
          ratedDays: 1,
        });
        // The all-days rate reads the 10 days with minutes, as if the
        // other 3 had never been worked: no pay over hours nobody counted.
        const neverWorked = openRecordDb({ withoutDays: LAST_WEEK });
        try {
          expect(day.allDaysRateCents).toBe(
            recommendationOf(neverWorked, A_SATURDAY).day.allDaysRateCents,
          );
        } finally {
          neverWorked.close();
        }
      });

      it('still splits the times of day by that day of the week: 4 worked Saturdays are enough, whatever their minutes', () => {
        const timed = recommendationOf(db, A_SATURDAY);
        const sameDay = recommendationOf(untimed, A_SATURDAY);

        expect(sameDay.day.place).toBeNull();
        expect(sameDay.times.scope).toBe('day of week');
        expect(sameDay.times).toStrictEqual(timed.times);
      });

      it('still reads the times of day and the zones from every trip: an hour on a trip needs no online minutes', () => {
        const timed = recommendationOf(db, '2026-04-15');
        const sameDay = recommendationOf(untimed, '2026-04-15');

        expect(sameDay.times).toStrictEqual(timed.times);
        expect(sameDay.zones).toStrictEqual(timed.zones);
      });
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
