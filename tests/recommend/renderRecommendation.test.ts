import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { recommendationOf } from '../../src/recommend/recommendation.js';
import { renderRecommendation } from '../../src/recommend/renderRecommendation.js';
import { openRecordDb } from './recordFixture.js';

// What `recommend` prints: short plain sentences, his own numbers first
// (Firstmate's note of 2026-11-23), every line written by code.

describe('the recommendation as he reads it', () => {
  let db: QueryDb;
  beforeAll(() => {
    db = openRecordDb();
  });
  afterAll(() => {
    db.close();
  });
  const printed = (forDate: string): string => renderRecommendation(recommendationOf(db, forDate));

  it('prints a rated day in five short sections, the age of the record on the first line, and names no time as the pick', () => {
    expect(printed('2026-04-18')).toBe(
      [
        'Going out Saturday 2026-04-18? Your record stops 2026-04-11, 1 week before.',
        '',
        'THE DAY',
        '  $22.00 for each hour online on Saturdays, over 4 days. All days: $20.00.',
        '  Saturday is 1st of the 3 days of the week with enough days to rate.',
        '  Promotions are left out.',
        '',
        'WHEN',
        '  The times of day you drive now, on Saturdays:',
        '  1. morning (4-10): $24.00 an hour on a trip, 8 trips. Wait after a trip: 10 minutes or less half the time.',
        '  2. lunch (11-13): $20.00 an hour on a trip, 6 trips. Wait after a trip: 10 minutes or less half the time.',
        '  Too few Saturday trips to rate: afternoon (14-16), 3 trips.',
        '  Not driven in your last 4 weeks: dinner (17-20), $28.00 an hour on a trip, 7 trips.',
        '  No time is picked for you yet. Your record is too short to check a pick.',
        '',
        'WHERE ORDERS WENT',
        '  1. Forest Hills (neighborhood): $30.00 an hour on a trip, 7 trips.',
        '  2. Brooklyn (borough-wide: the whole borough as one zone): $28.00 an hour on a trip, 7 trips.',
        '  3. Astoria (neighborhood): $24.00 an hour on a trip, 11 trips.',
        '  This is where well-paid orders ended, over your whole record. It is not where to wait.',
        '',
        'RAIN',
        '  $27.11 an hour on a trip in rain, 11 trips on 2 days. Dry: $23.77, 26 trips.',
        '  No forecast here. Check yours.',
        '',
        'HOW SURE',
        '  Your record is 13 days and 37 trips, 2026-03-04 to 2026-04-11.',
        '  It stops 1 week before this day. Land the weeks since to keep this current.',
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
      '  1. afternoon (14-16): $30.00 an hour on a trip, 7 trips. No wait after a trip half the time.',
      '  2. morning (4-10): $24.00 an hour on a trip, 11 trips. Wait after a trip: 10 minutes or less half the time.',
      '  3. lunch (11-13): $20.00 an hour on a trip, 12 trips. Wait after a trip: 10 minutes or less half the time.',
    ]);
    expect(printed('2026-04-14')).toContain('  No Tuesday on your record.');
  });

  it('says nothing of age for a day the record covers, and of rain for a record with no weather', () => {
    const inside = printed('2026-03-21').split('\n');
    const dry = openRecordDb({ hasWeather: false });
    try {
      expect(inside[0]).toBe('Going out Saturday 2026-03-21? Your record runs to 2026-04-11.');
      expect(inside.join('\n')).not.toContain('It stops');
      expect(renderRecommendation(recommendationOf(dry, '2026-04-18'))).toContain(
        [
          'RAIN',
          '  No trips in rain on your record to compare.',
          '  No forecast here. Check yours.',
        ].join('\n'),
      );
    } finally {
      dry.close();
    }
  });
});
