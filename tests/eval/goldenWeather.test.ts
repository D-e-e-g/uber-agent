import { describe, expect, it } from 'vitest';
import {
  compareWeather,
  formatWeatherGaps,
  formatWeatherSummary,
} from '../../src/eval/goldenWeather.js';
import { fullDayHours, makeDay, makeRun, withoutHour } from './fixtures.js';

// The weather half of the golden verdict: a run without the hours it drove
// in and an earnings day without its full shift window are named FAILs,
// never skips.

// Earnings day 2026-06-03's shift (4 AM 06-03 to 4 AM 06-04) is described by
// the rows closing its hours, 06-03 5 AM through 06-04 4 AM, so the two
// calendar dates cover it in full. makeRun drives 30 minutes: the evening
// run 7:02-7:32 PM (row 06-03 20), the spillover run 12:46-1:16 AM on 06-04
// (rows 06-04 1 and 2).
const TWO_DAYS = fullDayHours(['2026-06-03', '2026-06-04']);
const eveningRun = makeRun();
const spilloverRun = makeRun({ startTime: '12:46 AM', merchant: 'Late Merchant' });
const runs = [eveningRun, spilloverRun];
const days = [makeDay()];

describe('compareWeather', () => {
  it('passes when every run finds the hours it drove in and every earnings day has all 24', () => {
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

  it('fails naming the run and the (date, hour) it drove in that the store lacks', () => {
    // Arrange - the 12:46 AM run of earnings day 06-03 drove 12:46-1:16 AM on
    // 06-04; the row closing its 12 AM hour is 06-04 1.
    const hours = withoutHour(TWO_DAYS, '2026-06-04', 1);

    // Act
    const weather = compareWeather(runs, days, hours);

    // Assert - the run's hour is inside its day's window, so the day is short too.
    expect(weather.pass).toBe(false);
    expect(weather.unjoined).toStrictEqual([
      'run 2026-06-03 12:46 AM Late Merchant -> no weather for 2026-06-04 1',
    ]);
    expect(weather.runsJoined).toBe(1);
    expect(weather.shortDays).toStrictEqual(['day 2026-06-03: 23/24 hours']);
  });

  it('names every missing hour of a run that drove through several', () => {
    // Act
    const weather = compareWeather(
      runs,
      days,
      withoutHour(withoutHour(TWO_DAYS, '2026-06-04', 1), '2026-06-04', 2),
    );

    // Assert
    expect(weather.unjoined).toStrictEqual([
      'run 2026-06-03 12:46 AM Late Merchant -> no weather for 2026-06-04 1, 2026-06-04 2',
    ]);
  });

  it('fails on an earnings day missing an hour no run drove in', () => {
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
    const weather = compareWeather(runs, days, withoutHour(TWO_DAYS, '2026-06-04', 1));

    // Assert
    expect(formatWeatherGaps(weather)).toStrictEqual([
      'Runs without weather:',
      '  run 2026-06-03 12:46 AM Late Merchant -> no weather for 2026-06-04 1',
      'Earnings days missing hours:',
      '  day 2026-06-03: 23/24 hours',
    ]);
  });
});
