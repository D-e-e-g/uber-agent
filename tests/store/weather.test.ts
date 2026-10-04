import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  loadWeather,
  mergeWeather,
  saveWeather,
  serializeWeather,
} from '../../src/store/weather.js';
import { WeatherHourSchema, type WeatherHour } from '../../src/weather/schema.js';

const WEATHER_HEADER = 'date,hour,temp_f,apparent_f,precip_mm,wind_mph,wmo_code';

// Builder mirrors the weather.csv column order, so each fixture reads like its
// CSV row; parsing through the zod schema catches transcription mistakes at
// Arrange time (same convention as the csv store suite).
function weatherHour(
  date: string,
  hour: number,
  tempF: number,
  apparentF: number,
  precipMm: number,
  windMph: number,
  wmoCode: number,
): WeatherHour {
  return WeatherHourSchema.parse({ date, hour, tempF, apparentF, precipMm, windMph, wmoCode });
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'weather-store-'));
}

describe('serializeWeather', () => {
  it('renders the weather.csv header and column order with plain decimals', () => {
    // Arrange - a rainy evening hour and a freezing, dry, calm night hour.
    const hours = [
      weatherHour('2026-06-03', 19, 68.2, 70.1, 1.4, 9.3, 61),
      weatherHour('2026-01-10', 5, -4.5, -12, 0, 0, 0),
    ];

    // Act
    const text = serializeWeather(hours);

    // Assert - numbers print as JavaScript renders them: no forced ".0", no
    // padding, sign kept, so serialize(parse(x)) reproduces x byte-for-byte.
    expect(text).toBe(
      `${WEATHER_HEADER}\n` +
        '2026-06-03,19,68.2,70.1,1.4,9.3,61\n' +
        '2026-01-10,5,-4.5,-12,0,0,0\n',
    );
  });

  it('renders an empty store as the header alone', () => {
    expect(serializeWeather([])).toBe(`${WEATHER_HEADER}\n`);
  });

  it('refuses a measure it could not read back instead of writing exponent notation', () => {
    // Arrange - String(1e-7) is "1e-7", which the strict decimal parser rejects;
    // failing here keeps a poisoned weather.csv from ever landing on disk.
    const hours = [weatherHour('2026-06-03', 19, 68.2, 70.1, 1e-7, 9.3, 61)];

    // Act + Assert
    expect(() => serializeWeather(hours)).toThrow(/precip_mm.*1e-7/);
  });

  it('refuses two rows addressing the same (date, hour) instead of writing a file load would reject', () => {
    // Arrange - a batch that bypassed mergeWeather carries the 7 PM hour twice.
    const hours = [
      weatherHour('2026-06-03', 19, 68.2, 70.1, 1.4, 9.3, 61),
      weatherHour('2026-06-03', 19, 67.9, 69.8, 2.1, 10.2, 63),
    ];

    // Act + Assert
    expect(() => serializeWeather(hours)).toThrow(/duplicate hour 2026-06-03 19/);
  });
});

describe('round-trip', () => {
  it('load + serialize reproduces a canonical weather.csv byte-for-byte', async () => {
    // Arrange - integer, decimal, zero, and negative measures all in one file.
    const dir = await tempDir();
    const canonical =
      `${WEATHER_HEADER}\n` +
      '2026-06-03,18,72,73.5,0,4,2\n' +
      '2026-06-03,19,68.2,70.1,1.4,9.3,61\n' +
      '2026-06-04,0,-4.5,-12,0.3,15,71\n';
    await writeFile(path.join(dir, 'weather.csv'), canonical);

    // Act
    const hours = await loadWeather(dir);

    // Assert
    expect(serializeWeather(hours)).toBe(canonical);
  });

  it('save + load returns the saved rows unchanged', async () => {
    // Arrange
    const dir = await tempDir();
    const hours = [
      weatherHour('2026-06-03', 18, 72, 73.5, 0, 4, 2),
      weatherHour('2026-06-04', 0, -4.5, -12, 0.3, 15, 71),
    ];

    // Act
    await saveWeather(dir, hours);
    const loaded = await loadWeather(dir);

    // Assert
    expect(loaded).toStrictEqual(hours);
  });
});

describe('loadWeather', () => {
  it('returns no rows when the data dir has no weather.csv yet', async () => {
    // Arrange
    const dir = await tempDir();

    // Act
    const hours = await loadWeather(dir);

    // Assert
    expect(hours).toStrictEqual([]);
  });

  it('rejects an unknown WMO code naming the file and line', async () => {
    // Arrange - 42 is not a code Open-Meteo's archive emits; row sits on line 2.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'weather.csv'),
      `${WEATHER_HEADER}\n2026-06-03,19,68.2,70.1,1.4,9.3,42\n`,
    );

    // Act + Assert
    await expect(loadWeather(dir)).rejects.toThrow(
      /weather\.csv:2: wmoCode: unknown WMO weather code/,
    );
  });

  it('rejects an out-of-range hour naming the file and line', async () => {
    // Arrange - hour 24 is the next day's hour 0; line 3 carries it.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'weather.csv'),
      `${WEATHER_HEADER}\n` +
        '2026-06-03,23,68.2,70.1,1.4,9.3,61\n' +
        '2026-06-03,24,68.2,70.1,1.4,9.3,61\n',
    );

    // Act + Assert
    await expect(loadWeather(dir)).rejects.toThrow(/weather\.csv:3: hour: /);
  });

  it('rejects a non-numeric temperature naming the field instead of reading NaN', async () => {
    // Arrange
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'weather.csv'),
      `${WEATHER_HEADER}\n2026-06-03,19,warm,70.1,1.4,9.3,61\n`,
    );

    // Act + Assert
    await expect(loadWeather(dir)).rejects.toThrow(
      /weather\.csv:2: temp_f is not a number: "warm"/,
    );
  });

  it('rejects a negative precipitation instead of reading it as dry', async () => {
    // Arrange
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'weather.csv'),
      `${WEATHER_HEADER}\n2026-06-03,19,68.2,70.1,-1.4,9.3,61\n`,
    );

    // Act + Assert
    await expect(loadWeather(dir)).rejects.toThrow(
      /weather\.csv:2: precip_mm is not a non-negative number: "-1.4"/,
    );
  });

  it('rejects a row with the wrong field count naming the file and line', async () => {
    // Arrange - line 2 carries 3 fields instead of 7.
    const dir = await tempDir();
    await writeFile(path.join(dir, 'weather.csv'), `${WEATHER_HEADER}\n2026-06-03,19,68.2\n`);

    // Act + Assert
    await expect(loadWeather(dir)).rejects.toThrow(/weather\.csv:2: expected 7 fields, got 3/);
  });

  it('rejects a file whose header does not match the store format', async () => {
    // Arrange
    const dir = await tempDir();
    await writeFile(path.join(dir, 'weather.csv'), 'totally,wrong,header\n');

    // Act + Assert
    await expect(loadWeather(dir)).rejects.toThrow(/weather\.csv:1: unexpected header/);
  });

  it('rejects two rows addressing the same (date, hour) naming both lines', async () => {
    // Arrange - a hand-merged file duplicated the 7 PM hour on lines 2 and 4.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, 'weather.csv'),
      `${WEATHER_HEADER}\n` +
        '2026-06-03,19,68.2,70.1,1.4,9.3,61\n' +
        '2026-06-03,20,66.0,67.5,0.2,8.1,61\n' +
        '2026-06-03,19,69.0,71.0,0,5,3\n',
    );

    // Act + Assert
    await expect(loadWeather(dir)).rejects.toThrow(
      /weather\.csv:4: duplicate hour 2026-06-03 19 \(first seen on line 2\)/,
    );
  });

  it('rethrows an unreadable file instead of presenting it as an empty store', async () => {
    // Arrange - chmod 000: only ENOENT means "no weather yet"; EACCES must
    // abort, or a later merge would republish a store missing every stored hour.
    const dir = await tempDir();
    const file = path.join(dir, 'weather.csv');
    await writeFile(file, `${WEATHER_HEADER}\n`);
    await chmod(file, 0o000);

    // Act + Assert (restore perms so temp cleanup never trips on the file)
    try {
      await expect(loadWeather(dir)).rejects.toThrow(/EACCES|permission denied/);
    } finally {
      await chmod(file, 0o600);
    }
  });
});

describe('mergeWeather', () => {
  it('replaces rows sharing (date, hour), keeps the rest, and sorts by date then hour', () => {
    // Arrange - the re-fetch corrects the 19:00 hour and adds the next day.
    const existing = [
      weatherHour('2026-06-03', 18, 72, 73.5, 0, 4, 2),
      weatherHour('2026-06-03', 19, 68.2, 70.1, 1.4, 9.3, 61),
    ];
    const incoming = [
      weatherHour('2026-06-04', 0, 60, 58, 0, 12, 1),
      weatherHour('2026-06-03', 19, 67.9, 69.8, 2.1, 10.2, 63),
    ];

    // Act
    const merged = mergeWeather(existing, incoming);

    // Assert
    expect(merged).toStrictEqual([
      weatherHour('2026-06-03', 18, 72, 73.5, 0, 4, 2),
      weatherHour('2026-06-03', 19, 67.9, 69.8, 2.1, 10.2, 63),
      weatherHour('2026-06-04', 0, 60, 58, 0, 12, 1),
    ]);
  });

  it('lets the last incoming row win when the incoming batch repeats an hour', () => {
    // Arrange
    const incoming = [
      weatherHour('2026-06-03', 19, 68.2, 70.1, 1.4, 9.3, 61),
      weatherHour('2026-06-03', 19, 67.9, 69.8, 2.1, 10.2, 63),
    ];

    // Act
    const merged = mergeWeather([], incoming);

    // Assert
    expect(merged).toStrictEqual([weatherHour('2026-06-03', 19, 67.9, 69.8, 2.1, 10.2, 63)]);
  });

  it('does not mutate its inputs', () => {
    // Arrange
    const existing = [weatherHour('2026-06-03', 19, 68.2, 70.1, 1.4, 9.3, 61)];
    const incoming = [
      weatherHour('2026-06-03', 19, 67.9, 69.8, 2.1, 10.2, 63),
      weatherHour('2026-06-02', 5, 55, 53, 0, 3, 0),
    ];
    const existingSnapshot = structuredClone(existing);
    const incomingSnapshot = structuredClone(incoming);

    // Act
    mergeWeather(existing, incoming);

    // Assert
    expect(existing).toStrictEqual(existingSnapshot);
    expect(incoming).toStrictEqual(incomingSnapshot);
  });
});

describe('saveWeather', () => {
  it('replaces an existing weather.csv completely and leaves no temp files behind', async () => {
    // Arrange - pre-existing garbage must not survive the save.
    const dir = await tempDir();
    await writeFile(path.join(dir, 'weather.csv'), 'GARBAGE');
    const hours = [weatherHour('2026-06-03', 19, 68.2, 70.1, 1.4, 9.3, 61)];

    // Act
    await saveWeather(dir, hours);

    // Assert
    expect((await readdir(dir)).sort()).toStrictEqual(['weather.csv']);
    expect(await readFile(path.join(dir, 'weather.csv'), 'utf8')).toBe(serializeWeather(hours));
  });

  it('creates a missing data dir on first save', async () => {
    // Arrange - the --data flag may point at a directory that does not exist.
    const dir = path.join(await tempDir(), 'nested', 'data');

    // Act
    await saveWeather(dir, []);

    // Assert
    expect(await readFile(path.join(dir, 'weather.csv'), 'utf8')).toBe(serializeWeather([]));
  });

  it('cleans up the staged temp file when publishing fails', async () => {
    // Arrange - weather.csv exists as a DIRECTORY, so the rename must fail.
    const dir = await tempDir();
    await mkdir(path.join(dir, 'weather.csv'));

    // Act + Assert - the save fails loudly and leaves no .tmp residue behind.
    await expect(saveWeather(dir, [])).rejects.toThrow();
    const leftover = (await readdir(dir)).filter((name) => name.endsWith('.tmp'));
    expect(leftover).toStrictEqual([]);
  });
});
