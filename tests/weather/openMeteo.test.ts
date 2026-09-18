import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { serializeWeather } from '../../src/store/weather.js';
import { fetchWeatherRange, type OpenMeteoFetchLike } from '../../src/weather/openMeteo.js';

// The one real archive response, captured 2026-09-17 with exactly the request
// the client builds for from=2026-06-01, to=2026-06-02: the range widened one
// day each side, plain GMT epochs, Fahrenheit / mph / mm. 96 hours from
// 2026-05-31T00:00Z to 2026-06-03T23:00Z, no nulls.
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'open-meteo-sample.json');
const FIXTURE_RANGE = { from: '2026-06-01', to: '2026-06-02' };
const FIXTURE_REQUEST_URL =
  'https://archive-api.open-meteo.com/v1/archive?latitude=40.74&longitude=-73.9' +
  '&start_date=2026-05-31&end_date=2026-06-03' +
  '&hourly=temperature_2m%2Capparent_temperature%2Cprecipitation%2Cwind_speed_10m%2Cweather_code' +
  '&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=mm' +
  '&timezone=GMT&timeformat=unixtime';

async function loadFixture(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(FIXTURE, 'utf8')) as Record<string, unknown>;
}

type Reading = number | null;
interface ArchiveHour {
  time: number;
  temp?: Reading;
  apparent?: Reading;
  precip?: Reading;
  wind?: Reading;
  code?: Reading;
}

const US_UNITS = {
  time: 'unixtime',
  temperature_2m: '°F',
  apparent_temperature: '°F',
  precipitation: 'mm',
  wind_speed_10m: 'mp/h',
  weather_code: 'wmo code',
};

// `??` would turn an explicit null (the archive's "not published" marker)
// into the default; only an omitted reading takes it.
function readingOr(reading: Reading | undefined, fallback: number): Reading {
  return reading === undefined ? fallback : reading;
}

/** A synthetic archive body in Open-Meteo's column layout. */
function archiveResponse(hours: readonly ArchiveHour[], units = US_UNITS): Record<string, unknown> {
  return {
    hourly_units: units,
    hourly: {
      time: hours.map((hour) => hour.time),
      temperature_2m: hours.map((hour) => readingOr(hour.temp, 60)),
      apparent_temperature: hours.map((hour) => readingOr(hour.apparent, 58)),
      precipitation: hours.map((hour) => readingOr(hour.precip, 0)),
      wind_speed_10m: hours.map((hour) => readingOr(hour.wind, 5)),
      weather_code: hours.map((hour) => readingOr(hour.code, 1)),
    },
  };
}

function okResponse(body: unknown) {
  return { ok: true, status: 200, json: () => Promise.resolve(body) };
}

function stubFetch(body: unknown) {
  return vi.fn<OpenMeteoFetchLike>(() => Promise.resolve(okResponse(body)));
}

// Local epochs used by the synthetic cases (New York).
const JUNE_1_HOUR_2 = 1780293600; // 2026-06-01T06:00Z = 02:00 EDT
const JUNE_3_HOUR_0 = 1780459200; // 2026-06-03T04:00Z = 00:00 EDT, outside FIXTURE_RANGE
const NOV_2_HOUR_1_EDT = 1762059600; // 2025-11-02T05:00Z = 01:00 EDT (first 1 AM)
const NOV_2_HOUR_1_EST = 1762063200; // 2025-11-02T06:00Z = 01:00 EST (second 1 AM)
const MAR_8_HOUR_1_EST = 1772949600; // 2026-03-08T06:00Z = 01:00 EST
const MAR_8_HOUR_3_EDT = 1772953200; // 2026-03-08T07:00Z = 03:00 EDT (02:00 never happens)

describe('fetchWeatherRange', () => {
  it('requests the archive for the market point with GMT epochs, US units, and the range widened one day each side', async () => {
    const fetchFn = stubFetch(await loadFixture());

    await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, { signal?: AbortSignal }];
    expect(url).toBe(FIXTURE_REQUEST_URL);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps the captured archive response to the 48 local hours of the requested dates', async () => {
    const fetchFn = stubFetch(await loadFixture());

    const hours = await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    expect(hours).toHaveLength(48);
    expect(hours[0]).toStrictEqual({
      date: '2026-06-01',
      hour: 0,
      tempF: 66.1,
      apparentF: 64,
      precipMm: 0,
      windMph: 2.6,
      wmoCode: 3,
    });
    expect(hours[2]).toStrictEqual({
      date: '2026-06-01',
      hour: 2,
      tempF: 61.9,
      apparentF: 59.4,
      precipMm: 0,
      windMph: 5.4,
      wmoCode: 3,
    });
    expect(hours[47]).toStrictEqual({
      date: '2026-06-02',
      hour: 23,
      tempF: 66.7,
      apparentF: 64.2,
      precipMm: 0,
      windMph: 2.9,
      wmoCode: 2,
    });
  });

  it('drops the widened hours outside the requested dates', async () => {
    const fetchFn = stubFetch(await loadFixture());

    const hours = await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    const dates = new Set(hours.map((hour) => hour.date));
    expect([...dates]).toEqual(['2026-06-01', '2026-06-02']);
  });

  it('produces rows the weather store accepts as-is', async () => {
    const fetchFn = stubFetch(await loadFixture());

    const hours = await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    expect(serializeWeather(hours).trimEnd().split('\n')).toHaveLength(49);
  });

  it('normalizes a -0 reading to 0 so a reloaded store compares strictly equal', async () => {
    const fetchFn = stubFetch(archiveResponse([{ time: JUNE_1_HOUR_2, precip: -0, wind: -0 }]));

    const [hour] = await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    expect(Object.is(hour?.precipMm, 0)).toBe(true);
    expect(Object.is(hour?.windMph, 0)).toBe(true);
  });

  it('keeps the first reading when fall-back repeats local hour 1', async () => {
    const fetchFn = stubFetch(
      archiveResponse([
        { time: NOV_2_HOUR_1_EDT, temp: 50 },
        { time: NOV_2_HOUR_1_EST, temp: 40 },
      ]),
    );

    const hours = await fetchWeatherRange({ from: '2025-11-02', to: '2025-11-02', fetchFn });

    expect(hours.map((hour) => [hour.date, hour.hour, hour.tempF])).toEqual([
      ['2025-11-02', 1, 50],
    ]);
  });

  it('leaves the spring-forward gap empty instead of inventing hour 2', async () => {
    const fetchFn = stubFetch(
      archiveResponse([{ time: MAR_8_HOUR_1_EST }, { time: MAR_8_HOUR_3_EDT }]),
    );

    const hours = await fetchWeatherRange({ from: '2026-03-08', to: '2026-03-08', fetchFn });

    expect(hours.map((hour) => hour.hour)).toEqual([1, 3]);
  });

  it('refuses a response with no hourly block, naming the missing field', async () => {
    const fetchFn = stubFetch({ hourly_units: US_UNITS });

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /Open-Meteo response rejected: hourly:/,
    );
  });

  it('refuses a non-numeric reading, naming the column and index', async () => {
    const body = archiveResponse([{ time: JUNE_1_HOUR_2 }]) as {
      hourly: { temperature_2m: unknown[] };
    };
    body.hourly.temperature_2m[0] = 'warm';
    const fetchFn = stubFetch(body);

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /hourly\.temperature_2m\.0/,
    );
  });

  it('refuses hourly columns of unequal length', async () => {
    const body = archiveResponse([{ time: JUNE_1_HOUR_2 }, { time: JUNE_3_HOUR_0 }]) as {
      hourly: { precipitation: number[] };
    };
    body.hourly.precipitation = [0];
    const fetchFn = stubFetch(body);

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /precipitation has 1 readings for 2 times/,
    );
  });

  it('refuses a null reading inside the range, naming the hour the archive has not published', async () => {
    const fetchFn = stubFetch(archiveResponse([{ time: JUNE_1_HOUR_2, precip: null }]));

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /no precipitation reading for 2026-06-01 hour 2/,
    );
  });

  it('ignores a null reading in the widened hours outside the range', async () => {
    const fetchFn = stubFetch(
      archiveResponse([{ time: JUNE_1_HOUR_2 }, { time: JUNE_3_HOUR_0, temp: null }]),
    );

    const hours = await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    expect(hours.map((hour) => [hour.date, hour.hour])).toEqual([['2026-06-01', 2]]);
  });

  it('refuses a WMO code the schema does not know, naming the hour', async () => {
    const fetchFn = stubFetch(archiveResponse([{ time: JUNE_1_HOUR_2, code: 42 }]));

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /reading for 2026-06-01 hour 2 rejected: wmoCode:/,
    );
  });

  it('refuses a response in the wrong units instead of storing Celsius as Fahrenheit', async () => {
    const fetchFn = stubFetch(
      archiveResponse([{ time: JUNE_1_HOUR_2 }], { ...US_UNITS, temperature_2m: '°C' }),
    );

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /temperature_2m in °C, expected °F/,
    );
  });

  it('refuses a non-ok response with its status and reason', async () => {
    const fetchFn = vi.fn<OpenMeteoFetchLike>(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ reason: 'Bad Request', error: true }),
      }),
    );

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /HTTP 400: Bad Request/,
    );
  });

  it('refuses a body that is not JSON', async () => {
    const fetchFn = vi.fn<OpenMeteoFetchLike>(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      }),
    );

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /Open-Meteo response is not JSON: Unexpected token </,
    );
  });

  it('reports a failed request instead of leaking a bare fetch error', async () => {
    const fetchFn = vi.fn<OpenMeteoFetchLike>(() => Promise.reject(new Error('ECONNRESET')));

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /Open-Meteo request failed: ECONNRESET/,
    );
  });

  it.each([
    ['2026-06-03', '2026-06-01', /to 2026-06-01 precedes from 2026-06-03/],
    ['2026-6-1', '2026-06-02', /from:/],
    ['2026-06-01', '2026-02-30', /to:/],
  ])('refuses the range %s..%s before touching the network', async (from, to, message) => {
    const fetchFn = stubFetch(await loadFixture());

    await expect(fetchWeatherRange({ from, to, fetchFn })).rejects.toThrow(message);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
