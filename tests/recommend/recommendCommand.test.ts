import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli.js';
import { recommendCommand } from '../../src/recommend/recommendCommand.js';
import { saveDataStore } from '../../src/store/csv.js';
import { recordSource } from './recordFixture.js';

async function storeDir(isEmpty = false): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'uber-agent-recommend-'));
  await saveDataStore(dir, isEmpty ? { runs: [], days: [], weeks: [] } : recordSource().store);
  return dir;
}

describe('recommend over a store on disk', () => {
  it('prints the recommendation for the day named, keyless', async () => {
    const dir = await storeDir();

    const { report } = await recommendCommand({
      dataDir: { label: 'record', dir },
      forDate: '2026-04-18',
      now: () => new Date('2026-06-01T12:00:00Z'),
    });

    expect(report.split('\n').slice(0, 4)).toStrictEqual([
      'Going out Saturday 2026-04-18? Your record stops 2026-04-11, 7 days before.',
      '',
      'THE DAY',
      '  $22.00 for each hour online on Saturdays, over 4 days. All days: $20.00.',
    ]);
  });

  it('with no day named, reads today on his 4 AM day: 3 AM on Saturday is still Friday', async () => {
    const dir = await storeDir();

    const { report } = await recommendCommand({
      dataDir: { label: 'record', dir },
      forDate: null,
      // 3:00 AM in New York (UTC-4 in April).
      now: () => new Date('2026-04-18T07:00:00Z'),
    });

    expect(report.split('\n')[0]).toBe(
      'Going out Friday 2026-04-17? Your record stops 2026-04-11, 6 days before.',
    );
  });

  it('a store with no worked day is refused, naming the dir and what to do', async () => {
    const dir = await storeDir(true);

    await expect(
      recommendCommand({ dataDir: { label: 'empty-store', dir }, forDate: '2026-04-18' }),
    ).rejects.toThrow(
      'no worked day in empty-store to recommend from: land a week with ingest-web first',
    );
  });
});

describe('recommend arguments', () => {
  it('takes at most one --for (a date) and one --data, the live store by default', () => {
    expect(parseArgs(['recommend'])).toStrictEqual({
      command: 'recommend',
      dataDir: { label: 'data', dir: path.resolve('data') },
      forDate: null,
    });
    expect(parseArgs(['recommend', '--for', '2026-04-18', '--data', 'golden-web'])).toStrictEqual({
      command: 'recommend',
      dataDir: { label: 'golden-web', dir: path.resolve('golden-web') },
      forDate: '2026-04-18',
    });
    expect(() => parseArgs(['recommend', '--for', 'saturday'])).toThrow(
      '--for saturday: expected a date, YYYY-MM-DD',
    );
    expect(() => parseArgs(['recommend', '--for', '2026-04-18', '--for', '2026-04-19'])).toThrow(
      'usage: node dist/cli.js',
    );
    expect(() => parseArgs(['recommend', '--week', '2026-04-13'])).toThrow(
      'usage: node dist/cli.js',
    );
  });
});
