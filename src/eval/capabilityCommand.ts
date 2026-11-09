import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withDatasetDb, type DataDirArg } from '../agent/chatCommand.js';
import { buildSystemPrompt } from '../agent/prompts.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { renderCapabilityReport, runCapabilityEval, verdictOf } from './capability.js';
import { loadReferences, referencesPathOf, verifyReferences } from './references.js';
import {
  DEFAULT_QUESTION_SET,
  questionSetOf,
  type QuestionSet,
  type QuestionSetName,
} from './questionSets.js';
import type { QueryDb } from '../agent/queryDb.js';
import type { CapabilityEvalOptions } from './capability.js';

// The eval-capability command: the real run of one question set (the
// eleven capability questions by default, or the meaning set; questionSets.ts)
// through the configured model, the transcript to the agent workspace.
// cli.ts parses the arguments and builds the adapter first, so a missing
// key refuses before any file is read or written; the report directory is
// made before the first paid call, so an unwritable path is found before
// the money is spent. With exactly one --data dir that carries the set's
// pins file, its pins are read back against the data before the first
// call, and must equal what the set's templates derive from it today:
// stale pins (the data changed, or a template did, or a question is
// missing) refuse the run (re-pin with pin-references) instead of grading
// answers against numbers the data or the code no longer holds.

export interface CapabilityCommandOptions {
  readonly dataDirs: readonly DataDirArg[];
  readonly reportPath: string;
  /** The question set to run; the capability set when absent. */
  readonly set?: QuestionSetName;
  /** The numbers of the set's questions to ask; empty asks every one. */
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
  set: QuestionSet,
): Promise<References | undefined> {
  const only = dataDirs.length === 1 ? dataDirs[0] : undefined;
  if (only === undefined) return undefined;
  const pins = await loadReferences(only.dir, set.referencesFile);
  if (pins === null) return undefined;
  const source = referencesPathOf(only.dir, set.referencesFile);
  const problems = [
    ...verifyReferences(db, pins.questions),
    ...(isDeepStrictEqual(set.derive(db), pins.questions)
      ? []
      : ['the pins are not what the templates derive from this data today']),
  ];
  if (problems.length > 0) {
    throw new Error(
      `${source} is stale for its data, re-pin with pin-references --set ${set.name}: ${problems.join('; ')}`,
    );
  }
  return { ...pins, source };
}

/** The set's questions with these numbers, in their fixed order; every
 * question when none is named. */
function questionsOf(set: QuestionSet, numbers: readonly number[]) {
  if (numbers.length === 0) return set.questions;
  return set.questions.filter((question) => numbers.includes(question.number));
}

/** Returns whether every question answered and every mechanical check passed. */
export async function runCapabilityCommand(options: CapabilityCommandOptions): Promise<boolean> {
  await mkdir(path.dirname(options.reportPath), { recursive: true });
  const set = questionSetOf(options.set ?? DEFAULT_QUESTION_SET);
  const run = await withDatasetDb(options.dataDirs, async (db) => {
    const references = await resolveReferences(options.dataDirs, db, set);
    options.print(`Question set: ${set.name}`);
    options.print(`Reference pins: ${references?.source ?? 'none'}`);
    return runCapabilityEval({
      adapter: options.adapter,
      db,
      system: buildSystemPrompt(),
      model: options.model,
      labels: options.dataDirs.map((arg) => arg.label),
      references,
      questionSet: set.name,
      questions: questionsOf(set, options.questionNumbers ?? []),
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
