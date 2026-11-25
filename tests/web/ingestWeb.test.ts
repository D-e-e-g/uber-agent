import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MINUTES_FILE } from '../../src/store/minutes.js';
import { ingestWeb } from '../../src/web/ingestWeb.js';
import { setDayMinutes } from '../../src/web/setDayMinutes.js';
import { SYNTHETIC_DAY, writeSyntheticWeek } from './syntheticWeek.js';
import { EXPECTED_DAYS_CSV, EXPECTED_WEEKS_CSV } from './syntheticWeekStore.js';

// A week replayed over a store that already holds it (his word of
// 2026-11-24: weeks land without typed minutes). Landing without minutes
// must never cost the minutes a day already has.

describe('ingest-web over a day the store already holds', () => {
  it('keeps the minutes the store has for a day he typed none for: a replay never turns known minutes into unknown', async () => {
    // Arrange - the week landed once with typed minutes, then the typed
    // minutes gone (as for a week that first came in through screenshots).
    const { capturesDir } = await writeSyntheticWeek();
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-ingest-web-'));
    await setDayMinutes({ dataDir, date: SYNTHETIC_DAY, onlineMin: 190, activeMin: 165 });
    expect((await ingestWeb({ capturesDir, dataDir })).ok).toBe(true);
    await rm(path.join(dataDir, MINUTES_FILE));

    // Act
    const replay = await ingestWeb({ capturesDir, dataDir });

    // Assert
    expect(replay.ok).toBe(true);
    expect(await readFile(path.join(dataDir, 'days.csv'), 'utf8')).toBe(EXPECTED_DAYS_CSV);
    expect(await readFile(path.join(dataDir, 'weeks.csv'), 'utf8')).toBe(EXPECTED_WEEKS_CSV);
    expect(replay.report).toContain(
      `No Online / Active minutes typed for ${SYNTHETIC_DAY}: the minutes the store already holds for it were kept.`,
    );
    expect(replay.report).not.toContain('is unknown');
  });
});
