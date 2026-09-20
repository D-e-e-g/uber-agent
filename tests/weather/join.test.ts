import { describe, expect, it } from 'vitest';
import type { WeatherHour } from '../../src/weather/schema.js';
import {
  calendarDateOf,
  indexWeatherHours,
  weatherForDay,
  weatherForRun,
} from '../../src/weather/join.js';

// The earnings-day rule: the app files post-midnight runs under the
// PRIOR evening's earnings day, so a run's weather lives on the calendar date
// its clock time actually happened on. Spillover is decided by the same rule
// that orders rows within a day (daySortMinutes) - the two can never disagree.

function hour(date: string, hourOfDay: number, tempF = 60): WeatherHour {
  return {
    date,
    hour: hourOfDay,
    tempF,
    apparentF: tempF,
    precipMm: 0,
    windMph: 5,
    wmoCode: 0,
  };
}

function run(earningsDate: string, startTime: string) {
  return { earningsDate, startTime };
}

describe('calendarDateOf', () => {
  it('keeps an evening run on its earnings date', () => {
    expect(calendarDateOf(run('2026-06-04', '7:38 PM'))).toBe('2026-06-04');
  });

  it('puts a 12:30 AM run on earnings day D on calendar date D+1', () => {
    expect(calendarDateOf(run('2026-06-04', '12:30 AM'))).toBe('2026-06-05');
  });

  it('puts the latest observed spillover, a 5:01 AM run, on D+1', () => {
    // golden/runs.csv: earnings day 2026-06-04 ends with a 5:01 AM run.
    expect(calendarDateOf(run('2026-06-04', '5:01 AM'))).toBe('2026-06-05');
  });

  it('keeps a 6:00 AM run on D - the cutoff is where a new shift can start', () => {
    expect(calendarDateOf(run('2026-06-04', '6:00 AM'))).toBe('2026-06-04');
    expect(calendarDateOf(run('2026-06-04', '5:59 AM'))).toBe('2026-06-05');
  });

  it('keeps noon and 11:59 PM on D', () => {
    expect(calendarDateOf(run('2026-06-04', '12:00 PM'))).toBe('2026-06-04');
    expect(calendarDateOf(run('2026-06-04', '11:59 PM'))).toBe('2026-06-04');
  });

  it('rolls spillover across a month and a year end', () => {
    expect(calendarDateOf(run('2026-06-30', '1:15 AM'))).toBe('2026-07-01');
    expect(calendarDateOf(run('2026-12-31', '12:05 AM'))).toBe('2027-01-01');
  });
});

describe('weatherForRun', () => {
  const index = indexWeatherHours([
    hour('2026-06-04', 0, 40),
    hour('2026-06-04', 12, 77),
    hour('2026-06-04', 19, 71),
    hour('2026-06-05', 0, 58),
    hour('2026-06-05', 5, 55),
  ]);

  it('joins an evening run to its own date at the hour it started in', () => {
    expect(weatherForRun(run('2026-06-04', '7:38 PM'), index)).toMatchObject({
      date: '2026-06-04',
      hour: 19,
      tempF: 71,
    });
  });

  it('joins a 12:15 PM run to hour 12 of D - noon is not midnight', () => {
    expect(weatherForRun(run('2026-06-04', '12:15 PM'), index)).toMatchObject({
      date: '2026-06-04',
      hour: 12,
      tempF: 77,
    });
  });

  it('joins a 12:30 AM run on earnings day D to hour 0 of D+1, never hour 0 of D', () => {
    expect(weatherForRun(run('2026-06-04', '12:30 AM'), index)).toMatchObject({
      date: '2026-06-05',
      hour: 0,
      tempF: 58,
    });
  });

  it('joins a 5:01 AM spillover run to hour 5 of D+1', () => {
    expect(weatherForRun(run('2026-06-04', '5:01 AM'), index)).toMatchObject({
      date: '2026-06-05',
      hour: 5,
    });
  });

  it('returns null when the store has no row for that hour - the caller decides how loud', () => {
    expect(weatherForRun(run('2026-06-04', '9:10 PM'), index)).toBeNull();
  });
});

describe('weatherForDay', () => {
  it('returns the hours of earnings day D in shift order: D from the cutoff on, then D+1 before it', () => {
    // Arrange - rows on both sides of each edge of the window, shuffled.
    const index = indexWeatherHours([
      hour('2026-06-05', 6),
      hour('2026-06-05', 5),
      hour('2026-06-04', 23),
      hour('2026-06-05', 0),
      hour('2026-06-04', 6),
      hour('2026-06-04', 5),
    ]);

    // Act
    const hours = weatherForDay('2026-06-04', index);

    // Assert - D hour 5 belongs to D-1; D+1 hour 6 belongs to D+1.
    expect(hours.map((row) => `${row.date} ${String(row.hour)}`)).toEqual([
      '2026-06-04 6',
      '2026-06-04 23',
      '2026-06-05 0',
      '2026-06-05 5',
    ]);
  });

  it('returns an empty list for a day the store knows nothing about', () => {
    expect(weatherForDay('2026-06-04', indexWeatherHours([]))).toEqual([]);
  });
});
