import type { QueryDb } from '../agent/queryDb.js';
import { CAPABILITY_QUESTIONS, type CapabilityQuestion } from './capability.js';
import { MEANING_QUESTIONS } from './meaningQuestions.js';
import { deriveMeaningReferences } from './meaningReferences.js';
import { deriveReferences, REFERENCES_FILE, type QuestionReference } from './references.js';

// The question sets the eval and the pin command run (diagnosis spec
// section 5): each set is its questions, the templates that derive its
// pins from a data dir, and the pins file it keeps beside that data. One
// set per --set value; the capability set is the default so every
// existing command line keeps its meaning.

export const QUESTION_SET_NAMES = ['capability', 'meaning'] as const;
export type QuestionSetName = (typeof QUESTION_SET_NAMES)[number];

export interface QuestionSet {
  readonly name: QuestionSetName;
  readonly questions: readonly CapabilityQuestion[];
  readonly derive: (db: QueryDb) => readonly QuestionReference[];
  /** The pins file beside a data dir. */
  readonly referencesFile: string;
}

export const MEANING_REFERENCES_FILE = 'references-meaning.json';

const QUESTION_SETS: readonly QuestionSet[] = [
  {
    name: 'capability',
    questions: CAPABILITY_QUESTIONS,
    derive: deriveReferences,
    referencesFile: REFERENCES_FILE,
  },
  {
    name: 'meaning',
    questions: MEANING_QUESTIONS,
    derive: deriveMeaningReferences,
    referencesFile: MEANING_REFERENCES_FILE,
  },
];

export const DEFAULT_QUESTION_SET: QuestionSetName = 'capability';

export function isQuestionSetName(value: string): value is QuestionSetName {
  return QUESTION_SET_NAMES.some((name) => name === value);
}

export function questionSetOf(name: QuestionSetName): QuestionSet {
  const set = QUESTION_SETS.find((candidate) => candidate.name === name);
  if (set === undefined) throw new Error(`no question set named ${name}`);
  return set;
}
