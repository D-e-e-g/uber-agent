import { describe, expect, it } from 'vitest';
import {
  DAY_START_MIN,
  MINUTES_PER_DAY,
  clockTimeToMinutes,
  daySortMinutes,
} from '../src/dayBoundary.js';

// The app's earnings day starts at 4:00 AM on the market clock (D10, the
// Task 4 spike): a 3:59 AM row belongs to the evening before. One module owns
// the constant, so the store's sort, the weather join's dating, the read
// model's gaps and the web normalizer can never disagree about the day.

describe('the 4 AM day boundary (unit: day identity)', () => {
  it('starts the earnings day at 4:00 AM and counts 1440 minutes in a day', () => {
    expect(DAY_START_MIN).toBe(240);
    expect(MINUTES_PER_DAY).toBe(1440);
  });

  it.each([
    ['4:18 PM', 978],
    ['12:05 AM', 5],
    ['12:30 PM', 750],
    ['12:00 AM', 0],
    ['11:59 PM', 1439],
  ])('reads the clock label %s as %i minutes since midnight', (label, minutes) => {
    expect(clockTimeToMinutes(label)).toBe(minutes);
  });

  it.each([
    ['3:59 AM', 1679],
    ['4:00 AM', 240],
    ['11:59 PM', 1439],
    ['12:05 AM', 1445],
    ['5:01 AM', 301],
  ])('sorts %s at %i minutes within its earnings day', (label, sortMinutes) => {
    expect(daySortMinutes(label)).toBe(sortMinutes);
  });

  it('the small hours follow the evening: 3:59 AM sorts after 11:59 PM, 4:00 AM sorts before 4:01 AM and before everything in the evening', () => {
    // Arrange
    const labels = ['11:59 PM', '3:59 AM', '4:01 AM', '7:38 PM', '4:00 AM', '12:00 AM'];

    // Act
    const sorted = [...labels].sort((a, b) => daySortMinutes(a) - daySortMinutes(b));

    // Assert
    expect(sorted).toStrictEqual([
      '4:00 AM',
      '4:01 AM',
      '7:38 PM',
      '11:59 PM',
      '12:00 AM',
      '3:59 AM',
    ]);
  });
});
