const CENTS_PER_DOLLAR = 100;

// Optional $, digits with optional US thousands grouping, optional 1-2 decimals.
// Negative amounts never appear on Uber earnings screens and are rejected.
const DOLLAR_AMOUNT_PATTERN = /^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;

/**
 * Parse a dollar string ("18.01", "$28.87", "1,150.88", "166.1") into integer cents.
 * @throws when the input is not a non-negative dollar amount or overflows safe integers.
 */
export function parseDollarsToCents(input: string): number {
  const trimmed = input.trim();
  if (!DOLLAR_AMOUNT_PATTERN.test(trimmed)) {
    throw new Error(`Not a valid non-negative dollar amount: ${JSON.stringify(input)}`);
  }
  const [dollarsPart, decimalsPart = ''] = trimmed.replace('$', '').replaceAll(',', '').split('.');
  const cents = Number(dollarsPart) * CENTS_PER_DOLLAR + Number(decimalsPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) {
    throw new Error(`Dollar amount out of safe integer range: ${JSON.stringify(input)}`);
  }
  return cents;
}

/**
 * Format integer cents as the golden CSVs' Python-float-style dollar string:
 * at least one decimal digit, trailing zero trimmed ("0.0", "166.1", "18.01").
 * Pure integer arithmetic - no float ever touches the money.
 * @throws when cents is negative, fractional, or beyond safe integer range.
 */
export function formatCentsToDollars(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new Error(`Cents must be a non-negative safe integer, got: ${String(cents)}`);
  }
  const dollars = Math.floor(cents / CENTS_PER_DOLLAR);
  const remainder = cents % CENTS_PER_DOLLAR;
  if (remainder % 10 === 0) {
    return `${dollars}.${remainder / 10}`;
  }
  return `${dollars}.${String(remainder).padStart(2, '0')}`;
}

/** Human-facing money: always two decimals ("12.50"), matching how the Uber
 * app renders amounts on screen - the driver eyeballs the viewer, the ingest
 * report and its gate messages, and the eval report against the app. Display
 * only; the CSV canon above stays trailing-zero-trimmed. */
export function formatCentsToDisplayDollars(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new Error(`Cents must be a non-negative safe integer, got: ${String(cents)}`);
  }
  const dollars = Math.floor(cents / CENTS_PER_DOLLAR);
  const remainder = cents % CENTS_PER_DOLLAR;
  return `${dollars}.${String(remainder).padStart(2, '0')}`;
}
