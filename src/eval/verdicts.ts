import { z } from 'zod';
import { describeZodIssues } from '../schemas.js';
import {
  ANSWERS_HEADING,
  CHECKS_HEADING,
  CHECKS_TABLE_HEADER,
  DETAILS_HEADING,
  DRIVER_VERDICT_LINE,
  PENDING_HEADER_LINE,
  PENDING_VERDICT,
  QUESTION_HEADING,
  VERDICT_HEADING,
  fencedLinesOf,
  isHeading,
} from './transcriptShape.js';

// His verdicts are the spec (the grader-first principle, learning/
// grader-first.md in the workspace, 2026-10-27). Each paid run gets a
// verdicts file beside its transcript: one of four fixed words per judged
// question, his own words in a one-line note. The tally writes his verdict
// under each judged question of the transcript (the shape transcriptShape.ts
// declares and capability.ts renders), sets every unjudged question back to
// pending, and writes into the header how often the mechanical checks agreed
// with him: a PASS agrees with useful or correctly declines, a FAIL (or an
// errored question, which has no checks) with not useful or wrong. The
// agreement rate run over run is what tells us whether the grader is worth
// trusting. The tally reads only the renderer's own structure, outside the
// fences model text lives in; it never reads the model's prose.

export const VERDICT_WORDS = ['useful', 'not useful', 'wrong', 'correctly declines'] as const;
export type VerdictWord = (typeof VERDICT_WORDS)[number];

const VerdictSchema = z.object({
  question: z.number().int().positive(),
  verdict: z.enum(VERDICT_WORDS),
  note: z.string().refine((note) => !/[\r\n]/.test(note), 'the note is one line'),
});
const VerdictsFileSchema = z.object({ verdicts: z.array(VerdictSchema).min(1) });

export type Verdict = z.infer<typeof VerdictSchema>;
export type VerdictsFile = z.infer<typeof VerdictsFileSchema>;

export type ParsedVerdicts = { ok: true; file: VerdictsFile } | { ok: false; problem: string };

/** The verdicts file as JSON text: the schema, then one verdict per question. */
export function parseVerdictsFile(text: string): ParsedVerdicts {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, problem: `verdicts file: not JSON (${detail})` };
  }
  const parsed = VerdictsFileSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, problem: `verdicts file: ${describeZodIssues(parsed.error)}` };
  }
  const seen = new Set<number>();
  for (const { question } of parsed.data.verdicts) {
    if (seen.has(question)) {
      return { ok: false, problem: `verdicts file: question ${String(question)} is judged twice` };
    }
    seen.add(question);
  }
  return { ok: true, file: parsed.data };
}

const USEFUL_WORDS: readonly VerdictWord[] = ['useful', 'correctly declines'];

/** A check PASS agrees with useful or correctly declines; a FAIL with not
 * useful or wrong. */
export function agreesWithChecks(verdict: VerdictWord, checksPassed: boolean): boolean {
  return USEFUL_WORDS.includes(verdict) === checksPassed;
}

/** What the mechanical checks said of one question: pass or fail from its
 * checks table, error when the question has no table (it never answered). */
export type MechanicalResult = 'pass' | 'fail' | 'error';

export interface TallyRow {
  question: number;
  verdict: VerdictWord;
  mechanical: MechanicalResult;
  agreed: boolean;
}

export interface TallyCounts {
  judged: number;
  /** Judged useful or correctly declines. */
  useful: number;
  agreed: number;
}

export type Tally =
  | ({ ok: true; transcript: string; rows: readonly TallyRow[] } & TallyCounts)
  | { ok: false; problem: string };

const CHECK_ROW = /^\| [^|]+ \| (pass|fail) \| /;

/** The transcript's lines with the renderer's structure marked: a line
 * inside a fence is model text and never a heading. */
interface Structured {
  readonly lines: readonly string[];
  readonly fenced: readonly boolean[];
}

function structuredOf(text: string): Structured {
  const lines = text.split('\n');
  return { lines, fenced: fencedLinesOf(lines) };
}

function sliceOf(text: Structured, start: number, end: number): Structured {
  return { lines: text.lines.slice(start, end), fenced: text.fenced.slice(start, end) };
}

/** The first structural line (outside any fence) from `from` on that
 * satisfies the predicate, or -1. */
function findStructural(text: Structured, predicate: (line: string) => boolean, from = 0): number {
  for (let index = from; index < text.lines.length; index += 1) {
    const line = text.lines[index];
    if (line !== undefined && !text.fenced[index] && predicate(line)) return index;
  }
  return -1;
}

/** One question's block of the Details section, its heading included. */
interface DetailsBlock {
  readonly question: number;
  readonly start: number;
  readonly end: number;
}

function detailsBlocksOf(text: Structured, detailsAt: number): readonly DetailsBlock[] {
  const starts: number[] = [];
  let at = findStructural(text, (line) => QUESTION_HEADING.test(line), detailsAt + 1);
  while (at >= 0) {
    starts.push(at);
    at = findStructural(text, (line) => QUESTION_HEADING.test(line), at + 1);
  }
  return starts.map((start, position) => ({
    question: Number(QUESTION_HEADING.exec(text.lines[start] ?? '')?.[1]),
    start,
    end: starts[position + 1] ?? text.lines.length,
  }));
}

/** The body under a heading: from the line after it to the next heading. */
function bodyRangeOf(block: Structured, heading: string): { start: number; end: number } | null {
  const headingAt = findStructural(block, (line) => line === heading);
  if (headingAt < 0) return null;
  const nextAt = findStructural(block, isHeading, headingAt + 1);
  return { start: headingAt + 1, end: nextAt < 0 ? block.lines.length : nextAt };
}

function mechanicalResultOf(block: Structured): MechanicalResult {
  const range = bodyRangeOf(block, CHECKS_HEADING);
  if (range === null) return 'error';
  const cells = block.lines
    .slice(range.start, range.end)
    .filter((line) => line !== CHECKS_TABLE_HEADER)
    .map((line) => CHECK_ROW.exec(line)?.[1])
    .filter((cell): cell is string => cell !== undefined);
  if (cells.length === 0) return 'error';
  return cells.every((cell) => cell === 'pass') ? 'pass' : 'fail';
}

function verdictTextOf(verdict: Verdict): string {
  return verdict.note === '' ? verdict.verdict : `${verdict.verdict}: ${verdict.note}`;
}

/** The block with the text written under its verdict heading in place of
 * whatever stood there (pending, or an earlier tally): a blank line, the
 * text, then the blank lines the old body ended with (none before a next
 * question; one when the transcript ends in a newline). */
function withVerdictText(block: Structured, text: string): readonly string[] {
  const range = bodyRangeOf(block, VERDICT_HEADING);
  if (range === null) return block.lines;
  const body = block.lines.slice(range.start, range.end);
  const lastText = [...body].reverse().findIndex((line) => line !== '');
  const trailingBlanks = lastText < 0 ? body.length : lastText;
  return [
    ...block.lines.slice(0, range.start),
    '',
    text,
    ...Array<string>(trailingBlanks).fill(''),
    ...block.lines.slice(range.end),
  ];
}

function headerLineOf(counts: TallyCounts): string {
  return `${DRIVER_VERDICT_LINE} ${String(counts.useful)} of ${String(counts.judged)} judged questions useful or correctly declining; checks agreed with his verdict on ${String(counts.agreed)} of ${String(counts.judged)}`;
}

function countsOf(rows: readonly TallyRow[]): TallyCounts {
  return {
    judged: rows.length,
    useful: rows.filter((row) => USEFUL_WORDS.includes(row.verdict)).length,
    agreed: rows.filter((row) => row.agreed).length,
  };
}

/** His verdicts tallied into the transcript: the rows, the counts, and the
 * transcript with each judged question's verdict, every unjudged question
 * back to pending, and the header line written in. A verdict for a
 * question the transcript does not hold, or that has no verdict slot (an
 * errored question of an older transcript), is refused by number, and
 * nothing is written. */
export function tallyVerdicts(transcript: string, file: VerdictsFile): Tally {
  const text = structuredOf(transcript);
  const answersAt = findStructural(text, (line) => line === ANSWERS_HEADING);
  const detailsAt = findStructural(text, (line) => line === DETAILS_HEADING, answersAt + 1);
  if (answersAt < 0 || detailsAt < 0) {
    return { ok: false, problem: 'transcript: no Answers and Details sections' };
  }
  const blocks = new Map(
    detailsBlocksOf(text, detailsAt).map((block) => [block.question, block] as const),
  );
  const unplaceable = file.verdicts.filter((verdict) => {
    const block = blocks.get(verdict.question);
    return (
      block === undefined ||
      bodyRangeOf(sliceOf(text, block.start, block.end), VERDICT_HEADING) === null
    );
  });
  if (unplaceable.length > 0) {
    const names = unplaceable.map((verdict) => `Q${String(verdict.question)}`).join(', ');
    return { ok: false, problem: `verdicts file: ${names} not in the transcript` };
  }
  const verdicts = new Map(file.verdicts.map((verdict) => [verdict.question, verdict] as const));
  const rows = [...blocks.values()].flatMap((block): TallyRow[] => {
    const verdict = verdicts.get(block.question);
    if (verdict === undefined) return [];
    const mechanical = mechanicalResultOf(sliceOf(text, block.start, block.end));
    const row: TallyRow = {
      question: block.question,
      verdict: verdict.verdict,
      mechanical,
      agreed: agreesWithChecks(verdict.verdict, mechanical === 'pass'),
    };
    return [row];
  });
  const counts = countsOf(rows);
  const header = text.lines
    .slice(0, answersAt)
    .map((line) => (line.startsWith(DRIVER_VERDICT_LINE) ? headerLineOf(counts) : line));
  const firstBlockAt = [...blocks.values()][0]?.start ?? text.lines.length;
  const details = [...blocks.values()].flatMap((block) => {
    const verdict = verdicts.get(block.question);
    const blockText = sliceOf(text, block.start, block.end);
    return withVerdictText(
      blockText,
      verdict === undefined ? PENDING_VERDICT : verdictTextOf(verdict),
    );
  });
  return {
    ok: true,
    transcript: [...header, ...text.lines.slice(answersAt, firstBlockAt), ...details].join('\n'),
    rows,
    ...counts,
  };
}

/** The tally as lines for the terminal: the header line, then one line per
 * judged question. */
export function renderTally(tally: Extract<Tally, { ok: true }>): string {
  return [
    headerLineOf(tally),
    ...tally.rows.map(
      (row) =>
        `Q${String(row.question)}: ${row.verdict}; checks ${row.mechanical}; ${row.agreed ? 'agreed' : 'disagreed'}`,
    ),
  ].join('\n');
}

export { PENDING_HEADER_LINE };
