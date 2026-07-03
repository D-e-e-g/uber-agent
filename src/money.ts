const CENTS_PER_DOLLAR = 100;

// Optional $, digits with optional US thousands grouping, optional 1-2 decimals.
// Negative amounts never appear on Uber earnings screens and are rejected.
const DOLLAR_AMOUNT_PATTERN = /^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;

export function parseDollarsToCents(input: string): number {
  const trimmed = input.trim();
  if (!DOLLAR_AMOUNT_PATTERN.test(trimmed)) {
    throw new Error(`Not a valid non-negative dollar amount: ${JSON.stringify(input)}`);
  }
  const [dollarsPart, decimalsPart = ''] = trimmed
    .replace('$', '')
    .replaceAll(',', '')
    .split('.');
  const cents =
    Number(dollarsPart) * CENTS_PER_DOLLAR + Number(decimalsPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) {
    throw new Error(`Dollar amount out of safe integer range: ${JSON.stringify(input)}`);
  }
  return cents;
}

// Golden CSVs store Python-float-style numbers: at least one decimal digit,
// trailing zero trimmed ("0.0", "166.1", "18.01"). Formatting is done in pure
// integer arithmetic so no float ever touches the money.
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
