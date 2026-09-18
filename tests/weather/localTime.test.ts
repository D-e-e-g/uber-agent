import { describe, expect, it } from 'vitest';
import { localDateHourOf, shiftIsoDate } from '../../src/weather/localTime.js';

const NEW_YORK = 'America/New_York';

describe('localDateHourOf', () => {
  it('converts a UTC epoch to the market local date and hour', () => {
    // 2026-06-01T04:00Z is midnight EDT on June 1.
    expect(localDateHourOf(1780286400, NEW_YORK)).toEqual({ date: '2026-06-01', hour: 0 });
  });

  it('steps back a calendar day when local time trails UTC', () => {
    // 2026-05-31T00:00Z is still 8 PM on May 30 in New York.
    expect(localDateHourOf(1780185600, NEW_YORK)).toEqual({ date: '2026-05-30', hour: 20 });
  });

  it('reports midnight as hour 0, never 24', () => {
    // 2026-01-05T05:00Z is midnight EST (standard time, not daylight time).
    expect(localDateHourOf(1767589200, NEW_YORK)).toEqual({ date: '2026-01-05', hour: 0 });
  });

  it('follows the spring-forward gap: 1 AM EST is followed by 3 AM EDT', () => {
    expect(localDateHourOf(1772949600, NEW_YORK)).toEqual({ date: '2026-03-08', hour: 1 });
    expect(localDateHourOf(1772953200, NEW_YORK)).toEqual({ date: '2026-03-08', hour: 3 });
  });

  it('maps both fall-back epochs to local hour 1', () => {
    expect(localDateHourOf(1762059600, NEW_YORK)).toEqual({ date: '2025-11-02', hour: 1 });
    expect(localDateHourOf(1762063200, NEW_YORK)).toEqual({ date: '2025-11-02', hour: 1 });
  });
});

describe('shiftIsoDate', () => {
  it('moves forward across a month end', () => {
    expect(shiftIsoDate('2026-05-31', 1)).toBe('2026-06-01');
  });

  it('moves backward across a year start', () => {
    expect(shiftIsoDate('2026-01-01', -1)).toBe('2025-12-31');
  });

  it('keeps the zero padding of the result', () => {
    expect(shiftIsoDate('2026-06-08', 1)).toBe('2026-06-09');
  });

  it('refuses a date that is not ISO instead of shifting garbage', () => {
    expect(() => shiftIsoDate('June 8', 1)).toThrow('cannot shift June 8: expected YYYY-MM-DD');
  });

  it('refuses an impossible calendar date instead of rolling it over', () => {
    expect(() => shiftIsoDate('2026-02-30', 1)).toThrow(
      'cannot shift 2026-02-30: not a real calendar date',
    );
  });
});
