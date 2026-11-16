import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from '../agent/goldenSource.js';
import {
  ScriptedAdapter,
  answerCall,
  queryCall,
  type ScriptedReply,
} from '../agent/scriptedAdapter.js';
import { renderAnswer } from '../../src/agent/chatLoop.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb } from '../../src/agent/queryDb.js';
import {
  renderCapabilityReport,
  runCapabilityEval,
  verdictOf,
  type CapabilityQuestion,
  type CapabilityRun,
} from '../../src/eval/capability.js';
import {
  ANSWERS_HEADING,
  CHECKS_TABLE_HEADER,
  DETAILS_HEADING,
} from '../../src/eval/transcriptShape.js';

// Number words in an answer (his decision of 2026-11-15, option B: count
// only, no gate). The numbers check reads digits, so a count written as a
// word ("Two of those days") is never held to a cited cell. The capability
// transcript reports it and nothing more: one line per answered question
// listing every number word of the answer text with the words around it,
// "one" included, for him to judge by eye, and one header line with the
// run's total. It never fails a check, never rejects a reply and changes
// no answer. The proof is the transcript the real eval and the real
// renderer write over the golden store, with a scripted model.

const ZONE_SQL =
  'SELECT dropoff_zone, zone_quality, COUNT(*) AS n FROM runs GROUP BY dropoff_zone, zone_quality ORDER BY n DESC';
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';
const SAMPLE = { n: 61, unit: 'runs', slice: 'every run' } as const;

const QUESTION_WORDS: CapabilityQuestion = {
  number: 1,
  title: 'Zone test',
  question: 'Where do my runs end?',
  evalOnly: false,
};
const QUESTION_DIGITS: CapabilityQuestion = {
  number: 2,
  title: 'Count test',
  question: 'How many runs did I log?',
  evalOnly: false,
};
const QUESTION_ERROR: CapabilityQuestion = {
  number: 3,
  title: 'Error test',
  question: 'Does rain pay?',
  evalOnly: false,
};

/** A count as a word ("Two"), a "one" that is no count, a compound
 * ("twenty-one"); and words that only hold a number word ("none",
 * "anyone") or start with one and are no cardinal ("tenth"). */
const WORDS_ANSWER =
  'Brooklyn (borough-wide) ends most runs. Two other boroughs trail it and none comes close. Hold out for this one before anyone else, on twenty-one of them it came tenth.';
const DIGITS_ANSWER = 'You logged 61 runs.';

const WORDS_REPLIES: readonly ScriptedReply[] = [
  queryCall(ZONE_SQL),
  answerCall({
    action: 'answer',
    answer: WORDS_ANSWER,
    missing: null,
    declined: false,
    sample: SAMPLE,
    caveats: ['one week'],
    evidence: ['q1'],
    ranked: [{ group: 'Brooklyn', n: 17 }],
  }),
];
const LONG_WORD_LENGTH = 60;
/** A control character inside a hit's word, a runaway word beside a hit,
 * a hit at the end of a runaway word, and a compound joined by the
 * non-breaking hyphen a model may print. */
const RUNAWAY_ANSWER = `You logged 61 runs, one\u001b more than ${'x'.repeat(LONG_WORD_LENGTH)} two and ${'y'.repeat(LONG_WORD_LENGTH)}.three or twenty\u2011one.`;
const REPEATED_WORDS = 25;
const REPEATED_ANSWER = `You logged 61 runs: ${Array<string>(REPEATED_WORDS).fill('one').join(' ')}.`;

function countReplies(answer: string): readonly ScriptedReply[] {
  return [
    queryCall(COUNT_SQL),
    answerCall({
      action: 'answer',
      answer,
      missing: null,
      declined: false,
      sample: SAMPLE,
      caveats: ['one week'],
      evidence: ['q1'],
      ranked: [],
    }),
  ];
}

/** Three replies that are not tool calls: the turn runs out of attempts. */
const ERROR_REPLIES: readonly ScriptedReply[] = ['not json', 'still not json', 'nope'];

const WORDS_LINE =
  'Number words (reported, never checked): 3 - "Two" in "ends most runs. Two other boroughs trail"; "one" in "out for this one before anyone else,"; "twenty-one" in "anyone else, on twenty-one of them it"';
const NONE_LINE = 'Number words (reported, never checked): none';
const CHECK_NAMES = [
  'grounded',
  'trustHonest',
  'caveatsPresent',
  'zoneQualityLabelled',
  'referenceNumbers',
];

function headerOf(report: string): string {
  return report.slice(0, report.indexOf(ANSWERS_HEADING));
}

/** One question's block of a section: from its heading to the next one. */
function questionIn(section: string, number: number): string {
  const start = section.indexOf(`### Q${String(number)}: `);
  if (start === -1) throw new Error(`no Q${String(number)} in the section`);
  const next = section.indexOf('\n### Q', start + 1);
  return next === -1 ? section.slice(start) : section.slice(start, next);
}

function answersOf(report: string): string {
  return report.slice(report.indexOf(ANSWERS_HEADING), report.indexOf(DETAILS_HEADING));
}

function detailsOf(report: string): string {
  return report.slice(report.indexOf(DETAILS_HEADING));
}

function numberWordLinesOf(text: string): readonly string[] {
  return text.split('\n').filter((line) => line.startsWith('Number words'));
}

describe('number words in the capability transcript: reported, never checked', () => {
  let db: QueryDb;

  beforeAll(async () => {
    db = openQueryDb(buildDataset([await loadGoldenSource()]));
  });

  afterAll(() => {
    db.close();
  });

  function runOf(
    questions: readonly CapabilityQuestion[],
    replies: readonly ScriptedReply[],
  ): Promise<CapabilityRun> {
    return runCapabilityEval({
      adapter: new ScriptedAdapter(replies),
      db,
      system: 'You answer the driver from his own data.',
      model: 'grok-4.6',
      labels: ['golden'],
      questions,
      now: () => new Date('2026-11-15T12:00:00.000Z'),
    });
  }

  it("each answered question's details list every number word of its answer in printed order with the words around it, or say none, and the header carries the run's total", async () => {
    // Arrange
    const run = await runOf(
      [QUESTION_WORDS, QUESTION_DIGITS],
      [...WORDS_REPLIES, ...countReplies(DIGITS_ANSWER)],
    );

    // Act
    const report = renderCapabilityReport(run);

    // Assert: one line per question, under its own heading in Details
    const details = detailsOf(report);
    expect(numberWordLinesOf(questionIn(details, 1))).toEqual([WORDS_LINE]);
    expect(numberWordLinesOf(questionIn(details, 2))).toEqual([NONE_LINE]);

    // Assert: the header's total, and nothing in the Answers section
    expect(numberWordLinesOf(headerOf(report))).toEqual([
      'Number words: 3 in 1 of 2 answers (reported, never checked)',
    ]);
    expect(numberWordLinesOf(answersOf(report))).toEqual([]);
  });

  it('an answer full of number words passes every check, is never sent back and reads as the model wrote it', async () => {
    // Arrange
    const run = await runOf(
      [QUESTION_WORDS, QUESTION_DIGITS],
      [...WORDS_REPLIES, ...countReplies(DIGITS_ANSWER)],
    );
    const [words] = run.questions;
    if (words?.outcome === null || words?.outcome === undefined) throw new Error('Q1 unanswered');

    // Act
    const report = renderCapabilityReport(run);

    // Assert: the run and the question pass, on the same five checks
    expect(run.pass).toBe(true);
    expect(headerOf(report)).toContain('Mechanical checks: PASS');
    expect(verdictOf(words)).toBe('PASS');
    expect(words.checks.map((check) => check.name)).toEqual(CHECK_NAMES);
    const checkRows = questionIn(detailsOf(report), 1)
      .split('\n')
      .filter((line) => line !== CHECKS_TABLE_HEADER && /^\| \w+ \| (?:pass|fail) \| /.test(line));
    expect(checkRows).toHaveLength(CHECK_NAMES.length);
    expect(checkRows.every((row) => row.includes('| pass |'))).toBe(true);

    // Assert: no reply was rejected, and the answer is the model's own text
    expect(words.rejections).toEqual([]);
    expect(words.calls).toBe(2);
    expect(words.outcome.answer.answer).toBe(WORDS_ANSWER);
    expect(questionIn(answersOf(report), 1)).toContain(
      ['```text', renderAnswer(words.outcome), '```'].join('\n'),
    );
  });

  it('a runaway word is cut on the line and the hit stays in view, a control character is dropped, and a compound on a non-breaking hyphen is one hit', async () => {
    // Arrange
    const run = await runOf([QUESTION_DIGITS], countReplies(RUNAWAY_ANSWER));
    const cutX = `${'x'.repeat(24)}...`;
    const cutY = `${'y'.repeat(24)}...`;

    // Act
    const report = renderCapabilityReport(run);

    // Assert
    expect(numberWordLinesOf(questionIn(detailsOf(report), 2))).toEqual([
      [
        'Number words (reported, never checked): 4 -',
        `"one" in "logged 61 runs, one more than ${cutX}";`,
        `"two" in "more than ${cutX} two and ${cutY} or";`,
        `"three" in "${cutX} two and ...${'y'.repeat(11)}.three or twenty\u2011one.";`,
        `"twenty\u2011one" in "and ${cutY} or twenty\u2011one."`,
      ].join(' '),
    ]);
  });

  it('an answer with more number words than a line should carry lists the first twenty and counts them all', async () => {
    // Arrange
    const run = await runOf([QUESTION_DIGITS], countReplies(REPEATED_ANSWER));

    // Act
    const [line, ...others] = numberWordLinesOf(
      questionIn(detailsOf(renderCapabilityReport(run)), 2),
    );

    // Assert
    expect(others).toEqual([]);
    expect(line?.startsWith('Number words (reported, never checked): 25 - "one" in "')).toBe(true);
    expect(line?.match(/"one" in "/g)).toHaveLength(20);
    expect(line?.endsWith('; and 5 more')).toBe(true);
    expect(numberWordLinesOf(headerOf(renderCapabilityReport(run)))).toEqual([
      'Number words: 25 in 1 of 1 answers (reported, never checked)',
    ]);
  });

  it('a question that never answered has no number-words line and is not counted among the answers', async () => {
    // Arrange
    const run = await runOf([QUESTION_WORDS, QUESTION_ERROR], [...WORDS_REPLIES, ...ERROR_REPLIES]);

    // Act
    const report = renderCapabilityReport(run);

    // Assert
    const details = detailsOf(report);
    expect(numberWordLinesOf(questionIn(details, 1))).toEqual([WORDS_LINE]);
    expect(numberWordLinesOf(questionIn(details, 3))).toEqual([]);
    expect(numberWordLinesOf(headerOf(report))).toEqual([
      'Number words: 3 in 1 of 1 answers (reported, never checked)',
    ]);
  });
});
