import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { saveDataStore } from '../../src/store/csv.js';
import { weeklySummaryCommand } from '../../src/summary/summaryCommand.js';
import { FIXTURE_WEEK, fixtureSource } from './weeksFixture.js';

async function fixtureDir(weekStarts?: readonly string[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'uber-agent-summary-'));
  await saveDataStore(dir, fixtureSource(weekStarts).store);
  return dir;
}

describe('weekly-summary over a store on disk', () => {
  it('with no week named, summarizes the latest week of a store of several', async () => {
    const dir = await fixtureDir();

    const { report } = await weeklySummaryCommand({
      dataDir: { label: 'fixture', dir },
      weekStart: null,
    });

    expect(report.split('\n')[0]).toBe(
      `Weekly summary: week ${FIXTURE_WEEK} to 2026-04-13, 5 days worked`,
    );
  });

  it('a store with no week is refused, naming the dir and what to do', async () => {
    const dir = await fixtureDir([]);

    await expect(
      weeklySummaryCommand({ dataDir: { label: 'empty-store', dir }, weekStart: null }),
    ).rejects.toThrow('no week in empty-store to summarize: land one with ingest-web first');
  });
});
