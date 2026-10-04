import { describe, expect, it } from 'vitest';
import {
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACTION_USER_PROMPT,
  buildRetryFeedback,
} from '../../src/extract/prompts.js';

// Retry pressure can coerce an invented dayLabel when a headerless list's
// honest omission gets rejected. These tests pin the prompt-side contract:
// omission must be legal AND demanded. (Findings: workspace
// research/capture-findings.md, extraction-step section.)

describe('extraction prompt - dayLabel omission contract', () => {
  it('instructs the model to omit dayLabel when no header is visible, never an empty string', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/omit the dayLabel/i);
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/empty string/i);
  });

  it('forbids inferring a day from the range button or clock times', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/never infer/i);
  });

  it('keeps the golden eval clean: no real golden-week values in the examples', () => {
    // Every literal below is real verified data (golden/*.csv, week Jun 1-8 2026).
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

describe('extraction prompt - verbatim transcription contract', () => {
  it('declares uber-agent-owned standard type values, independent of screen rendering', () => {
    // type is a category this tool owns, not screen text - a future
    // re-rendering of the label must not change stored data.
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/standard type/i);
    const standards = [
      'EATS Delivery',
      'Shop and pay',
      'Order and pay',
      'Courier',
      'Courier Saver',
    ];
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

describe('extraction prompt - clipped-row and map-tile contract', () => {
  // Clipped rows are where misreads concentrate: fabricated values for
  // off-screen lines, borrowed neighbor text, map-tile labels read as data.
  // The model reliably emits partially visible rows rather than skipping
  // them, so the contract works WITH that instinct: emit, but mark every
  // frame-edge-cut field with the sentinel. Skipping is demanded only when
  // the row's identity (merchant line or time) is itself cut off.
  it('skips a row only when its identity - merchant line or time - is cut off', () => {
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

describe('extraction prompt - sentinel scope: edge-cut only, never app-absent', () => {
  // The sentinel is for pixels the image edge cuts, nothing else: lines the
  // app never renders ($0-tip rows have no Tip line; cancels render no
  // duration/miles) take their zeros, or good rows get dropped and day
  // chains break.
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

describe('extraction prompt - canceled-row fee contract', () => {
  // The app pays a fee on some driver cancels ("$4.00 · Shop and pay · You
  // canceled" - live week 2026-08-24, kept as hard-cases IMG_4913 beside a
  // $0.00 cancel in the same frame). Teaching every "You canceled" row as
  // totalCents 0 contradicts the screen and invites the model to drop a fee.
  it('keeps a fee shown on a "You canceled" row as its totalCents', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(
      /"You canceled" row that shows a fee keeps that fee as totalCents/,
    );
  });

  it('zeroes totalCents only on a cancel the app renders as $0.00', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/only a row rendered \$0\.00 has totalCents 0/);
  });

  it("keeps the hard-case fee's real value out of the prompt", () => {
    for (const literal of ['$4.00', '"totalCents":400', '-> totalCents 400']) {
      expect(EXTRACTION_SYSTEM_PROMPT).not.toContain(literal);
    }
  });
});

describe('extraction prompt - row anatomy: header pairs with the text below it', () => {
  // A row whose money header is cut off above the frame leaves orphaned
  // text lines that invite pairing with the NEXT header down - a franken-row.
  // The prompt must state the pairing direction explicitly.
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

describe('buildRetryFeedback - sentinel steering', () => {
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

describe('buildRetryFeedback - dayLabel steering', () => {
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

describe('extraction prompt - toll line contract', () => {
  // The trip list renders a toll as the row's own "$X.XX Toll" line under the
  // money+time header (pixel-proven: golden-week IMG_4292). The reimbursement
  // is already inside the row total; a row without the line has tollCents 0.
  it('teaches the "$X.XX Toll" line and its tollCents target', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/Toll" line/);
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('tollCents');
  });

  it('maps an absent toll line to tollCents 0, not the sentinel', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/no Toll line has tollCents 0/i);
  });

  it('states the toll is already inside the row total', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/already included in the row's totalCents/i);
  });

  it('shows tollCents in the example rows - one zero, one real', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('"tollCents":0');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('"tollCents":325');
  });

  it('adds tollCents 0 to the canceled-row zero list', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/tipCents 0, tollCents 0, durationSec 0/);
  });

  it('locates the toll line inside the row anatomy', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toMatch(/Toll line, when present, sits between/i);
  });

  it("keeps the toll trip's real golden values out of the prompt", () => {
    for (const literal of ['1193', '746', '11.93', '7.46']) {
      expect(EXTRACTION_SYSTEM_PROMPT).not.toContain(literal);
    }
  });
});

describe('extraction prompt - plain dashes only (driver rule: no em dashes)', () => {
  // LLM-facing text follows the driver's global writing rule: plain "-",
  // never the em dash. Swept here because prompt edits re-key the cache;
  // this pin keeps the character from creeping back in.
  it('keeps em dashes out of both prompts', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).not.toContain('—');
    expect(EXTRACTION_USER_PROMPT).not.toContain('—');
  });

  it('keeps em dashes out of retry feedback', () => {
    const feedback = buildRetryFeedback([
      'rows.0.dayLabel: expected non-empty string',
      'rows.0.dropoffArea: must not contain the NOT_IN_FRAME sentinel (in any casing)',
    ]);

    expect(feedback).not.toContain('—');
  });
});
