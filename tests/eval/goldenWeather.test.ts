import { describe, expect, it } from 'vitest';
import {
  compareWeather,
  formatWeatherGaps,
  formatWeatherSummary,
} from '../../src/eval/goldenWeather.js';
import { fullDayHours, makeDay, makeRun, withoutHour } from './fixtures.js';

// The weather half of the golden verdict: a run without its hour and an
// earnings day without its full shift window are named FAILs, never skips.

// Earnings day 2026-06-03 spans 06-03 from the 6 AM cutoff through 06-04
// before it, so the two calendar dates cover it in full.
const TWO_DAYS = fullDayHours(['2026-06-03', '2026-06-04']);
const eveningRun = makeRun();
const spilloverRun = makeRun({ startTime: '12:46 AM', merchant: 'Late Merchant' });
const runs = [eveningRun, spilloverRun];
const days = [makeDay()];

describe('compareWeather', () => {
  it('passes when every run finds its hour and every earnings day has all 24 shift hours', () => {
    // Act
    const weather = compareWeather(runs, days, TWO_DAYS);

    // Assert
    expect(weather).toStrictEqual({
      pass: true,
      hourCount: 48,
      runsTotal: 2,
      runsJoined: 2,
      unjoined: [],
      spilloverCount: 1,
      daysTotal: 1,
      daysCovered: 1,
      shortDays: [],
    });
  });

  it('fails naming the run and the (date, hour) it looked up when that hour is missing', () => {
    // Arrange - the 12:46 AM run of earnings day 06-03 lives at 06-04 hour 0.
    const hours = withoutHour(TWO_DAYS, '2026-06-04', 0);

    // Act
    const weather = compareWeather(runs, days, hours);

    // Assert - the run's hour is inside its day's window, so the day is short too.
    expect(weather.pass).toBe(false);
    expect(weather.unjoined).toStrictEqual([
      'run 2026-06-03 12:46 AM Late Merchant -> no weather for 2026-06-04 0',
    ]);
    expect(weather.runsJoined).toBe(1);
    expect(weather.shortDays).toStrictEqual(['day 2026-06-03: 23/24 hours']);
  });

  it('fails on an earnings day missing an hour no run started in', () => {
    // Arrange - 06-04 3 AM sits in earnings day 06-03's window; no run there.
    const hours = withoutHour(TWO_DAYS, '2026-06-04', 3);

    // Act
    const weather = compareWeather(runs, days, hours);

    // Assert
    expect(weather.pass).toBe(false);
    expect(weather.unjoined).toStrictEqual([]);
    expect(weather.shortDays).toStrictEqual(['day 2026-06-03: 23/24 hours']);
    expect(weather.daysCovered).toBe(0);
  });

  it('reports an earnings day with no weather at all as 0/24', () => {
    // Act
    const weather = compareWeather(
      runs,
      [makeDay(), makeDay({ date: '2026-06-05', dayOfWeek: 'Fri' })],
      TWO_DAYS,
    );

    // Assert
    expect(weather.shortDays).toStrictEqual(['day 2026-06-05: 0/24 hours']);
    expect(weather.daysCovered).toBe(1);
  });

  it('fails with 0/0 joined and no spillover when there is no weather for any run', () => {
    // Act
    const weather = compareWeather(runs, days, []);

    // Assert
    expect(weather.pass).toBe(false);
    expect(weather.hourCount).toBe(0);
    expect(weather.runsJoined).toBe(0);
    expect(weather.unjoined).toHaveLength(2);
  });
});

describe('formatWeatherSummary / formatWeatherGaps', () => {
  it('prints counts on one line and no gap lines on a pass', () => {
    // Act
    const weather = compareWeather(runs, days, TWO_DAYS);

    // Assert
    expect(formatWeatherSummary(weather)).toBe(
      'Weather: 48 stored hours; runs joined 2/2 (1 spillover -> next calendar date); days fully covered 1/1',
    );
    expect(formatWeatherGaps(weather)).toStrictEqual([]);
  });

  it('lists every unjoined run and short day under their headings on a fail', () => {
    // Act
    const weather = compareWeather(runs, days, withoutHour(TWO_DAYS, '2026-06-04', 0));

    // Assert
    expect(formatWeatherGaps(weather)).toStrictEqual([
      'Runs without weather:',
      '  run 2026-06-03 12:46 AM Late Merchant -> no weather for 2026-06-04 0',
      'Earnings days missing hours:',
      '  day 2026-06-03: 23/24 hours',
    ]);
  });
});
