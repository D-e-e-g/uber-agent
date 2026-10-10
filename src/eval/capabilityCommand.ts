import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withDatasetDb, type DataDirArg } from '../agent/chatCommand.js';
import { buildSystemPrompt } from '../agent/prompts.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { renderCapabilityReport, runCapabilityEval, type QuestionRun } from './capability.js';

// The eval-capability command: the real run of the 10 questions through the
// configured model, the transcript to the agent workspace. cli.ts parses the
// arguments and builds the adapter first, so a missing key refuses before
// any file is read or written; the report directory is made before the
// first paid call, so an unwritable path is found before the money is spent.

export interface CapabilityCommandOptions {
  readonly dataDirs: readonly DataDirArg[];
  readonly reportPath: string;
  readonly adapter: LlmAdapter;
  readonly model: string;
  readonly print: (line: string) => void;
}

function verdictOf(question: QuestionRun): string {
  if (question.outcome === null) return `ERROR (${question.error?.kind ?? 'harness'})`;
  return question.checks.every((check) => check.pass) ? 'PASS' : 'FAIL';
}

/** Returns whether every question answered and every mechanical check passed. */
export async function runCapabilityCommand(options: CapabilityCommandOptions): Promise<boolean> {
  await mkdir(path.dirname(options.reportPath), { recursive: true });
  const run = await withDatasetDb(options.dataDirs, (db) =>
    runCapabilityEval({
      adapter: options.adapter,
      db,
      system: buildSystemPrompt(),
      model: options.model,
      labels: options.dataDirs.map((arg) => arg.label),
    }),
  );
  await writeFile(options.reportPath, renderCapabilityReport(run), 'utf8');
  for (const question of run.questions) {
    options.print(
      `Q${String(question.question.number)} ${verdictOf(question)} (${String(question.calls)} calls)`,
    );
  }
  options.print(`Transcript: ${options.reportPath}`);
  return run.pass;
}
