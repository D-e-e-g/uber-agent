import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VisionAdapter } from '../src/llm/adapter.js';

// A stub adapter replaying canned raw model replies in image order. It throws
// on over-consumption, so a stray non-image file reaching the model is caught.
export function cannedAdapter(replies: readonly string[]): VisionAdapter {
  let calls = 0;
  return {
    complete: () => {
      const reply = replies[calls];
      calls += 1;
      if (reply === undefined) {
        throw new Error(`canned adapter exhausted after ${String(replies.length)} replies`);
      }
      return Promise.resolve(reply);
    },
  };
}

// A coherent one-day mini-batch: two runs on Wed Jun 3 (one labeled, one
// resolved via the same-day edge), a matching daily summary, and a weekly
// summary equal to that single day. All checksums balance to the penny.
export const TRIP_LIST_REPLY = JSON.stringify({
  screenType: 'trip_list',
  rangeLabel: '6/3',
  rows: [
    {
      rowKind: 'run',
      dayLabel: 'Wed, Jun 3',
      timeLabel: '7:02 PM',
      durationSec: 1800,
      merchant: 'Merchant A',
      type: 'EATS',
      miles: 5.5,
      totalCents: 2000,
      tipCents: 500,
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Areaville',
    },
    {
      rowKind: 'run',
      timeLabel: '6:30 PM',
      durationSec: 600,
      merchant: 'Merchant B',
      type: 'EATS',
      miles: 2,
      totalCents: 1050,
      tipCents: 0,
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Areaville B',
    },
  ],
});

export function dailyReply(netFareCents: number, tipCents: number): string {
  return JSON.stringify({
    screenType: 'daily_summary',
    date: '2026-06-03',
    onlineMin: 200,
    activeMin: 150,
    uberTripCount: 2,
    netFareCents,
    otherEarningsCents: 0,
    tipCents,
    totalCents: 3050,
  });
}

export const WEEKLY_REPLY = JSON.stringify({
  screenType: 'weekly_summary',
  weekStart: '2026-06-01',
  weekEnd: '2026-06-08',
  onlineMin: 200,
  activeMin: 150,
  uberTripCount: 2,
  points: 10,
  netFareCents: 2550,
  otherEarningsCents: 0,
  tipCents: 500,
  totalCents: 3050,
});

export async function makeCapturesDir(fileNames: readonly string[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'uber-agent-captures-'));
  for (const name of fileNames) {
    // Distinct bytes per file: the extraction cache keys on image bytes, and
    // byte-identical fixtures would (correctly) collapse into one cache entry.
    await writeFile(path.join(dir, name), `fake-image-bytes:${name}`);
  }
  return dir;
}
