import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MINUTES_FILE } from '../../src/store/minutes.js';
import { ingestWeb } from '../../src/web/ingestWeb.js';
import { setDayMinutes } from '../../src/web/setDayMinutes.js';
import { SYNTHETIC_DAY, writeSyntheticWeek } from './syntheticWeek.js';
import { EXPECTED_DAYS_CSV, EXPECTED_RUNS_CSV, EXPECTED_WEEKS_CSV } from './syntheticWeekStore.js';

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

// What the trip card prints is what is read (his call of 2026-11-26, for the
// two weeks of 2026 that could not land), and the statement still decides:
// the week's money must equal it to the cent, part by part.
describe('ingest-web reads the trip card as the site prints it (reconcile test)', () => {
  async function dataDirWithMinutes(): Promise<string> {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-ingest-web-'));
    await setDayMinutes({ dataDir, date: SYNTHETIC_DAY, onlineMin: 190, activeMin: 165 });
    return dataDir;
  }

  const csv = (dataDir: string, file: string): Promise<string> =>
    readFile(path.join(dataDir, file), 'utf8');

  it('lands a week with a toll paid back beside the pay and larger than it: the toll is kept on the run, and no pay figure moves', async () => {
    // Arrange - the plain trip pays $14.82; its card pays a $27.15 toll back beside it.
    const { capturesDir } = await writeSyntheticWeek({ plainTripTollBesidePayCents: 2715 });
    const dataDir = await dataDirWithMinutes();

    // Act
    const result = await ingestWeb({ capturesDir, dataDir });

    // Assert
    expect(result.ok).toBe(true);
    expect(await csv(dataDir, 'runs.csv')).toBe(
      EXPECTED_RUNS_CSV.replace('14.82,3.25,0.0,completed', '14.82,3.25,27.15,completed'),
    );
    expect(await csv(dataDir, 'days.csv')).toBe(EXPECTED_DAYS_CSV);
    expect(await csv(dataDir, 'weeks.csv')).toBe(EXPECTED_WEEKS_CSV);
  });

  it('lands a week nobody tipped in: its statement prints no Tip line, the week has $0.00 tips, and the totals equal the statement', async () => {
    // Arrange - the runs pay their fare alone: $11.57 and $19.15.
    const { capturesDir } = await writeSyntheticWeek({ hasNoTips: true });
    const dataDir = await dataDirWithMinutes();

    // Act
    const result = await ingestWeb({ capturesDir, dataDir });

    // Assert - net fare as it was, tips 6.50 -> 0, total 42.22 - 6.50.
    expect(result.report).toContain('All reconciliation checksums passed');
    expect(result.ok).toBe(true);
    expect(await csv(dataDir, 'days.csv')).toBe(
      EXPECTED_DAYS_CSV.replace('30.72,5.0,6.5,42.22', '30.72,5.0,0.0,35.72'),
    );
    expect(await csv(dataDir, 'weeks.csv')).toBe(
      EXPECTED_WEEKS_CSV.replace('30.72,5.0,6.5,42.22', '30.72,5.0,0.0,35.72'),
    );
  });

  it("lands a week whose statement files a trip's delivery adjustment under other earnings: 47 cents leave the fare, the totals stay", async () => {
    // Arrange
    const { capturesDir } = await writeSyntheticWeek({ plainTripAdjustmentCents: 47 });
    const dataDir = await dataDirWithMinutes();

    // Act
    const result = await ingestWeb({ capturesDir, dataDir });

    // Assert - net fare 30.72 - 0.47, other earnings 5.00 + 0.47, total as it was.
    expect(result.ok).toBe(true);
    expect(await csv(dataDir, 'runs.csv')).toBe(EXPECTED_RUNS_CSV);
    expect(await csv(dataDir, 'days.csv')).toBe(
      EXPECTED_DAYS_CSV.replace('30.72,5.0,6.5,42.22', '30.25,5.47,6.5,42.22'),
    );
    expect(await csv(dataDir, 'weeks.csv')).toBe(
      EXPECTED_WEEKS_CSV.replace('30.72,5.0,6.5,42.22', '30.25,5.47,6.5,42.22'),
    );
  });

  it('still refuses the week when the statement and the trip cards split the same money differently: the match stays to the cent, part by part', async () => {
    // Arrange - the card prints the adjustment under other earnings, the
    // statement keeps it under Fare. The week's total agrees; two parts do not.
    const { capturesDir } = await writeSyntheticWeek({
      plainTripAdjustmentCents: 47,
      statementKeepsAdjustmentAsFare: true,
    });
    const dataDir = await dataDirWithMinutes();

    // Act
    const result = await ingestWeb({ capturesDir, dataDir });

    // Assert
    expect(result.ok).toBe(false);
    expect(result.report).toContain('RECONCILE GATE FAILED - nothing was written:');
    expect(result.report).toContain('Σ(day net fare) vs week net fare - expected $30.72');
    expect(result.report).toContain(
      'Σ(day other earnings) vs week other earnings - expected $5.00',
    );
    expect(result.report).not.toContain('vs week total');
  });
});

// His call of 2026-11-27: when a run's feed row and its trip card disagree,
// the trip card is taken, and the week must still match the statement to the
// cent. One rule for every week: the statement decides which weeks land.
describe('ingest-web takes the trip card when the feed row disagrees (reconcile test)', () => {
  const LATE_TIP_CENTS = 150;

  async function dataDirWithMinutes(): Promise<string> {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'uber-agent-ingest-web-'));
    await setDayMinutes({ dataDir, date: SYNTHETIC_DAY, onlineMin: 190, activeMin: 165 });
    return dataDir;
  }

  it('lands the week when the statement has the tip the trip card shows and the feed row lacks, and names the run in the report', async () => {
    // Arrange - the plain trip's row says $14.82 (tip $3.25); its card and
    // the statement both have $1.50 more tip.
    const { capturesDir } = await writeSyntheticWeek({
      plainTripLateTipCents: LATE_TIP_CENTS,
      statementTipBumpCents: LATE_TIP_CENTS,
    });
    const dataDir = await dataDirWithMinutes();

    // Act
    const result = await ingestWeb({ capturesDir, dataDir });

    // Assert
    expect(result.ok).toBe(true);
    expect(await readFile(path.join(dataDir, 'runs.csv'), 'utf8')).toBe(
      EXPECTED_RUNS_CSV.replace('14.82,3.25,0.0,completed', '16.32,4.75,0.0,completed'),
    );
    expect(await readFile(path.join(dataDir, 'days.csv'), 'utf8')).toBe(
      EXPECTED_DAYS_CSV.replace('30.72,5.0,6.5,42.22', '30.72,5.0,8.0,43.72'),
    );
    expect(result.report).toContain(
      `the feed row says $14.82 but the trip card's "Your earnings" says $16.32 - the trip card's money was used`,
    );
  });

  it('still refuses the week when the statement does not have the money the trip card shows: nothing is written', async () => {
    // Arrange - the card says $1.50 more than the row; the statement agrees with the row.
    const { capturesDir } = await writeSyntheticWeek({ plainTripLateTipCents: LATE_TIP_CENTS });
    const dataDir = await dataDirWithMinutes();

    // Act
    const result = await ingestWeb({ capturesDir, dataDir });

    // Assert
    expect(result.ok).toBe(false);
    expect(result.report).toContain('RECONCILE GATE FAILED - nothing was written:');
    expect(result.report).toContain(
      'Σ(day tips) vs week tips - expected $6.50 (650 cents), got $8.00 (800 cents)',
    );
    expect(result.report).toContain(
      'Σ(day total) vs week total - expected $42.22 (4222 cents), got $43.72 (4372 cents)',
    );
    expect(result.report).toContain(
      "  The trips have a tip the statement does not have - if it was paid late, a later week's statement has it: capture that week, then land this one again.",
    );
    expect(result.report).not.toContain('after the tips settle');
    await expect(readFile(path.join(dataDir, 'runs.csv'), 'utf8')).rejects.toThrow('ENOENT');
  });
});
