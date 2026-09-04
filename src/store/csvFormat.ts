import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ZodError } from 'zod';
import { describeZodIssues } from '../schemas.js';

// The format layer every store CSV shares: RFC-4180 minimal quoting, a
// lenient record parser, header + row validation that fails with file:line,
// strict numeric field parsers, and the two-phase atomic publish. Domain
// stores (csv.ts, weather.ts) own their column orders and schemas; this
// module owns nothing domain-specific.

// --- serialization ---

/** RFC-4180 minimal quoting: bare unless the field needs protection. Quoting
 * is deterministic (a field is quoted iff it carries a quote, comma, or
 * newline), so parse -> serialize reproduces a canonically quoted file
 * byte-for-byte. */
function escapeField(field: string): string {
  return /[",\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
}

export function toCsv(header: string, rows: readonly (readonly string[])[]): string {
  const lines = rows.map((fields) => fields.map(escapeField).join(','));
  return [header, ...lines].join('\n') + '\n';
}

const CANONICAL_DECIMAL = /^-?\d+(\.\d+)?$/;

/** Print a number the way the strict decimal parsers below read it back.
 * JavaScript renders |n| < 1e-6 or >= 1e21 in exponent notation, which the
 * parsers refuse - so refuse it HERE, at write time, rather than poisoning a
 * file that every later load would reject. */
export function formatDecimal(value: number, field: string): string {
  const text = String(value);
  if (!CANONICAL_DECIMAL.test(text)) {
    throw new Error(`${field} cannot be stored as a plain decimal: ${text}`);
  }
  return text;
}

// --- parsing ---

/** Split CSV text into records with lenient RFC-4180 quoting: quoted fields
 * honor embedded commas, doubled quotes, and newlines; a quote appearing
 * mid-field is taken literally rather than rejected. Everything the stores
 * WRITE is strictly escaped, so their own output always re-parses exactly. */
function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"' && current === '') {
      inQuotes = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else if (char === '\n') {
      fields.push(current);
      records.push(fields);
      fields = [];
      current = '';
    } else {
      current += char;
    }
  }
  if (inQuotes) {
    throw new Error('unterminated quoted field');
  }
  if (current !== '' || fields.length > 0) {
    fields.push(current);
    records.push(fields);
  }
  return records;
}

export function parseWholeNumber(text: string, field: string): number {
  if (!/^\d+$/.test(text)) {
    throw new Error(`${field} is not a whole number: ${JSON.stringify(text)}`);
  }
  return Number(text);
}

export function parseNonnegativeDecimal(text: string, field: string): number {
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`${field} is not a non-negative number: ${JSON.stringify(text)}`);
  }
  return Number(text);
}

export function parseSignedDecimal(text: string, field: string): number {
  if (!/^-?\d+(\.\d+)?$/.test(text)) {
    throw new Error(`${field} is not a number: ${JSON.stringify(text)}`);
  }
  return Number(text);
}

/** The 1-based line a data row sits on: the header is line 1. */
export function csvLineOf(rowIndex: number): number {
  return rowIndex + 2;
}

/** One line of detail per failure: zod issues read "field: message" (never a
 * raw multi-line issue dump); anything else keeps its own message. */
function describeRowError(error: unknown): string {
  if (error instanceof ZodError) return describeZodIssues(error);
  return error instanceof Error ? error.message : String(error);
}

/** Validate the header, then map every row through `fromFields`, rewrapping
 * any failure with `file:line:` so a hand-edited or corrupted file names the
 * exact offending row. */
export function parseRows<T>(
  file: string,
  text: string,
  header: string,
  fromFields: (fields: readonly string[]) => T,
): T[] {
  let records: string[][];
  try {
    records = parseCsvRecords(text);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${file}: ${detail}`, { cause: error });
  }
  const [headerRecord, ...rows] = records;
  const expectedFieldCount = header.split(',').length;
  if (headerRecord === undefined || headerRecord.join(',') !== header) {
    throw new Error(`${file}:1: unexpected header - expected "${header}"`);
  }
  return rows.map((fields, index) => {
    const line = csvLineOf(index);
    if (fields.length !== expectedFieldCount) {
      throw new Error(
        `${file}:${String(line)}: expected ${String(expectedFieldCount)} fields, got ${String(fields.length)}`,
      );
    }
    try {
      return fromFields(fields);
    } catch (error: unknown) {
      throw new Error(`${file}:${String(line)}: ${describeRowError(error)}`, { cause: error });
    }
  });
}

// --- filesystem ---

/** Read a store file, or null when it does not exist yet. Any other failure
 * (EACCES, EIO) propagates: only ENOENT means "fresh store". */
export async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface CsvFileContent {
  file: string;
  content: string;
}

/**
 * Two-phase atomic save: stage every file as a temp sibling first, and only
 * when every write has succeeded publish them via same-directory renames.
 * A failure during staging leaves the live files untouched; renames after a
 * successful same-dir write fail only on hard faults (EIO/EACCES), so the
 * window for a torn cross-file snapshot is near-zero. Staged temp files are
 * cleaned up on any failure. Creates the directory when missing.
 */
export async function saveFilesAtomically(
  dir: string,
  files: readonly CsvFileContent[],
): Promise<void> {
  await mkdir(dir, { recursive: true });
  const entries = files.map(({ file, content }) => ({
    content,
    finalPath: path.join(dir, file),
    tempPath: path.join(dir, `${file}.tmp`),
  }));
  try {
    await Promise.all(entries.map((entry) => writeFile(entry.tempPath, entry.content, 'utf8')));
    await Promise.all(entries.map((entry) => rename(entry.tempPath, entry.finalPath)));
  } catch (error: unknown) {
    // Best-effort cleanup: a temp already renamed away is simply gone (ENOENT).
    await Promise.allSettled(entries.map((entry) => unlink(entry.tempPath)));
    throw error;
  }
}
