import { describe, expect, it } from 'vitest';
import { EXTRACTION_SYSTEM_PROMPT, buildRetryFeedback } from '../../src/extract/prompts.js';

// The dayLabel defect (smoke FAIL 2026-07-17): on headerless trip lists the
// model's honest first reply omitted dayLabel or sent "", our required schema
// rejected it, and the retry feedback coerced an invented day. These tests pin
// the prompt-side contract of the fix: omission must be legal AND demanded.

describe('extraction prompt — dayLabel omission contract', () => {
  it('instructs the model to omit dayLabel when no header is visible, never an empty string', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/omit the dayLabel/i);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/empty string/i);
  });

  it('forbids inferring a day from the range button or clock times', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/never infer/i);
  });

  it('keeps the golden eval clean: no real golden-week values in the examples', () => {
    // Every literal below is real verified data (data/*.csv, week Jun 1-8 2026).
    // A prompt containing them contaminates the golden eval: the model could
    // pass by copying its own instructions instead of reading the screen.
    const goldenLiterals = [
      '115088',
      '94660',
      '16905',
      '3523',
      '16610',
      '9967',
      '2887',
      '3756',
      '2419',
      '2234',
      '1247',
      '214',
      '295',
      '273',
      '2026-06-01',
      '2026-06-08',
      '2026-06-03',
    ];
    for (const literal of goldenLiterals) {
      expect(EXTRACTION_SYSTEM_PROMPT).not.toContain(literal);
    }
  });
});

describe('extraction prompt — verbatim transcription contract', () => {
  it('declares uber-agent-owned standard type values, independent of screen rendering', () => {
    // The driver's call (2026-07-21): type is a category WE own, not screen
    // text - a future Uber re-rendering ("SHOP AND PAY") must not change data.
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/standard type/i);
    const standards = ['EATS Delivery', 'Shop and pay', 'Order and pay', 'Courier', 'Courier Saver'];
    for (const standard of standards) {
      expect(EXTRACTION_SYSTEM_PROMPT).toContain(standard);
    }
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/casing or wording/i);
  });

  it('instructs verbatim transcription of the full merchant/pickup line', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/merchant.*character for character/i);
  });

  it('instructs verbatim transcription of the full dropoff line, no shortening', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/dropoffArea.*(entire|full|complete)/i);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/never shorten|do not shorten|no shortening/i);
  });
});

describe('extraction prompt — clipped-row and map-tile contract', () => {
  // Live finding (2026-07-21, all 20 golden disputes): every wrong reading came
  // from a row clipped at the frame edge, where the model either fabricated
  // "Unknown" for an off-screen line, borrowed a neighbor row's text, or read
  // labels baked into the route-map thumbnail ("MARS BLVD", "ELMHUR", a hotel
  // POI). These tests pin the prompt rules that shut that whole class down.
  // Contract revised 2026-07-27 (driver decision): the model would not obey
  // "skip the whole clipped row" (fabricated "Unknown" twice on re-extraction),
  // so the prompt now works WITH its instinct — emit the row, but mark every
  // frame-edge-cut field with the NOT_IN_FRAME sentinel. Skipping is demanded
  // only when the row's identity (merchant line or time) is itself cut off.
  it('skips a row only when its identity — merchant line or time — is cut off', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/merchant\/pickup line or its time/i);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/SKIP the whole row/);
  });

  it('demands the NOT_IN_FRAME sentinel for any other field cut off at the frame edge', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('NOT_IN_FRAME');
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/frame edge cut/i);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/not a substitute for "Unknown"/i);
  });

  it('forbids filling a clipped line with Unknown or a neighbor row text', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/never fill a missing line/i);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/nearby row/i);
  });

  it('forbids reading map-tile labels as row text', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/PICTURE, not data/);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/POI/);
  });
});

describe('extraction prompt — sentinel scope: edge-cut only, never app-absent', () => {
  // Live finding (2026-07-27 eval run): grok fired NOT_IN_FRAME on lines the
  // app never renders — $0-tip rows have no "$X.XX Tip" line, $0 cancels
  // render no duration/miles — emptying 5 frames and breaking day chains.
  // The sentinel must be for pixels the image edge cuts, nothing else.
  it('restricts NOT_IN_FRAME to values physically cut by the image edge', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/ONLY for a value the image edge/i);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/never renders is not cut off/i);
  });

  it('maps an absent tip line to tipCents 0, not the sentinel', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/no .{0,20}Tip.{0,20} line has tipCents 0/i);
  });

  it('gives canceled rows zeroed duration and miles instead of the sentinel', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/durationSec 0, miles 0/);
  });
});

describe('extraction prompt — row anatomy: header pairs with the text below it', () => {
  // Hard-set finding (2026-07-28, IMG_4321): with a row's money header cut
  // off above the frame, grok married the orphaned text lines to the NEXT
  // money header down, minting a franken-row (Chick-fil-A's money under
  // DICK'S name). The prompt must state the pairing direction explicitly.
  it('pairs each money header only with the text lines below its own map', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/BELOW its own map/);
  });

  it('orders the row anatomy top to bottom so the pairing is unambiguous', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/header line first, then the route map/i);
  });

  it('forbids attaching orphaned top-of-frame text to the next header down', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/never attach (its|those) text/i);
  });
});

describe('buildRetryFeedback — sentinel steering', () => {
  // A sentinel reaching validation means the drop-filter failed; rejection
  // pressure must steer toward the honest exit (omit the clipped row), never
  // toward replacing the marker with an invented value.
  it('steers a sentinel rejection toward omitting the row, never inventing a value', () => {
    const feedback = buildRetryFeedback([
      'rows.0.dropoffArea: must not contain the NOT_IN_FRAME sentinel (in any casing)',
    ]);

    expect(feedback).toMatch(/omit that entire row/i);
    expect(feedback).toMatch(/never replace/i);
    expect(feedback).toMatch(/guessed or invented/i);
  });

  it('keeps sentinel steering out of unrelated feedback', () => {
    const feedback = buildRetryFeedback(['rows.0.totalCents: expected number']);

    expect(feedback).not.toMatch(/not[\s_-]?in[\s_-]?frame/i);
  });
});

describe('buildRetryFeedback — dayLabel steering', () => {
  it('steers an empty-string dayLabel rejection toward omission, not invention', () => {
    const feedback = buildRetryFeedback(['rows.0.dayLabel: expected non-empty string']);

    expect(feedback).toMatch(/omit/i);
    expect(feedback).toMatch(/empty string/i);
  });

  it('keeps feedback for unrelated problems free of the omission note', () => {
    const feedback = buildRetryFeedback(['rows.0.totalCents: expected number']);

    expect(feedback).not.toMatch(/omit/i);
  });
});
