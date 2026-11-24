import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { recommendationOf, type Recommendation } from '../../src/recommend/recommendation.js';
import { renderRecommendation } from '../../src/recommend/renderRecommendation.js';
import { openRecordDb, type RecordOptions } from './recordFixture.js';

// What `recommend` prints: short plain sentences, his own numbers first
// (Firstmate's note of 2026-11-23), every line written by code.

const A_SATURDAY = '2026-04-18';

describe('the recommendation as he reads it', () => {
  let db: QueryDb;
  beforeAll(() => {
    db = openRecordDb();
  });
  afterAll(() => {
    db.close();
  });
  const printed = (forDate: string): string => renderRecommendation(recommendationOf(db, forDate));
  /** The section under a heading, on another record. */
  function sectionOn(options: RecordOptions, heading: string): readonly string[] {
    const other = openRecordDb(options);
    try {
      const lines = renderRecommendation(recommendationOf(other, A_SATURDAY)).split('\n');
      const from = lines.indexOf(heading);
      const to = lines.indexOf('', from);
      return lines.slice(from + 1, to === -1 ? undefined : to);
    } finally {
      other.close();
    }
  }

  it('prints a rated day in five short sections, how far the record stops before it on the first line, and names no time as the pick', () => {
    expect(printed(A_SATURDAY)).toBe(
      [
        'Going out Saturday 2026-04-18? Your record stops 2026-04-11, 7 days before.',
        '',
        'THE DAY',
        '  $22.00 for each hour online on Saturdays, over 4 days. All days: $20.00.',
        '  Saturday is 1st of the 3 days of the week with enough days to rate.',
        '  Promotions are left out.',
        '',
        'WHEN',
        '  The times of day you drive now, on Saturdays:',
        '  1. morning (4-10): $24.00 an hour on a trip, 12 trips. Of 8 waits after a trip, half were 11 minutes or less.',
        '  2. lunch (11-13): $20.00 an hour on a trip, 6 trips.',
        '  Too few Saturday trips to rate: afternoon (14-16), 3 trips.',
        '  Left out, 5 trips or fewer in your last 4 weeks: dinner (17-20), $28.00 an hour on a trip, 7 trips, none in those weeks.',
        '  No time is picked for you yet. Your record is too short to check a pick.',
        '',
        'WHERE ORDERS WENT',
        '  1. Forest Hills (neighborhood): $30.00 an hour on a trip, 7 trips.',
        '  2. Brooklyn (borough-wide: the whole borough as one zone): $28.00 an hour on a trip, 7 trips.',
        '  3. Astoria (neighborhood): $24.00 an hour on a trip, 15 trips.',
        '  This is where well-paid orders ended, over your whole record. It is not where to wait.',
        '',
        'RAIN',
        '  $25.23 an hour on a trip in rain, 19 trips on 4 days. Dry: $24.82, 22 trips on 5 days.',
        '  No forecast here. Check yours.',
        '',
        'HOW SURE',
        '  Your record is 13 days and 41 trips, 2026-03-04 to 2026-04-11.',
        '  It stops 7 days before this day. Land the weeks since to keep this current.',
        '  Not on record: online time by hour, where you waited, offers you declined.',
      ].join('\n'),
    );
  });

  it('says what promotions added beside a day that had them', () => {
    const lines = printed('2026-04-15').split('\n');

    expect(lines.slice(3, 6)).toStrictEqual([
      '  $18.00 for each hour online on Wednesdays, over 4 days. All days: $20.00.',
      '  Wednesday is 3rd of the 3 days of the week with enough days to rate.',
      '  Promotions are left out. With them: $25.00. They were 28% of Wednesday pay.',
    ]);
  });

  it('gives no place to the one day of the week that can be rated: nothing is there to lead', () => {
    const base = recommendationOf(db, A_SATURDAY);
    const lone: Recommendation = { ...base, day: { ...base.day, ratedDays: 1 } };

    expect(renderRecommendation(lone).split('\n')[4]).toBe(
      '  Saturday is the only day of the week with enough days to rate.',
    );
  });

  it('does not rate a thin day of the week, and reads the times of day over every day instead', () => {
    const lines = printed('2026-04-13').split('\n');

    expect(lines.slice(2, 5)).toStrictEqual([
      'THE DAY',
      '  1 Monday on your record. That is too few to rate (more than 3 are needed).',
      '  All days: $20.00 for each hour online, promotions left out.',
    ]);
    expect(lines.slice(6, 11)).toStrictEqual([
      'WHEN',
      '  The times of day you drive now, over every day (too few Mondays to split):',
      '  1. afternoon (14-16): $30.00 an hour on a trip, 7 trips.',
      '  2. morning (4-10): $24.00 an hour on a trip, 15 trips. Of 10 waits after a trip, half were 10 minutes or less.',
      '  3. lunch (11-13): $20.00 an hour on a trip, 12 trips. Of 8 waits after a trip, half were 10 minutes or less.',
    ]);
    expect(printed('2026-04-14')).toContain('  No Tuesday on your record.');
  });

  it('says of days landed with no online minutes that they are on record and in no hourly rate', () => {
    const untimed = { withoutMinutes: ['2026-04-06', '2026-04-10', '2026-04-11'] };

    expect(sectionOn(untimed, 'THE DAY')).toStrictEqual([
      '  4 Saturdays on your record, 3 with online minutes. That is too few to rate (more than 3 with minutes are needed).',
      '  All days: $19.80 for each hour online, promotions left out.',
    ]);
    expect(sectionOn(untimed, 'HOW SURE')).toContain(
      '  3 of those days have no online minutes: pay for each hour online reads the other 10.',
    );
    // The record still runs to its last trip.
    const other = openRecordDb(untimed);
    try {
      expect(renderRecommendation(recommendationOf(other, A_SATURDAY)).split('\n')[0]).toBe(
        'Going out Saturday 2026-04-18? Your record stops 2026-04-11, 7 days before.',
      );
    } finally {
      other.close();
    }
  });

  it('says beside a rated day how many more of that day have no online minutes', () => {
    const rated = recommendationOf(db, A_SATURDAY);
    const withTwoMore: Recommendation = { ...rated, day: { ...rated.day, daysWithoutMinutes: 2 } };
    const withOneMore: Recommendation = { ...rated, day: { ...rated.day, daysWithoutMinutes: 1 } };

    expect(renderRecommendation(withTwoMore)).toContain(
      '2 more Saturdays have no online minutes and are not in this rate.',
    );
    expect(renderRecommendation(withOneMore)).toContain(
      '1 more Saturday has no online minutes and is not in this rate.',
    );
    expect(renderRecommendation(rated)).not.toContain('no online minutes');
  });

  it('says of a record with no online minutes at all that there is no hourly rate to read, and of one day that it has none', () => {
    const rated = recommendationOf(db, A_SATURDAY);
    const of = (daysWithMinutes: number): string =>
      renderRecommendation({ ...rated, record: { ...rated.record, daysWithMinutes } });

    expect(of(0)).toContain(
      'None of those days has online minutes: there is no pay for each hour online to read.',
    );
    expect(of(12)).toContain(
      '1 of those days has no online minutes: pay for each hour online reads the other 12.',
    );
  });

  it('says a wait with the waits it is read from, and not at all on 5 waits or fewer', () => {
    const base = recommendationOf(db, A_SATURDAY);
    const [morning, lunch] = base.times.ranked;
    if (morning === undefined || lunch === undefined) throw new Error('two times are ranked');
    const noWait: Recommendation = {
      ...base,
      times: { ...base.times, ranked: [{ ...morning, medianWaitMin: 0 }, lunch] },
    };

    // Lunch rests on 4 waits on Saturdays: its line carries no wait.
    expect(lunch.waits).toBe(4);
    expect(renderRecommendation(noWait).split('\n').slice(9, 11)).toStrictEqual([
      '  1. morning (4-10): $24.00 an hour on a trip, 12 trips. Of 8 waits after a trip, half were no wait at all.',
      '  2. lunch (11-13): $20.00 an hour on a trip, 6 trips.',
    ]);
  });

  it('says of a time left out the trips it did have in the last weeks, and no rate on 5 trips or fewer', () => {
    expect(sectionOn({ withoutTrips: [['2026-04-11', '1:20 PM']] }, 'WHEN')).toContain(
      '  Left out, 5 trips or fewer in your last 4 weeks: lunch (11-13), 5 trips, 5 in those weeks; dinner (17-20), $28.00 an hour on a trip, 7 trips, none in those weeks.',
    );
  });

  it('rates rain only on more than 5 trips and more than 3 days, and tells no weather from no rain', () => {
    expect(sectionOn({ rainDays: ['2026-03-07', '2026-03-14'] }, 'RAIN')).toStrictEqual([
      '  13 trips on 2 days in rain and 28 trips on 7 days dry on your record. That is too few to compare.',
      '  No forecast here. Check yours.',
    ]);
    expect(sectionOn({ rainDays: [] }, 'RAIN')).toStrictEqual([
      '  No trip in rain on your record.',
      '  No forecast here. Check yours.',
    ]);
    expect(sectionOn({ hasWeather: false }, 'RAIN')).toStrictEqual([
      '  No weather on your record. Run fetch-weather to add it.',
      '  No forecast here. Check yours.',
    ]);
  });

  it('says the age in days under two weeks and in whole weeks from there, and nothing for a day the record covers', () => {
    const first = (forDate: string): string => printed(forDate).split('\n')[0] ?? '';

    expect(first('2026-04-24')).toBe(
      'Going out Friday 2026-04-24? Your record stops 2026-04-11, 13 days before.',
    );
    expect(first('2026-05-30')).toBe(
      'Going out Saturday 2026-05-30? Your record stops 2026-04-11, 7 weeks before.',
    );
    expect(first('2026-03-21')).toBe(
      'Going out Saturday 2026-03-21? Your record runs to 2026-04-11.',
    );
    expect(printed('2026-03-21')).not.toContain('It stops');
  });
});
