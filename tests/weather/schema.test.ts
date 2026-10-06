import { describe, expect, it } from 'vitest';
import { classifyWmoCode, WeatherHourSchema } from '../../src/weather/schema.js';

// One hour of market weather as Open-Meteo's archive reports it (Fahrenheit,
// mph, mm) - the shape every weather.csv row must satisfy.
const rainyHour = {
  date: '2026-06-03',
  hour: 19,
  tempF: 68.2,
  apparentF: 70.1,
  precipMm: 1.4,
  windMph: 9.3,
  wmoCode: 61,
};

describe('WeatherHourSchema', () => {
  it('accepts a real hourly row', () => {
    const result = WeatherHourSchema.safeParse(rainyHour);
    expect(result.success).toBe(true);
  });

  it('accepts sub-zero temperatures and a dry, calm hour', () => {
    const result = WeatherHourSchema.safeParse({
      ...rainyHour,
      tempF: -4.5,
      apparentF: -12,
      precipMm: 0,
      windMph: 0,
      wmoCode: 0,
    });
    expect(result.success).toBe(true);
  });

  it.each([-1, 24, 12.5])('rejects hour %s outside the 0-23 local-hour range', (hour) => {
    const result = WeatherHourSchema.safeParse({ ...rainyHour, hour });
    expect(result.success).toBe(false);
  });

  it('rejects an impossible calendar date instead of letting it roll over', () => {
    const result = WeatherHourSchema.safeParse({ ...rainyHour, date: '2026-02-31' });
    expect(result.success).toBe(false);
  });

  it('rejects a date that is not YYYY-MM-DD', () => {
    const result = WeatherHourSchema.safeParse({ ...rainyHour, date: '6/3/2026' });
    expect(result.success).toBe(false);
  });

  it.each(['precipMm', 'windMph'])('rejects a negative %s', (field) => {
    const result = WeatherHourSchema.safeParse({ ...rainyHour, [field]: -0.1 });
    expect(result.success).toBe(false);
  });

  it('rejects a non-finite temperature', () => {
    const result = WeatherHourSchema.safeParse({ ...rainyHour, tempF: Number.POSITIVE_INFINITY });
    expect(result.success).toBe(false);
  });

  it('rejects a non-integer WMO code', () => {
    const result = WeatherHourSchema.safeParse({ ...rainyHour, wmoCode: 61.5 });
    expect(result.success).toBe(false);
  });

  it.each([4, 50, 100, -1])('rejects unknown WMO code %s with a named message', (wmoCode) => {
    const result = WeatherHourSchema.safeParse({ ...rainyHour, wmoCode });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message)).toContainEqual(
        expect.stringMatching(/WMO/),
      );
    }
  });
});

describe('classifyWmoCode', () => {
  // Every code Open-Meteo's archive can emit, with the condition class the
  // driver's questions reason about. Drizzle (51-57, freezing included) is its
  // own class, never rain: the archive's drizzle hours are model output that
  // stations have measured dry. Freezing rain counts as rain (it is wet on the
  // road); snow grains and snow showers count as snow.
  it.each([
    [0, 'clear'],
    [1, 'clear'],
    [2, 'cloudy'],
    [3, 'cloudy'],
    [45, 'fog'],
    [48, 'fog'],
    [51, 'drizzle'],
    [53, 'drizzle'],
    [55, 'drizzle'],
    [56, 'drizzle'],
    [57, 'drizzle'],
    [61, 'rain'],
    [63, 'rain'],
    [65, 'rain'],
    [66, 'rain'],
    [67, 'rain'],
    [71, 'snow'],
    [73, 'snow'],
    [75, 'snow'],
    [77, 'snow'],
    [80, 'rain'],
    [81, 'rain'],
    [82, 'rain'],
    [85, 'snow'],
    [86, 'snow'],
    [95, 'storm'],
    [96, 'storm'],
    [99, 'storm'],
  ])('classifies WMO code %s as %s', (code, condition) => {
    expect(classifyWmoCode(code)).toBe(condition);
  });

  it('throws on a code outside the known set, naming the code', () => {
    expect(() => classifyWmoCode(42)).toThrow(/unknown WMO weather code 42/);
  });

  it('classifies every code the schema accepts, so validated rows never throw', () => {
    // Arrange - the schema is the single source of truth for legal codes.
    const legalCodes = Array.from({ length: 100 }, (_, code) => code).filter(
      (code) => WeatherHourSchema.safeParse({ ...rainyHour, wmoCode: code }).success,
    );

    // Assert
    expect(legalCodes).toHaveLength(28);
    for (const code of legalCodes) {
      expect(() => classifyWmoCode(code)).not.toThrow();
    }
  });
});
