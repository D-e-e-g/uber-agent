import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { serializeWeather } from '../../src/store/weather.js';
import { fetchWeatherRange, type OpenMeteoFetchLike } from '../../src/weather/openMeteo.js';
import { HOURS_PER_DAY } from '../../src/weather/schema.js';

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

/** The archive body as the fixture and the synthetic cases shape it. */
type HourlyColumn =
  | 'time'
  | 'temperature_2m'
  | 'apparent_temperature'
  | 'precipitation'
  | 'wind_speed_10m'
  | 'weather_code';
interface ArchiveBody {
  utc_offset_seconds: number;
  hourly_units: Record<string, string>;
  hourly: Record<HourlyColumn, unknown[]>;
}

async function loadFixture(): Promise<ArchiveBody> {
  return JSON.parse(await readFile(FIXTURE, 'utf8')) as ArchiveBody;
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
type ReadingField = Exclude<keyof ArchiveHour, 'time'>;

/** The UTC days the client requests for a range: one day of padding each side. */
interface RequestWindow {
  startDate: string;
  endDate: string;
}
const FIXTURE_WINDOW: RequestWindow = { startDate: '2026-05-31', endDate: '2026-06-03' };
const NOVEMBER_WINDOW: RequestWindow = { startDate: '2025-11-01', endDate: '2025-11-03' };
const MARCH_WINDOW: RequestWindow = { startDate: '2026-03-07', endDate: '2026-03-09' };

const US_UNITS = {
  time: 'unixtime',
  temperature_2m: '°F',
  apparent_temperature: '°F',
  precipitation: 'mm',
  wind_speed_10m: 'mp/h',
  weather_code: 'wmo code',
};

const SECONDS_PER_HOUR = 3600;
const MS_PER_DAY = 86_400_000;

/** Every hour of the window's UTC days, as the archive lists them for GMT. */
function utcEpochGrid({ startDate, endDate }: RequestWindow): number[] {
  const firstMs = Date.parse(`${startDate}T00:00:00Z`);
  const days = (Date.parse(`${endDate}T00:00:00Z`) - firstMs) / MS_PER_DAY + 1;
  return Array.from(
    { length: days * HOURS_PER_DAY },
    (_, index) => firstMs / 1000 + index * SECONDS_PER_HOUR,
  );
}

// `??` would turn an explicit null (the archive's "not published" marker)
// into the default; only an omitted reading takes it.
function readingOr(reading: Reading | undefined, fallback: number): Reading {
  return reading === undefined ? fallback : reading;
}

/** A synthetic archive body in Open-Meteo's column layout: the full GMT grid
 * for `window` with bland default readings, `overrides` applied at their epochs. */
function archiveResponse(
  window: RequestWindow,
  overrides: readonly ArchiveHour[] = [],
  units: Record<string, string> = US_UNITS,
): ArchiveBody {
  const times = utcEpochGrid(window);
  for (const override of overrides) {
    if (!times.includes(override.time)) {
      throw new Error(`override epoch ${String(override.time)} is outside the window`);
    }
  }
  const column = (field: ReadingField, fallback: number): Reading[] =>
    times.map((time) => readingOr(overrides.find((hour) => hour.time === time)?.[field], fallback));
  return {
    utc_offset_seconds: 0,
    hourly_units: units,
    hourly: {
      time: times,
      temperature_2m: column('temp', 60),
      apparent_temperature: column('apparent', 58),
      precipitation: column('precip', 0),
      wind_speed_10m: column('wind', 5),
      weather_code: column('code', 1),
    },
  };
}

function okResponse(body: unknown) {
  return { ok: true, status: 200, json: () => Promise.resolve(body) };
}

function stubFetch(body: unknown) {
  return vi.fn<OpenMeteoFetchLike>(() => Promise.resolve(okResponse(body)));
}

function hoursOnly(hours: readonly { hour: number }[]): number[] {
  return hours.map((hour) => hour.hour);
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
    const fetchFn = stubFetch(
      archiveResponse(FIXTURE_WINDOW, [{ time: JUNE_1_HOUR_2, precip: -0, wind: -0 }]),
    );

    const hours = await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    const hour = hours.find((candidate) => candidate.date === '2026-06-01' && candidate.hour === 2);
    expect(Object.is(hour?.precipMm, 0)).toBe(true);
    expect(Object.is(hour?.windMph, 0)).toBe(true);
  });

  it('keeps the first reading when fall-back repeats local hour 1', async () => {
    const fetchFn = stubFetch(
      archiveResponse(NOVEMBER_WINDOW, [
        { time: NOV_2_HOUR_1_EDT, temp: 50 },
        { time: NOV_2_HOUR_1_EST, temp: 40 },
      ]),
    );

    const hours = await fetchWeatherRange({ from: '2025-11-02', to: '2025-11-02', fetchFn });

    expect(hoursOnly(hours)).toEqual(Array.from({ length: 24 }, (_, hour) => hour));
    expect(hours.find((hour) => hour.hour === 1)?.tempF).toBe(50);
  });

  it('leaves the spring-forward gap empty instead of inventing hour 2', async () => {
    const fetchFn = stubFetch(
      archiveResponse(MARCH_WINDOW, [
        { time: MAR_8_HOUR_1_EST, temp: 30 },
        { time: MAR_8_HOUR_3_EDT, temp: 32 },
      ]),
    );

    const hours = await fetchWeatherRange({ from: '2026-03-08', to: '2026-03-08', fetchFn });

    expect(hoursOnly(hours)).toEqual([0, 1, ...Array.from({ length: 21 }, (_, i) => i + 3)]);
    expect(hours.map((hour) => hour.tempF).slice(0, 3)).toEqual([60, 30, 32]);
  });

  it('refuses a response with no hourly block, naming the missing field', async () => {
    const fetchFn = stubFetch({ utc_offset_seconds: 0, hourly_units: US_UNITS });

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /Open-Meteo response rejected: hourly:/,
    );
  });

  it('refuses a non-numeric reading, naming the column and index', async () => {
    const body = archiveResponse(FIXTURE_WINDOW);
    body.hourly.temperature_2m[0] = 'warm';
    const fetchFn = stubFetch(body);

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /hourly\.temperature_2m\.0/,
    );
  });

  it('refuses hourly columns of unequal length', async () => {
    const body = archiveResponse(FIXTURE_WINDOW);
    body.hourly.precipitation = body.hourly.precipitation.slice(1);
    const fetchFn = stubFetch(body);

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /precipitation has 95 readings for 96 times/,
    );
  });

  it('refuses a null reading inside the range, naming the hour the archive has not published', async () => {
    const fetchFn = stubFetch(
      archiveResponse(FIXTURE_WINDOW, [{ time: JUNE_1_HOUR_2, precip: null }]),
    );

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /no precipitation reading for 2026-06-01 hour 2/,
    );
  });

  it('ignores a null reading in the widened hours outside the range', async () => {
    const fetchFn = stubFetch(
      archiveResponse(FIXTURE_WINDOW, [{ time: JUNE_3_HOUR_0, temp: null }]),
    );

    const hours = await fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn });

    expect(hours).toHaveLength(48);
  });

  it('refuses a WMO code the schema does not know, naming the hour', async () => {
    const fetchFn = stubFetch(archiveResponse(FIXTURE_WINDOW, [{ time: JUNE_1_HOUR_2, code: 42 }]));

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /reading for 2026-06-01 hour 2 rejected: wmoCode:/,
    );
  });

  it('refuses a truncated archive answer instead of storing a partial day', async () => {
    const body = await loadFixture();
    body.hourly = Object.fromEntries(
      Object.entries(body.hourly).map(([field, column]) => [field, column.slice(0, 40)]),
    ) as ArchiveBody['hourly'];
    const fetchFn = stubFetch(body);

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /expected 96 hourly epochs from 2026-05-31T00:00Z, got 40/,
    );
  });

  it('refuses epochs that leave the GMT hourly grid, naming the index', async () => {
    const body = await loadFixture();
    body.hourly.time = body.hourly.time.map((epoch, index) =>
      index === 5 ? (epoch as number) + 1 : epoch,
    );
    const fetchFn = stubFetch(body);

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /epoch at index 5 is 1780203601, expected 1780203600/,
    );
  });

  it('refuses a response the archive did not slice in GMT', async () => {
    const body = await loadFixture();
    body.utc_offset_seconds = -14400;
    const fetchFn = stubFetch(body);

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /utc_offset_seconds:/,
    );
  });

  it('refuses a response in the wrong units instead of storing Celsius as Fahrenheit', async () => {
    const fetchFn = stubFetch(
      archiveResponse(FIXTURE_WINDOW, [], { ...US_UNITS, temperature_2m: '°C' }),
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

  it('keeps the HTTP status when a non-ok response carries no JSON body', async () => {
    const fetchFn = vi.fn<OpenMeteoFetchLike>(() =>
      Promise.resolve({
        ok: false,
        status: 502,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      }),
    );

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /HTTP 502: no reason given/,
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

  it('names the timeout when the archive hangs', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    const fetchFn = vi.fn<OpenMeteoFetchLike>(() => Promise.reject(timeout));

    await expect(fetchWeatherRange({ ...FIXTURE_RANGE, fetchFn })).rejects.toThrow(
      /Open-Meteo request timed out after 30000ms/,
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
