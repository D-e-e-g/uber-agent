import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DayMinutesRowSchema,
  loadMinutes,
  mergeMinutes,
  MINUTES_FILE,
  minutesByDate,
  saveMinutes,
  serializeMinutes,
  type DayMinutesRow,
} from '../../src/store/minutes.js';

const MINUTES_HEADER = 'date,online_min,active_min';

// Builder mirrors the minutes.csv column order; parsing through the zod schema
// catches transcription mistakes at Arrange time (weather store convention).
function dayMinutes(date: string, onlineMin: number, activeMin: number): DayMinutesRow {
  return DayMinutesRowSchema.parse({ date, onlineMin, activeMin });
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'minutes-store-'));
}

describe('DayMinutesRowSchema', () => {
  it('refuses active minutes above online minutes with the day summary rule', () => {
    expect(() =>
      DayMinutesRowSchema.parse({ date: '2026-06-02', onlineMin: 165, activeMin: 190 }),
    ).toThrow(/active minutes cannot exceed online minutes/);
  });

  it('refuses more minutes than a day holds: 1900 typed for 190', () => {
    expect(() =>
      DayMinutesRowSchema.parse({ date: '2026-06-02', onlineMin: 1900, activeMin: 165 }),
    ).toThrow(/1440/);
  });
});

describe('serializeMinutes', () => {
  it('renders the minutes.csv header and one row per earnings date', () => {
    // Arrange
    const rows = [dayMinutes('2026-06-02', 190, 165), dayMinutes('2026-06-03', 0, 0)];

    // Act
    const text = serializeMinutes(rows);

    // Assert
    expect(text).toBe(`${MINUTES_HEADER}\n2026-06-02,190,165\n2026-06-03,0,0\n`);
  });

  it('renders an empty store as the header alone', () => {
    expect(serializeMinutes([])).toBe(`${MINUTES_HEADER}\n`);
  });
});

describe('loadMinutes', () => {
  it('returns no rows when the data dir has no minutes.csv yet', async () => {
    // Arrange
    const dir = await tempDir();

    // Act
    const rows = await loadMinutes(dir);

    // Assert
    expect(rows).toStrictEqual([]);
  });

  it('load + serialize reproduces a canonical minutes.csv byte-for-byte', async () => {
    // Arrange
    const dir = await tempDir();
    const canonical = `${MINUTES_HEADER}\n2026-06-02,190,165\n2026-06-03,240,201\n`;
    await writeFile(path.join(dir, MINUTES_FILE), canonical);

    // Act
    const rows = await loadMinutes(dir);

    // Assert
    expect(rows).toStrictEqual([
      { date: '2026-06-02', onlineMin: 190, activeMin: 165 },
      { date: '2026-06-03', onlineMin: 240, activeMin: 201 },
    ]);
    expect(serializeMinutes(rows)).toBe(canonical);
  });

  it('refuses active minutes above online minutes naming the file and line', async () => {
    // Arrange - line 2 claims 190 active minutes inside 165 online.
    const dir = await tempDir();
    await writeFile(path.join(dir, MINUTES_FILE), `${MINUTES_HEADER}\n2026-06-02,165,190\n`);

    // Act + Assert
    await expect(loadMinutes(dir)).rejects.toThrow(
      /minutes\.csv:2:.*active minutes cannot exceed online minutes/,
    );
  });

  it('refuses a fractional online_min naming the column instead of rounding it', async () => {
    // Arrange
    const dir = await tempDir();
    await writeFile(path.join(dir, MINUTES_FILE), `${MINUTES_HEADER}\n2026-06-02,190.5,165\n`);

    // Act + Assert
    await expect(loadMinutes(dir)).rejects.toThrow(/minutes\.csv:2: online_min.*"190\.5"/);
  });

  it('refuses a date listed twice naming both lines', async () => {
    // Arrange - a hand-merged file carries Jun 2 on lines 2 and 4.
    const dir = await tempDir();
    await writeFile(
      path.join(dir, MINUTES_FILE),
      `${MINUTES_HEADER}\n2026-06-02,190,165\n2026-06-03,240,201\n2026-06-02,200,170\n`,
    );

    // Act + Assert
    await expect(loadMinutes(dir)).rejects.toThrow(/minutes\.csv:4:.*2026-06-02.*line 2/);
  });
});

describe('mergeMinutes', () => {
  it('replaces the row for the incoming date, keeps the rest, and sorts by date', () => {
    // Arrange - frozen inputs: the merge must build a new array, not edit these.
    const existing = Object.freeze([
      Object.freeze(dayMinutes('2026-06-02', 190, 165)),
      Object.freeze(dayMinutes('2026-06-04', 120, 90)),
    ]);
    const correction = Object.freeze(dayMinutes('2026-06-02', 200, 170));
    const addition = Object.freeze(dayMinutes('2026-06-03', 240, 201));

    // Act
    const corrected = mergeMinutes(existing, correction);
    const added = mergeMinutes(corrected, addition);

    // Assert
    expect(corrected).toStrictEqual([
      { date: '2026-06-02', onlineMin: 200, activeMin: 170 },
      { date: '2026-06-04', onlineMin: 120, activeMin: 90 },
    ]);
    expect(added.map((row) => row.date)).toStrictEqual(['2026-06-02', '2026-06-03', '2026-06-04']);
    expect(existing).toStrictEqual([
      { date: '2026-06-02', onlineMin: 190, activeMin: 165 },
      { date: '2026-06-04', onlineMin: 120, activeMin: 90 },
    ]);
  });
});

describe('saveMinutes', () => {
  it('save + load returns the saved rows unchanged and leaves no temp file behind', async () => {
    // Arrange
    const dir = await tempDir();
    const rows = [dayMinutes('2026-06-02', 190, 165), dayMinutes('2026-06-03', 240, 201)];

    // Act
    await saveMinutes(dir, rows);
    const loaded = await loadMinutes(dir);

    // Assert
    expect(loaded).toStrictEqual(rows);
    expect(await readdir(dir)).toStrictEqual([MINUTES_FILE]);
  });
});

describe('minutesByDate', () => {
  it('keys each day by its earnings date, the shape deriveWeek reads', () => {
    // Arrange
    const rows = [dayMinutes('2026-06-02', 190, 165), dayMinutes('2026-06-03', 240, 201)];

    // Act
    const byDate = minutesByDate(rows);

    // Assert
    expect(byDate.size).toBe(2);
    expect(byDate.get('2026-06-02')).toStrictEqual({ onlineMin: 190, activeMin: 165 });
    expect(byDate.get('2026-06-03')).toStrictEqual({ onlineMin: 240, activeMin: 201 });
    expect(byDate.get('2026-06-04')).toBeUndefined();
  });
});
