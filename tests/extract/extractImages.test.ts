import { describe, expect, it } from 'vitest';

import type { AdapterMessage, LlmAdapter } from '../../src/llm/adapter.js';
import { EXTRACTION_SYSTEM_PROMPT } from '../../src/extract/prompts.js';
import {
  ExtractionError,
  extractImages,
  type ScreenshotImage,
} from '../../src/extract/extractImages.js';

// Adapter double: replays a script of responses and records every call.
class ScriptedAdapter implements LlmAdapter {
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

  completeWithTools(): Promise<never> {
    return Promise.reject(new Error('extraction never registers tools'));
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
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Ridgewood',
    },
  ],
});

// Same payload but totalCents extracted as a dollar string - a realistic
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

describe('extractImages - happy path', () => {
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

describe('extractImages - bounded retry with field-level feedback', () => {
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
    const adapter = new ScriptedAdapter([INVALID_TRIP_LIST, INVALID_TRIP_LIST, INVALID_TRIP_LIST]);

    const attempt = extractImages(adapter, [image('IMG_1005.PNG')]);

    await expect(attempt).rejects.toBeInstanceOf(ExtractionError);
    await expect(attempt).rejects.toThrow(/IMG_1005\.PNG/);
    expect(adapter.calls).toHaveLength(3);
  });
});

describe('extractImages - NOT_IN_FRAME row filtering', () => {
  // A row the model marks with the NOT_IN_FRAME sentinel is a clipped
  // duplicate: the overlap rule guarantees a neighboring frame shows it in
  // full, so the marked row is dropped BEFORE validation and the rest of the
  // frame survives. "Unknown" is NOT the sentinel - it is the app's own
  // rendering for e.g. a canceled run's dropoff, and must pass through.
  const chickFilARow = {
    rowKind: 'run',
    dayLabel: 'Wed, Jun 3',
    timeLabel: '4:56 PM',
    durationSec: 1104,
    merchant: 'Chick-fil-A',
    type: 'EATS',
    miles: 3.2,
    totalCents: 1250,
    tipCents: 200,
    tollCents: 0,
    status: 'completed',
    dropoffArea: 'Ridgewood',
  };

  it('drops a row whose text field carries the sentinel and keeps the rest', async () => {
    const clippedRow = {
      rowKind: 'run',
      timeLabel: '8:16 PM',
      durationSec: 0,
      merchant: 'AutoZone Store',
      type: 'EATS',
      miles: 0,
      totalCents: 0,
      tipCents: 0,
      tollCents: 0,
      status: 'driver_canceled',
      dropoffArea: 'NOT_IN_FRAME',
    };
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [chickFilARow, clippedRow] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2001.PNG')]);

    expect(adapter.calls).toHaveLength(1);
    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(1);
    expect(extraction.rows[0]).toMatchObject({ merchant: 'Chick-fil-A' });
  });

  it('drops a row carrying the sentinel in a numeric field before validation can reject it', async () => {
    const clippedRow = {
      rowKind: 'run',
      timeLabel: '9:12 PM',
      durationSec: 'NOT_IN_FRAME',
      merchant: 'Panera Bread',
      type: 'Shop and pay',
      miles: 'NOT_IN_FRAME',
      totalCents: 1050,
      tipCents: 150,
      tollCents: 0,
      status: 'completed',
      dropoffArea: 'Myrtle Ave, Glendale, NY, US',
    };
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [clippedRow, chickFilARow] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2002.PNG')]);

    expect(adapter.calls).toHaveLength(1);
    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(1);
    expect(extraction.rows[0]).toMatchObject({ merchant: 'Chick-fil-A' });
  });

  it('counts dropped rows as clippedRowCount, overwriting any model-supplied claim', async () => {
    // Two clipped rows dropped, one clean kept; the model's own
    // clippedRowCount: 99 is a raw-reply field and must not be trusted.
    const clippedA = { ...chickFilARow, timeLabel: '8:16 PM', dropoffArea: 'NOT_IN_FRAME' };
    const clippedB = { ...chickFilARow, timeLabel: '9:30 PM', durationSec: 'NOT_IN_FRAME' };
    const adapter = new ScriptedAdapter([
      JSON.stringify({
        screenType: 'trip_list',
        clippedRowCount: 99,
        rows: [clippedA, chickFilARow, clippedB],
      }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2010.PNG')]);

    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(1);
    expect(extraction.clippedRowCount).toBe(2);
  });

  it('reports clippedRowCount 0 for a fully-visible frame', async () => {
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [chickFilARow] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2011.PNG')]);

    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.clippedRowCount).toBe(0);
  });

  it('drops a row whose tollCents carries the sentinel and keeps the rest', async () => {
    const tollClippedRow = {
      ...chickFilARow,
      timeLabel: '9:12 PM',
      merchant: 'Panera Bread',
      tollCents: 'NOT_IN_FRAME',
    };
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [chickFilARow, tollClippedRow] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2005.PNG')]);

    expect(adapter.calls).toHaveLength(1);
    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(1);
    expect(extraction.rows[0]).toMatchObject({ merchant: 'Chick-fil-A' });
  });

  it('drops a row whose sentinel is written in a nonstandard casing', async () => {
    const variantRow = {
      rowKind: 'run',
      timeLabel: '8:16 PM',
      durationSec: 0,
      merchant: 'AutoZone Store',
      type: 'EATS',
      miles: 0,
      totalCents: 0,
      tipCents: 0,
      tollCents: 0,
      status: 'driver_canceled',
      dropoffArea: 'not in frame',
    };
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [chickFilARow, variantRow] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2004.PNG')]);

    expect(adapter.calls).toHaveLength(1);
    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(1);
    expect(extraction.rows[0]).toMatchObject({ merchant: 'Chick-fil-A' });
  });

  it('drops a row carrying the sentinel in its merchant identity field', async () => {
    const identityClipped = { ...chickFilARow, merchant: 'NOT_IN_FRAME' };
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [identityClipped] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2005.PNG')]);

    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(0);
  });

  it('yields a valid empty trip list when every row in the frame is clipped', async () => {
    const clippedRow = { ...chickFilARow, dropoffArea: 'NOT_IN_FRAME' };
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [clippedRow] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2006.PNG')]);

    expect(adapter.calls).toHaveLength(1);
    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(0);
  });

  it('keeps a cancel row whose "Unknown" dropoff is the app\'s own rendering', async () => {
    const cancelRow = {
      rowKind: 'run',
      timeLabel: '8:16 PM',
      durationSec: 0,
      merchant: 'AutoZone Store',
      type: 'EATS',
      miles: 0,
      totalCents: 0,
      tipCents: 0,
      tollCents: 0,
      status: 'driver_canceled',
      dropoffArea: 'Unknown',
    };
    const adapter = new ScriptedAdapter([
      JSON.stringify({ screenType: 'trip_list', rows: [chickFilARow, cancelRow] }),
    ]);

    const results = await extractImages(adapter, [image('IMG_2003.PNG')]);

    const extraction = results[0];
    if (extraction?.screenType !== 'trip_list') throw new Error('expected trip_list');
    expect(extraction.rows).toHaveLength(2);
    expect(extraction.rows[1]).toMatchObject({ dropoffArea: 'Unknown' });
  });
});
