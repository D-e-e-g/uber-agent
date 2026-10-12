import { describe, expect, it } from 'vitest';
import {
  StatementError,
  extractStatementLines,
  parseStatementLines,
} from '../../src/web/statement.js';
import { minimalPdf, minimalPdfPages } from './minimalPdf.js';

// The weekly statement arrives as a base64 PDF; its text layer is read into
// one string per visual row. The fixture PDF is built in-test (SYNTHETIC
// layout, the golden week's public totals), so no live statement is involved.

const LABEL_X = 72;
const VALUE_X = 400;
const INDENTED_LABEL_X = 90;
/** pdfjs can be slow to load on a cold run; the parse itself is instant. */
const PDF_TIMEOUT_MS = 20_000;

function labelAndValue(y: number, label: string, value: string, labelX = LABEL_X) {
  return {
    y,
    parts: [
      { x: labelX, text: label },
      { x: VALUE_X, text: value },
    ],
  };
}

/** The StatementError `act` rejects with; fails the test otherwise. */
async function asyncRefusalOf(act: () => Promise<unknown>): Promise<StatementError> {
  try {
    await act();
  } catch (error) {
    if (error instanceof StatementError) return error;
    throw error;
  }
  throw new Error('expected a StatementError, but the statement was read');
}

describe('extractStatementLines (the statement PDF text layer)', () => {
  it(
    'reads every row top to bottom, joining a label and its value on one baseline, left to right',
    async () => {
      // Arrange - the value is drawn first, so only position can order the row.
      const pdf = minimalPdf([
        { y: 740, parts: [{ x: LABEL_X, text: 'Weekly Statement' }] },
        { y: 720, parts: [{ x: LABEL_X, text: 'Jun 1, 2026 4:00 AM - Jun 8, 2026 4:00 AM' }] },
        {
          y: 680,
          parts: [
            { x: VALUE_X, text: '$1,150.88' },
            { x: LABEL_X, text: 'Your earnings' },
          ],
        },
        labelAndValue(640, 'Fare', '$946.60'),
        labelAndValue(620, 'Base', '$921.98', INDENTED_LABEL_X),
        labelAndValue(600, 'Other earnings', '$35.23'),
        labelAndValue(580, 'Tip', '$169.05'),
      ]);

      // Act
      const lines = await extractStatementLines(pdf.toString('base64'));

      // Assert
      expect(lines).toStrictEqual([
        'Weekly Statement',
        'Jun 1, 2026 4:00 AM - Jun 8, 2026 4:00 AM',
        'Your earnings $1,150.88',
        'Fare $946.60',
        'Base $921.98',
        'Other earnings $35.23',
        'Tip $169.05',
      ]);
      expect(parseStatementLines([...lines, 'Your earnings $1,150.88'])).toStrictEqual({
        netFareCents: 94660,
        otherEarningsCents: 3523,
        tipCents: 16905,
        totalCents: 115088,
      });
    },
    PDF_TIMEOUT_MS,
  );

  it(
    'refuses bytes that are not a PDF, saying the statement PDF could not be read',
    async () => {
      // Arrange
      const notAPdf = Buffer.from('not a pdf').toString('base64');

      // Act
      const refusal = await asyncRefusalOf(() => extractStatementLines(notAPdf));

      // Assert
      expect(refusal.name).toBe('StatementError');
      expect(refusal.message).toMatch(/statement PDF could not be read/i);
      // pdfjs's own reason rides along, never a bare prefix.
      expect(refusal.message).not.toMatch(/could not be read: ?$/);
    },
    PDF_TIMEOUT_MS,
  );

  it(
    'reads every page in order: the summary page before the breakdown page',
    async () => {
      // Arrange - Your earnings on page 1 and again in the breakdown on page 2.
      const pdf = minimalPdfPages([
        [
          { y: 740, parts: [{ x: LABEL_X, text: 'Weekly Summary' }] },
          labelAndValue(700, 'Your earnings', '$1,150.88'),
        ],
        [
          { y: 740, parts: [{ x: LABEL_X, text: 'Breakdown of Your earnings' }] },
          labelAndValue(700, 'Fare', '$946.60'),
          labelAndValue(680, 'Other earnings', '$35.23'),
          labelAndValue(660, 'Tip', '$169.05'),
          labelAndValue(640, 'Your earnings', '$1,150.88'),
        ],
      ]);

      // Act
      const lines = await extractStatementLines(pdf.toString('base64'));

      // Assert
      expect(lines).toStrictEqual([
        'Weekly Summary',
        'Your earnings $1,150.88',
        'Breakdown of Your earnings',
        'Fare $946.60',
        'Other earnings $35.23',
        'Tip $169.05',
        'Your earnings $1,150.88',
      ]);
      expect(parseStatementLines(lines).totalCents).toBe(115088);
    },
    PDF_TIMEOUT_MS,
  );

  it(
    'keeps a row together when its baselines jitter by a fraction of a point',
    async () => {
      // Arrange - the value sits 0.6 pt below the label, straddling a rounding boundary.
      const pdf = minimalPdf([
        {
          y: 580.4,
          parts: [{ x: LABEL_X, text: 'Tip' }],
        },
        {
          y: 579.8,
          parts: [{ x: VALUE_X, text: '$2.00' }],
        },
        labelAndValue(560, 'Your earnings', '$2.00'),
      ]);

      // Act
      const lines = await extractStatementLines(pdf.toString('base64'));

      // Assert
      expect(lines).toStrictEqual(['Tip $2.00', 'Your earnings $2.00']);
    },
    PDF_TIMEOUT_MS,
  );
});
