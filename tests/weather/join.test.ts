import { describe, expect, it } from 'vitest';
import type { WeatherHour } from '../../src/weather/schema.js';
import {
  calendarDateOf,
  indexWeatherHours,
  weatherForDay,
  weatherForRun,
  type RunWeather,
} from '../../src/weather/join.js';

// The earnings-day rule: the app's day starts at 4 AM, so it files a run
// between midnight and 4 AM under the PRIOR evening's earnings day, and that
// run's weather lives on the calendar date its clock time actually happened
// on. Spillover is decided by the same rule that orders rows within a day
// (daySortMinutes) - the two can never disagree.
//
// The closing-row rule: Open-Meteo stamps an hour's rain at the hour's END -
// the row at H holds the total for H-1:00..H:00 - so the clock hour a run
// drove in is described by the row that closes it (H+1), never the row
// stamped at its start.

function hour(date: string, hourOfDay: number, overrides: Partial<WeatherHour> = {}): WeatherHour {
  return {
    date,
    hour: hourOfDay,
    tempF: 60,
    apparentF: 60,
    precipMm: 0,
    windMph: 5,
    wmoCode: 0,
    ...overrides,
  };
}

function run(earningsDate: string, startTime: string, durationMin = 0) {
  return { earningsDate, startTime, durationMin };
}

function rowsOf(weather: RunWeather | null): string[] | undefined {
  return weather?.hours.map((row) => `${row.date} ${String(row.hour)}`);
}

describe('calendarDateOf', () => {
  it('keeps an evening run on its earnings date', () => {
    expect(calendarDateOf(run('2026-06-04', '7:38 PM'))).toBe('2026-06-04');
  });

  it('puts a 12:30 AM run on earnings day D on calendar date D+1', () => {
    expect(calendarDateOf(run('2026-06-04', '12:30 AM'))).toBe('2026-06-05');
  });

  it('keeps a 5:01 AM run on D - the day starts at 4 AM, so it happened on D', () => {
    // golden/runs.csv: earnings day 2026-06-04 carries runs at 4:24-5:01 AM,
    // the morning of Jun 4 itself.
    expect(calendarDateOf(run('2026-06-04', '5:01 AM'))).toBe('2026-06-04');
  });

  it('keeps a 4:00 AM run on D and puts a 3:59 AM run on D+1 - the cutoff is where the day starts', () => {
    expect(calendarDateOf(run('2026-06-04', '4:00 AM'))).toBe('2026-06-04');
    expect(calendarDateOf(run('2026-06-04', '3:59 AM'))).toBe('2026-06-05');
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
    hour('2026-06-04', 5), // closes 4-5 AM, the first hour of D's shift
    hour('2026-06-04', 6), // closes 5-6 AM on D
    hour('2026-06-04', 12, { tempF: 77 }), // closes 11 AM-noon
    hour('2026-06-04', 13), // closes noon-1 PM
    hour('2026-06-04', 19, { precipMm: 2.1, wmoCode: 61 }), // rain 6-7 PM
    hour('2026-06-04', 20), // dry 7-8 PM
    hour('2026-06-04', 21, { precipMm: 0.1, wmoCode: 51 }), // drizzle 8-9 PM
    hour('2026-06-04', 22, { precipMm: 0.2, wmoCode: 51 }), // drizzle 9-10 PM
    hour('2026-06-05', 0, { tempF: 58 }), // closes 11 PM-midnight of 06-04
    hour('2026-06-05', 1),
    hour('2026-06-05', 4), // closes 3-4 AM, the last hour of D's shift
    hour('2026-06-05', 5), // closes 4-5 AM, the first hour of D+1's shift
  ]);

  it('weathers a 7:38 PM run by the dry row closing 7-8 PM, not the 6-7 PM rain stamped at 7', () => {
    const weather = weatherForRun(run('2026-06-04', '7:38 PM', 15), index);

    expect(rowsOf(weather)).toStrictEqual(['2026-06-04 20']);
    expect(weather?.precipMm).toBe(0);
  });

  it('counts every clock hour a long run drove through and sums their rain exactly', () => {
    // 7:38 PM + 90 min = 9:08 PM: the 7, 8 and 9 PM hours.
    const weather = weatherForRun(run('2026-06-04', '7:38 PM', 90), index);

    expect(rowsOf(weather)).toStrictEqual(['2026-06-04 20', '2026-06-04 21', '2026-06-04 22']);
    expect(weather?.precipMm).toBe(0.3);
  });

  it('stops at the hour boundary a run ends on: 7:30-8:00 PM is the 7 PM hour alone', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '7:30 PM', 30), index))).toStrictEqual([
      '2026-06-04 20',
    ]);
  });

  it('puts a run starting exactly at 8:00 PM in the 8 PM hour, closed at 9', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '8:00 PM', 18), index))).toStrictEqual([
      '2026-06-04 21',
    ]);
  });

  it('weathers a 0-minute cancel by the hour it happened in', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '8:59 PM', 0), index))).toStrictEqual([
      '2026-06-04 21',
    ]);
  });

  it('reads 12:15 PM as noon, closed at 1 PM - noon is not midnight', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '12:15 PM', 10), index))).toStrictEqual([
      '2026-06-04 13',
    ]);
  });

  it('closes the 11 PM hour with hour 0 of the next date', () => {
    const weather = weatherForRun(run('2026-06-04', '11:15 PM', 10), index);

    expect(rowsOf(weather)).toStrictEqual(['2026-06-05 0']);
    expect(weather?.hours[0]?.tempF).toBe(58);
  });

  it('follows a run across midnight into the next date', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '11:40 PM', 45), index))).toStrictEqual([
      '2026-06-05 0',
      '2026-06-05 1',
    ]);
  });

  it('weathers a 12:30 AM run on earnings day D by D+1 hour 1, never a row of D', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '12:30 AM', 20), index))).toStrictEqual([
      '2026-06-05 1',
    ]);
  });

  it('weathers a 5:01 AM run on D by the row closing 5-6 AM ON D', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '5:01 AM', 38), index))).toStrictEqual([
      '2026-06-04 6',
    ]);
  });

  it("follows a spillover run across the 4 AM cutoff into the next shift's first hour", () => {
    // Filed under D (3:45 AM < cutoff), but 4:00-4:15 AM on D+1 is D+1's
    // shift hour - weatherForDay(D) ends at D+1 4 AM; this run reaches 5.
    expect(rowsOf(weatherForRun(run('2026-06-04', '3:45 AM', 30), index))).toStrictEqual([
      '2026-06-05 4',
      '2026-06-05 5',
    ]);
  });

  it('starts a 4:00 AM run on its own date at the first hour of the shift, closed at 5', () => {
    expect(rowsOf(weatherForRun(run('2026-06-04', '4:00 AM', 20), index))).toStrictEqual([
      '2026-06-04 5',
    ]);
  });

  it('returns null when the store lacks any hour the run drove in - the caller decides how loud', () => {
    // 9:30-10:30 PM reaches the 10 PM hour, whose closing row (06-04 23) is absent.
    expect(weatherForRun(run('2026-06-04', '9:30 PM', 60), index)).toBeNull();
  });
});

describe('weatherForDay', () => {
  it('returns the rows closing each hour of earnings day D in shift order: D 5 AM on, then D+1 through 4 AM', () => {
    // Arrange - rows on both sides of each edge of the window, shuffled.
    const index = indexWeatherHours([
      hour('2026-06-05', 5),
      hour('2026-06-05', 4),
      hour('2026-06-04', 23),
      hour('2026-06-05', 0),
      hour('2026-06-04', 5),
      hour('2026-06-04', 4),
    ]);

    // Act
    const hours = weatherForDay('2026-06-04', index);

    // Assert - D 4 AM closes 3-4 AM, the prior shift's last hour; D+1 4 AM
    // closes this shift's last hour; D+1 5 AM belongs to the next shift.
    expect(hours.map((row) => `${row.date} ${String(row.hour)}`)).toEqual([
      '2026-06-04 5',
      '2026-06-04 23',
      '2026-06-05 0',
      '2026-06-05 4',
    ]);
  });

  it('returns an empty list for a day the store knows nothing about', () => {
    expect(weatherForDay('2026-06-04', indexWeatherHours([]))).toEqual([]);
  });
});
