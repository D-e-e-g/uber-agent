import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withDatasetDb, type DataDirArg } from '../agent/chatCommand.js';
import { buildSystemPrompt } from '../agent/prompts.js';
import type { LlmAdapter } from '../llm/adapter.js';
import {
  CAPABILITY_QUESTIONS,
  renderCapabilityReport,
  runCapabilityEval,
  verdictOf,
} from './capability.js';
import {
  deriveReferences,
  loadReferences,
  referencesPathOf,
  verifyReferences,
} from './references.js';
import type { QueryDb } from '../agent/queryDb.js';
import type { CapabilityEvalOptions } from './capability.js';

// The eval-capability command: the real run of the eleven questions through the
// configured model, the transcript to the agent workspace. cli.ts parses the
// arguments and builds the adapter first, so a missing key refuses before
// any file is read or written; the report directory is made before the
// first paid call, so an unwritable path is found before the money is spent.
// With exactly one --data dir that carries references.json, its pins are
// read back against the data before the first call, and must equal what
// the templates derive from it today: stale pins (the data changed, or a
// template did, or a question is missing) refuse the run (re-pin with
// pin-references) instead of grading answers against numbers the data or
// the code no longer holds.

export interface CapabilityCommandOptions {
  readonly dataDirs: readonly DataDirArg[];
  readonly reportPath: string;
  /** The numbers of the questions to ask; empty asks every one. */
  readonly questionNumbers?: readonly number[];
  readonly adapter: LlmAdapter;
  readonly model: string;
  readonly print: (line: string) => void;
}

type References = NonNullable<CapabilityEvalOptions['references']>;

/** The pins of the one data dir, verified against it; undefined when the
 * run has more than one dir or the dir carries no pin file. */
async function resolveReferences(
  dataDirs: readonly DataDirArg[],
  db: QueryDb,
): Promise<References | undefined> {
  const only = dataDirs.length === 1 ? dataDirs[0] : undefined;
  if (only === undefined) return undefined;
  const set = await loadReferences(only.dir);
  if (set === null) return undefined;
  const source = referencesPathOf(only.dir);
  const problems = [
    ...verifyReferences(db, set.questions),
    ...(isDeepStrictEqual(deriveReferences(db), set.questions)
      ? []
      : ['the pins are not what the templates derive from this data today']),
  ];
  if (problems.length > 0) {
    throw new Error(
      `${source} is stale for its data, re-pin with pin-references: ${problems.join('; ')}`,
    );
  }
  return { ...set, source };
}

/** The fixed questions with these numbers, in their fixed order; every
 * question when none is named. */
function questionsOf(numbers: readonly number[]) {
  if (numbers.length === 0) return CAPABILITY_QUESTIONS;
  return CAPABILITY_QUESTIONS.filter((question) => numbers.includes(question.number));
}

/** Returns whether every question answered and every mechanical check passed. */
export async function runCapabilityCommand(options: CapabilityCommandOptions): Promise<boolean> {
  await mkdir(path.dirname(options.reportPath), { recursive: true });
  const run = await withDatasetDb(options.dataDirs, async (db) => {
    const references = await resolveReferences(options.dataDirs, db);
    options.print(`Reference pins: ${references?.source ?? 'none'}`);
    return runCapabilityEval({
      adapter: options.adapter,
      db,
      system: buildSystemPrompt(),
      model: options.model,
      labels: options.dataDirs.map((arg) => arg.label),
      references,
      questions: questionsOf(options.questionNumbers ?? []),
      // The transcript is on disk after every question, so a paid run that
      // dies midway keeps what it paid for; a write that fails ends the run.
      onQuestion: (partial) =>
        writeFile(options.reportPath, renderCapabilityReport(partial), 'utf8'),
    });
  });
  // The final write covers a run with no questions, when onQuestion never fired.
  await writeFile(options.reportPath, renderCapabilityReport(run), 'utf8');
  for (const question of run.questions) {
    options.print(
      `Q${String(question.question.number)} ${verdictOf(question)} (${String(question.calls)} calls)`,
    );
  }
  options.print(`Transcript: ${options.reportPath}`);
  return run.pass;
}
