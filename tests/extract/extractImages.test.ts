import { describe, expect, it } from 'vitest';

import type { AdapterMessage, VisionAdapter } from '../../src/llm/adapter.js';
import { EXTRACTION_SYSTEM_PROMPT } from '../../src/extract/prompts.js';
import {
  ExtractionError,
  extractImages,
  type ScreenshotImage,
} from '../../src/extract/extractImages.js';

// Adapter double: replays a script of responses and records every call.
class ScriptedAdapter implements VisionAdapter {
  readonly calls: { system: string; messages: readonly AdapterMessage[] }[] = [];

  constructor(private readonly responses: readonly string[]) {}

  complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    this.calls.push({ system, messages: [...messages] });
    const reply = this.responses[this.calls.length - 1];
    if (reply === undefined) {
      return Promise.reject(new Error('scripted adapter ran out of replies'));
    }
    return Promise.resolve(reply);
  }
}

const VALID_TRIP_LIST = JSON.stringify({
  screenType: 'trip_list',
  rows: [
    {
      rowKind: 'run',
      dayLabel: 'Wed, Jun 3',
      timeLabel: '4:56 PM',
      durationSec: 1104,
      merchant: 'Chick-fil-A',
      type: 'EATS',
      miles: 3.2,
      totalCents: 1250,
      tipCents: 200,
      status: 'completed',
      dropoffArea: 'Ridgewood',
    },
  ],
});

// Same payload but totalCents extracted as a dollar string — a realistic
// vision-model mistake the zod gate must catch and feed back.
const INVALID_TRIP_LIST = VALID_TRIP_LIST.replace('"totalCents":1250', '"totalCents":"12.50"');

const VALID_WEEKLY = JSON.stringify({
  screenType: 'weekly_summary',
  weekStart: '2026-06-01',
  weekEnd: '2026-06-08',
  onlineMin: 2419,
  activeMin: 2234,
  uberTripCount: 69,
  points: 1247,
  netFareCents: 94660,
  otherEarningsCents: 3523,
  tipCents: 16905,
  totalCents: 115088,
});

function image(file: string, base64Data = 'QUJDRA=='): ScreenshotImage {
  return { file, mediaType: 'image/png', base64Data };
}

describe('extractImages — happy path', () => {
  it('extracts a valid screenshot on the first attempt', async () => {
    const adapter = new ScriptedAdapter([VALID_TRIP_LIST]);

    const results = await extractImages(adapter, [image('IMG_1001.PNG')]);

    expect(results).toHaveLength(1);
    expect(results[0]?.screenType).toBe('trip_list');
    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0]?.system).toBe(EXTRACTION_SYSTEM_PROMPT);
    const firstTurn = adapter.calls[0]?.messages[0];
    expect(firstTurn?.role).toBe('user');
    expect(firstTurn?.images?.[0]?.base64Data).toBe('QUJDRA==');
    expect(firstTurn?.text).toContain('JSON');
  });

  it('strips a markdown code fence before parsing', async () => {
    const adapter = new ScriptedAdapter(['```json\n' + VALID_WEEKLY + '\n```']);

    const results = await extractImages(adapter, [image('IMG_1002.PNG')]);

    expect(results[0]?.screenType).toBe('weekly_summary');
  });

  it('extracts multiple images in order, one fresh conversation per image', async () => {
    const adapter = new ScriptedAdapter([VALID_WEEKLY, VALID_TRIP_LIST]);

    const results = await extractImages(adapter, [
      image('IMG_1001.PNG', 'Rmlyc3Q='),
      image('IMG_1002.PNG', 'U2Vjb25k'),
    ]);

    expect(results.map((r) => r.screenType)).toEqual(['weekly_summary', 'trip_list']);
    expect(adapter.calls).toHaveLength(2);
    expect(adapter.calls[1]?.messages).toHaveLength(1);
    expect(adapter.calls[1]?.messages[0]?.images?.[0]?.base64Data).toBe('U2Vjb25k');
  });
});

describe('extractImages — bounded retry with field-level feedback', () => {
  it('feeds zod field errors back and succeeds on the second attempt', async () => {
    const adapter = new ScriptedAdapter([INVALID_TRIP_LIST, VALID_TRIP_LIST]);

    const results = await extractImages(adapter, [image('IMG_1003.PNG')]);

    expect(results).toHaveLength(1);
    expect(adapter.calls).toHaveLength(2);
    const retryMessages = adapter.calls[1]?.messages ?? [];
    expect(retryMessages).toHaveLength(3);
    expect(retryMessages[1]).toMatchObject({ role: 'assistant', text: INVALID_TRIP_LIST });
    expect(retryMessages[2]?.role).toBe('user');
    expect(retryMessages[2]?.text).toContain('rows.0.totalCents');
  });

  it('feeds a JSON parse failure back as retry guidance', async () => {
    const adapter = new ScriptedAdapter(['this is not json at all', VALID_WEEKLY]);

    const results = await extractImages(adapter, [image('IMG_1004.PNG')]);

    expect(results[0]?.screenType).toBe('weekly_summary');
    const retryText = adapter.calls[1]?.messages[2]?.text ?? '';
    expect(retryText.toLowerCase()).toContain('json');
  });

  it('throws ExtractionError naming the file after exhausting attempts', async () => {
    const adapter = new ScriptedAdapter([
      INVALID_TRIP_LIST,
      INVALID_TRIP_LIST,
      INVALID_TRIP_LIST,
    ]);

    const attempt = extractImages(adapter, [image('IMG_1005.PNG')]);

    await expect(attempt).rejects.toBeInstanceOf(ExtractionError);
    await expect(attempt).rejects.toThrow(/IMG_1005\.PNG/);
    expect(adapter.calls).toHaveLength(3);
  });
});
