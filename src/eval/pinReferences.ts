import { writeFile } from 'node:fs/promises';

import { withDatasetDb } from '../agent/chatCommand.js';
import { DEFAULT_QUESTION_SET, questionSetOf, type QuestionSetName } from './questionSets.js';
import {
  referencesPathOf,
  renderReferencesFile,
  verifyReferences,
  type QuestionReference,
} from './references.js';

// The pin-references command (his order of 2026-10-16): derive one data
// dir's reference pins for one question set from its own read model and
// write them beside its CSVs (references.json for the capability set,
// references-meaning.json for the meaning set; questionSets.ts), so the
// same question has a known right answer over that data until it is
// re-pinned. Run once per snapshot of his real weeks (data-snapshots/<date>/,
// outside git) and once for the committed golden week (golden-web/,
// verified in CI). The written pins are read back by their own SQL before
// the file lands, so the command cannot write a pin the data does not hold.

export interface PinReferencesOptions {
  readonly dataDir: string;
  /** The question set to pin; the capability set when absent. */
  readonly set?: QuestionSetName;
  readonly now?: () => Date;
}

export interface PinReferencesResult {
  readonly filePath: string;
  readonly questions: readonly QuestionReference[];
  readonly report: string;
}

function factsLine(reference: QuestionReference): string {
  const facts =
    reference.facts.length === 0
      ? 'no fact pinned'
      : reference.facts.map((fact) => fact.label).join('; ');
  return `Q${String(reference.number)} ${reference.trust.join(' or ')}: ${facts}`;
}

export async function pinReferences(options: PinReferencesOptions): Promise<PinReferencesResult> {
  const set = questionSetOf(options.set ?? DEFAULT_QUESTION_SET);
  const filePath = referencesPathOf(options.dataDir, set.referencesFile);
  const label = 'pinned';
  const questions = await withDatasetDb([{ label, dir: options.dataDir }], async (db) => {
    const derived = set.derive(db);
    const problems = verifyReferences(db, derived);
    if (problems.length > 0) {
      throw new Error(`derived pins do not read back: ${problems.join('; ')}`);
    }
    return derived;
  });
  const pinnedAt = (options.now ?? (() => new Date()))().toISOString();
  await writeFile(filePath, renderReferencesFile({ pinnedAt, questions }), 'utf8');
  const report = [
    `Pinned ${String(questions.length)} ${set.name} questions to ${filePath}`,
    ...questions.map(factsLine),
  ].join('\n');
  return { filePath, questions, report };
}
