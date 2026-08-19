import { describe, expect, it } from 'vitest';
import {
  formatCentsToDisplayDollars,
  formatCentsToDollars,
  parseDollarsToCents,
} from '../src/money.js';

describe('parseDollarsToCents', () => {
  it('parses plain dollar-decimal strings as stored in the golden CSVs', () => {
    expect(parseDollarsToCents('18.01')).toBe(1801);
    expect(parseDollarsToCents('6.46')).toBe(646);
    expect(parseDollarsToCents('166.1')).toBe(16610);
    expect(parseDollarsToCents('0.0')).toBe(0);
  });

  it('parses screen-formatted amounts with $ sign and thousands commas', () => {
    expect(parseDollarsToCents('$28.87')).toBe(2887);
    expect(parseDollarsToCents('1,150.88')).toBe(115088);
    expect(parseDollarsToCents('$1,150.88')).toBe(115088);
  });

  it('parses multi-group and two-digit-lead thousands commas', () => {
    // Mutation audit: both regex quantifiers on the comma grouping were
    // unpinned - no test used more than one comma group.
    expect(parseDollarsToCents('1,234,567.89')).toBe(123456789);
    expect(parseDollarsToCents('12,345')).toBe(1234500);
  });

  it('parses whole-dollar amounts', () => {
    expect(parseDollarsToCents('5')).toBe(500);
    expect(parseDollarsToCents('$12')).toBe(1200);
  });

  it('trims surrounding whitespace', () => {
    expect(parseDollarsToCents(' $12.34 ')).toBe(1234);
  });

  it('is exact where binary floating point is not', () => {
    expect(parseDollarsToCents('0.1')).toBe(10);
    expect(parseDollarsToCents('0.29')).toBe(29);
  });

  it.each([
    '',
    '   ',
    'abc',
    '-5.00',
    '$-5.00',
    '12.345',
    '.5',
    '12.',
    '1,15.88',
    'NaN',
    'Infinity',
  ])('rejects invalid input %j', (bad) => {
    expect(() => parseDollarsToCents(bad)).toThrow();
  });

  it('rejects amounts beyond the safe integer range', () => {
    expect(() => parseDollarsToCents('99999999999999999')).toThrow();
  });
});

// Shared guard table: both formatters carry the identical guard, and a case
// added here covers both twins - the display formatter's guard once went
// untested precisely because the tables were separate.
const INVALID_CENTS_CASES = [
  12.5,
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
];

describe('formatCentsToDollars', () => {
  it('formats two-decimal amounts', () => {
    expect(formatCentsToDollars(1801)).toBe('18.01');
    expect(formatCentsToDollars(646)).toBe('6.46');
    expect(formatCentsToDollars(105)).toBe('1.05');
    expect(formatCentsToDollars(115088)).toBe('1150.88');
  });

  it('trims the trailing zero to match the golden CSV number style', () => {
    expect(formatCentsToDollars(16610)).toBe('166.1');
    expect(formatCentsToDollars(500)).toBe('5.0');
    expect(formatCentsToDollars(0)).toBe('0.0');
  });

  it.each(INVALID_CENTS_CASES)('rejects non-integer, negative, or unsafe cents: %d', (bad) => {
    expect(() => formatCentsToDollars(bad)).toThrow();
  });

  it('round-trips every golden CSV formatting shape', () => {
    for (const original of ['18.01', '166.1', '0.0', '5.0', '1150.88']) {
      expect(formatCentsToDollars(parseDollarsToCents(original))).toBe(original);
    }
  });
});

describe('formatCentsToDisplayDollars', () => {
  it('always renders two decimals, matching the app screen', () => {
    expect(formatCentsToDisplayDollars(1250)).toBe('12.50');
    expect(formatCentsToDisplayDollars(0)).toBe('0.00');
    expect(formatCentsToDisplayDollars(1801)).toBe('18.01');
  });

  it.each(INVALID_CENTS_CASES)('rejects non-integer, negative, or unsafe cents: %d', (bad) => {
    // Mutation audit: this guard could be deleted outright and no test
    // noticed - only the CSV formatter's twin guard was pinned.
    expect(() => formatCentsToDisplayDollars(bad)).toThrow();
  });
});
