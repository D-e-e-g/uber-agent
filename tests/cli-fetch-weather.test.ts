import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/cli.js';
import { loadWeather, WEATHER_FILE } from '../src/store/weather.js';
import { fetchWeather } from '../src/weather/fetchWeather.js';
import type { OpenMeteoFetchLike } from '../src/weather/openMeteo.js';

// The fetch-weather command through its real path: real data dir on disk,
// real store load/merge/save, the real archive client - only the network is
// stubbed, with the one committed real response (local 2026-06-01..02).

const FIXTURE = path.join(import.meta.dirname, 'weather', 'fixtures', 'open-meteo-sample.json');

const DAYS_HEADER =
  'date,day_of_week,online_min,active_min,uber_trip_count,completed_runs,net_fare,other_earnings,tip,total\n';
const JUNE_1_DAY = '2026-06-01,Mon,200,150,2,2,25.5,0.0,5.0,30.5\n';

async function makeDataDir(daysCsv?: string): Promise<string> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-weather-data-'));
  if (daysCsv !== undefined) await writeFile(path.join(dataDir, 'days.csv'), daysCsv);
  return dataDir;
}

async function fixtureFetch() {
  const body: unknown = JSON.parse(await readFile(FIXTURE, 'utf8'));
  return vi.fn<OpenMeteoFetchLike>(() =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }),
  );
}

function requestedUrl(fetchFn: Awaited<ReturnType<typeof fixtureFetch>>): URL {
  const [url] = fetchFn.mock.calls[0] as [string, unknown];
  return new URL(url);
}

describe('fetchWeather', () => {
  it('defaults the range to the stored days plus one spillover day and writes weather.csv', async () => {
    // Arrange - the store holds one earnings day; its 4 AM spillover hours
    // land on the next calendar date, so the default range must reach Jun 2.
    const dataDir = await makeDataDir(DAYS_HEADER + JUNE_1_DAY);
    const fetchFn = await fixtureFetch();

    // Act
    const result = await fetchWeather({ dataDir, range: null, fetchFn });

    // Assert - the report names the resolved range and the file written.
    expect(result.report).toBe(
      `Fetched 48 hourly rows for 2026-06-01..2026-06-02 -> ${path.join(dataDir, WEATHER_FILE)}`,
    );
    const stored = await loadWeather(dataDir);
    expect(stored).toHaveLength(48);
    expect(stored[0]).toMatchObject({ date: '2026-06-01', hour: 0 });
    expect(stored[47]).toMatchObject({ date: '2026-06-02', hour: 23 });
    // The client pads the local range one UTC day each side.
    expect(requestedUrl(fetchFn).searchParams.get('start_date')).toBe('2026-05-31');
    expect(requestedUrl(fetchFn).searchParams.get('end_date')).toBe('2026-06-03');
  });

  it('honors an explicit range literally, even on an empty store', async () => {
    // Arrange - no days.csv at all: an explicit range needs no store.
    const dataDir = await makeDataDir();
    const fetchFn = await fixtureFetch();

    // Act
    const result = await fetchWeather({
      dataDir,
      range: { from: '2026-06-01', to: '2026-06-02' },
      fetchFn,
    });

    // Assert - no spillover day is added to a range the driver spelled out.
    expect(result.report).toContain('Fetched 48 hourly rows for 2026-06-01..2026-06-02');
    expect(requestedUrl(fetchFn).searchParams.get('end_date')).toBe('2026-06-03');
    expect(await loadWeather(dataDir)).toHaveLength(48);
  });

  it('merges into an existing weather.csv - refetched hours replace, other hours survive', async () => {
    // Arrange - a stored hour outside the fetched range and a stale hour inside it.
    const dataDir = await makeDataDir();
    await writeFile(
      path.join(dataDir, WEATHER_FILE),
      'date,hour,temp_f,apparent_f,precip_mm,wind_mph,wmo_code\n' +
        '2026-05-20,5,50.0,48.0,0.0,3.0,0\n' +
        '2026-06-01,0,-40.0,-40.0,0.0,0.0,0\n',
    );
    const fetchFn = await fixtureFetch();

    // Act
    await fetchWeather({ dataDir, range: { from: '2026-06-01', to: '2026-06-02' }, fetchFn });

    // Assert
    const stored = await loadWeather(dataDir);
    expect(stored).toHaveLength(49);
    expect(stored[0]).toMatchObject({ date: '2026-05-20', hour: 5, tempF: 50 });
    expect(stored[1]).toMatchObject({ date: '2026-06-01', hour: 0 });
    expect(stored[1]?.tempF).not.toBe(-40);
  });

  it('refuses an empty store without an explicit range, before any network call', async () => {
    // Arrange
    const dataDir = await makeDataDir();
    const fetchFn = await fixtureFetch();

    // Act + Assert - names the store it looked in and the way out.
    await expect(fetchWeather({ dataDir, range: null, fetchFn })).rejects.toThrow(
      new RegExp(`no days in ${dataDir}.*--from.*--to`),
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('writes nothing when the archive refuses the range', async () => {
    // Arrange - the archive's own error envelope (HTTP 400).
    const dataDir = await makeDataDir(DAYS_HEADER + JUNE_1_DAY);
    const fetchFn = vi.fn<OpenMeteoFetchLike>(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: true, reason: 'end_date is out of range' }),
      }),
    );

    // Act + Assert - the archive quotes the padded end_date, a date nobody
    // typed, so the refusal names the local range and the padded days sent.
    await expect(fetchWeather({ dataDir, range: null, fetchFn })).rejects.toThrow(
      'Open-Meteo request for local 2026-06-01..2026-06-02 (sent padded as UTC days ' +
        '2026-05-31..2026-06-03) failed with HTTP 400: end_date is out of range',
    );
    expect(await readdir(dataDir)).toEqual(['days.csv']);
  });
});

describe('parseArgs - fetch-weather', () => {
  it('defaults to the live store with no explicit range', () => {
    expect(parseArgs(['fetch-weather'])).toEqual({
      command: 'fetch-weather',
      dataDir: path.resolve('data'),
      range: null,
    });
  });

  it('honors --data, --from and --to', () => {
    expect(
      parseArgs([
        'fetch-weather',
        '--from',
        '2026-06-01',
        '--to',
        '2026-06-09',
        '--data',
        'golden',
      ]),
    ).toEqual({
      command: 'fetch-weather',
      dataDir: path.resolve('golden'),
      range: { from: '2026-06-01', to: '2026-06-09' },
    });
  });

  it('rejects half a range, positionals, and flags that belong to other commands', () => {
    expect(() => parseArgs(['fetch-weather', '--from', '2026-06-01'])).toThrow(/usage/);
    expect(() => parseArgs(['fetch-weather', '--to', '2026-06-01'])).toThrow(/usage/);
    expect(() => parseArgs(['fetch-weather', '--from'])).toThrow(/usage/);
    expect(() => parseArgs(['fetch-weather', '--from', '--to'])).toThrow(/usage/);
    expect(() => parseArgs(['fetch-weather', 'golden-week'])).toThrow(/usage/);
    expect(() => parseArgs(['fetch-weather', '--cache', 'x'])).toThrow(/usage/);
    expect(() => parseArgs(['fetch-weather', '--cache-only'])).toThrow(/usage/);
  });

  it('rejects --from/--to on every other command', () => {
    expect(() => parseArgs(['ingest', 'golden-week', '--from', '2026-06-01'])).toThrow(/usage/);
    expect(() => parseArgs(['eval-golden', '--to', '2026-06-01'])).toThrow(/usage/);
    expect(() => parseArgs(['show-cache', '--from', '2026-06-01', '--to', '2026-06-02'])).toThrow(
      /usage/,
    );
    expect(() => parseArgs(['extract', 'x', '--from', '2026-06-01'])).toThrow(/usage/);
  });
});
