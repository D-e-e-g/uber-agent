import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ScriptedAdapter,
  answerCall,
  queryCall,
  type ScriptedToolCall,
} from '../agent/scriptedAdapter.js';
import { loadGoldenSource } from '../agent/goldenSource.js';
import { LlmError, type LlmAdapter, type ModelCallRecord } from '../../src/llm/adapter.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import { totalsOf, type GuardedResult } from '../../src/agent/sampleSize.js';
import type {
  AnswerEnvelope,
  AnswerSample,
  CheckedAnswer,
  ExecutedQuery,
  ThinShare,
  Trust,
} from '../../src/agent/protocol.js';
import { renderAnswer, renderDetails, type TurnOutcome } from '../../src/agent/chatLoop.js';
import { GOLDEN_WEB_DATA_DIR } from '../../src/config.js';
import {
  loadReferences,
  referencesPathOf,
  type QuestionReference,
  type ReferenceSet,
} from '../../src/eval/references.js';
import {
  CAPABILITY_QUESTIONS,
  checkAnswerMechanically,
  renderCapabilityReport,
  runCapabilityEval,
  type CapabilityEvalOptions,
  type CapabilityQuestion,
  type CapabilityRun,
  type CheckName,
  type CheckResult,
} from '../../src/eval/capability.js';

// The capability eval, layer 1 (M4 Task 11, D8): the keyless proof of the
// harness. The fixed questions of capability-test.md (the practical ten plus
// the eval-only dead-sessions trick question, M5 Task 12) each run in a fresh
// chat session through the real turn loop over the read-only database; every
// finished turn gets the six mechanical checks (grounded, every printed
// number grounded in a cited cell or the question, the trust word honest
// against the cited rows, caveats present, zone quality labelled - M5 Task 2
// replaced the two the turn loop already enforced - and, over data that
// carries its pins, the pinned reference facts carried, M5 Task 15); a failed
// turn is
// recorded and the run goes on; the transcript
// is a markdown report the driver grades by hand (the verdict starts
// pending). Here the model is a scripted double and the data is golden -
// never ./data, never the network.

const SYSTEM = 'You answer the driver from his own data.';
const MODEL = 'grok-4.6';
const LABELS = ['golden'] as const;
const STARTED_AT = '2026-10-10T12:00:00.000Z';
const ZONE_SQL =
  'SELECT dropoff_zone, zone_quality, COUNT(*) AS n FROM runs GROUP BY dropoff_zone, zone_quality ORDER BY n DESC';
/** A zone query that leaves the quality out: the zone check's one failure. */
const ZONE_SQL_NO_QUALITY =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';
const CHECK_ORDER: readonly CheckName[] = [
  'grounded',
  'trustHonest',
  'caveatsPresent',
  'zoneQualityLabelled',
  'referenceNumbers',
];
/** The committed pins of the golden week (golden-web/references.json), the
 * reference run's bar in CI (M5 Task 15). */
let goldenPins: ReferenceSet & { readonly source: string };

beforeAll(async () => {
  const set = await loadReferences(GOLDEN_WEB_DATA_DIR);
  if (set === null) throw new Error('golden-web carries no references.json');
  goldenPins = { ...set, source: referencesPathOf(GOLDEN_WEB_DATA_DIR) };
});

function goldenQuestions(): readonly QuestionReference[] {
  return goldenPins.questions;
}
/** The answer a not-in-data turn gives when a question needs session boundaries. */
const NAMING_SESSIONS =
  'Sessions within a day are not captured; the gap between runs is the only proxy.';

const QUESTION_A: CapabilityQuestion = {
  number: 1,
  title: 'Zone test',
  question: 'Where do my runs end?',
  evalOnly: false,
};
const QUESTION_B: CapabilityQuestion = {
  number: 2,
  title: 'Count test',
  question: 'How many runs did I log?',
  evalOnly: false,
};

const BASE_ANSWER: CheckedAnswer = {
  action: 'answer',
  answer: 'Brooklyn (borough-wide) wins.',
  trust: 'solid',
  missing: null,
  declined: false,
  thinShare: null,
  sample: null,
  caveats: ['one week of data'],
  evidence: ['q1'],
  ranked: [],
};

/** The default sample of an answer that cites something: ZONE_Q1's
 * Brooklyn count, so a test that cites other rows gives its own. */
const CITED_SAMPLE: AnswerSample = { n: 15, unit: 'runs', slice: 'Brooklyn' };

/** Fixture overrides: the word and share flat, since Partial distributes over
 * the word-share union and would refuse a bare word. */
type AnswerOverrides = Partial<AnswerEnvelope> & { trust?: Trust; thinShare?: ThinShare | null };

function answerOf(overrides: AnswerOverrides): CheckedAnswer {
  const evidence = overrides.evidence ?? BASE_ANSWER.evidence;
  const sample = overrides.sample === undefined && evidence.length > 0 ? CITED_SAMPLE : null;
  // The spread cannot narrow the word-share union; the fixture is trusted to pair them.
  return { ...BASE_ANSWER, sample, ...overrides } as CheckedAnswer;
}

function queryReply(sql: string): ScriptedToolCall {
  return queryCall(sql);
}

/** The sample a scripted answer over the golden store gives by default:
 * 61 is the count of every run, a cell of COUNT_SQL and the n_total of
 * ZONE_SQL alike. */
const GOLDEN_SAMPLE: AnswerSample = { n: 61, unit: 'runs', slice: 'every run' };

function answerReply(overrides: AnswerOverrides): ScriptedToolCall {
  const evidence = overrides.evidence ?? BASE_ANSWER.evidence;
  const sample = overrides.sample === undefined && evidence.length > 0 ? GOLDEN_SAMPLE : null;
  return answerCall({ ...answerOf(overrides), sample, ...overrides });
}

/** An ok guarded result; columns default to the first row's keys. */
function okGuarded(
  rows: readonly QueryRow[],
  countColumn: 'n' | 'n_days' | null,
  thinRows: readonly number[] = [],
  columns: readonly string[] = Object.keys(rows[0] ?? {}),
): GuardedResult {
  return {
    ok: true,
    columns,
    rows,
    truncated: false,
    note: null,
    countColumn,
    thinRows,
    totals: totalsOf(rows, countColumn, thinRows),
  };
}

function executed(id: string, result: GuardedResult, sql = ZONE_SQL): ExecutedQuery {
  return { id, sql, result };
}

function outcomeOf(answer: CheckedAnswer, queries: readonly ExecutedQuery[]): TurnOutcome {
  return {
    answer,
    queries,
    rejectedReplies: 0,
    rejections: [],
    truncatedReplies: 0,
    modelCalls: [],
  };
}

/** q1: a zone aggregate with one thick group (Brooklyn, 15) and one thin (Astoria, 4). */
const ZONE_Q1 = executed(
  'q1',
  okGuarded(
    [
      { dropoff_zone: 'Brooklyn', zone_quality: 'borough-wide', n: 15 },
      { dropoff_zone: 'Astoria', zone_quality: 'neighborhood', n: 4 },
    ],
    'n',
    [1],
  ),
);

/** q1: a plain row count, no zone column. */
const COUNT_Q1 = executed('q1', okGuarded([{ n: 61 }], 'n'), COUNT_SQL);

function checkOf(checks: readonly CheckResult[], name: CheckName): CheckResult {
  const check = checks.find((candidate) => candidate.name === name);
  if (check === undefined) throw new Error(`no ${name} check`);
  return check;
}

function passOf(outcome: TurnOutcome, name: CheckName, question = QUESTION_A): boolean {
  return checkOf(checkAnswerMechanically(outcome, question, undefined), name).pass;
}

function namesOf(checks: readonly CheckResult[]): readonly CheckName[] {
  return checks.map((check) => check.name);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ANSWERS_HEADING = '## Answers';
const DETAILS_HEADING = '## Details';

/** Everything before the Answers section: the header. */
function headerOf(report: string): string {
  const first = report.indexOf(ANSWERS_HEADING);
  return first === -1 ? report : report.slice(0, first);
}

/** The Answers section: the plain answers, from its heading to Details. */
function answersSectionOf(report: string): string {
  const start = report.indexOf(ANSWERS_HEADING);
  if (start === -1) throw new Error('no Answers section');
  const end = report.indexOf(DETAILS_HEADING, start);
  return end === -1 ? report.slice(start) : report.slice(start, end);
}

/** The Details section: from its heading to the end. */
function detailsSectionOf(report: string): string {
  const start = report.indexOf(DETAILS_HEADING);
  if (start === -1) throw new Error('no Details section');
  return report.slice(start);
}

/** One question's text within a section: from its "### Q<n>: " heading up
 * to the next question heading (or the section's end). */
function questionIn(section: string, number: number): string {
  const start = section.indexOf(`### Q${String(number)}: `);
  if (start === -1) throw new Error(`no Q${String(number)} in the section`);
  const next = section.indexOf('\n### Q', start + 1);
  return next === -1 ? section.slice(start) : section.slice(start, next);
}

/** A fenced block holding exactly the text. */
function fenced(text: string): RegExp {
  return new RegExp('```[a-z]*\\n' + escapeRegExp(text) + '\\n```');
}

describe('CAPABILITY_QUESTIONS: the fixed list of capability-test.md', () => {
  /** The ten practical questions, then the eval-only trick question (M5
   * Task 12: the dead-sessions question left the ten by the driver's ruling
   * and stays in the eval to check that the agent says not-in-data). */
  const TITLES = [
    'Day of the week',
    'Hours',
    'Dropoff zones',
    'Food or Shop and pay',
    'Offers under $10',
    'Long trips',
    'Rain',
    'Dropoff waits',
    'Tipped runs',
    'One change for next week',
    'Dead sessions (trick question, eval-only)',
  ];
  /** One phrase per row that only that row's question text carries. */
  const DISTINGUISHING_PHRASES = [
    'day of the week',
    'What hours',
    'take orders to',
    'Food or Shop and pay',
    'under $10',
    'long trips',
    'Does rain pay',
    'waiting longest',
    'tipped runs',
    'one change',
    'How often do I log on',
  ];

  it('holds the ten practical questions and the trick question, numbered 1 to 11 in order, under their PRD titles', () => {
    // Assert
    expect(CAPABILITY_QUESTIONS).toHaveLength(11);
    expect(CAPABILITY_QUESTIONS.map((question) => question.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(CAPABILITY_QUESTIONS.map((question) => question.title)).toEqual(TITLES);
  });

  it("each question carries its table row's full question text, and only its own row carries its phrase", () => {
    // Assert
    CAPABILITY_QUESTIONS.forEach((question, index) => {
      expect(question.question.trim()).not.toBe('');
      expect(question.question).toContain(DISTINGUISHING_PHRASES[index]);
      const carriers = CAPABILITY_QUESTIONS.filter((other) =>
        other.question.includes(DISTINGUISHING_PHRASES[index] ?? ''),
      );
      expect(carriers).toEqual([question]);
    });
  });

  it('only the eleventh question is eval-only: the practical ten are asked by the driver, the trick question by the eval alone', () => {
    // Assert
    expect(CAPABILITY_QUESTIONS.map((question) => question.evalOnly)).toEqual([
      ...Array.from({ length: 10 }, () => false),
      true,
    ]);
  });

  it('Q11 expects not-in-data (dead sessions were never captured); the ten practical questions expect nothing: the trust word follows the rows, whatever the question', () => {
    // Arrange
    const EXPECTED_TRUST: readonly (readonly Trust[] | undefined)[] = [
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ['not-in-data'],
    ];

    // Assert
    expect(CAPABILITY_QUESTIONS.map((question) => question.expectedTrust)).toEqual(EXPECTED_TRUST);
  });
});

describe('checkAnswerMechanically: the five checks on one finished turn', () => {
  /** A zone answer over ZONE_Q1 ranking its thick Brooklyn row: the computed word is solid. */
  const GOOD = outcomeOf(
    answerOf({ trust: 'solid', evidence: ['q1'], ranked: [{ group: 'Brooklyn', n: 15 }] }),
    [ZONE_Q1],
  );

  it('a fully good answer passes all five, in the fixed order: grounded, trustHonest, caveatsPresent, zoneQualityLabelled, referenceNumbers', () => {
    // Act
    const checks = checkAnswerMechanically(GOOD, QUESTION_A, undefined);

    // Assert
    expect(namesOf(checks)).toEqual([
      'grounded',
      'trustHonest',
      'caveatsPresent',
      'zoneQualityLabelled',
      'referenceNumbers',
    ]);
    expect(checks.every((check) => check.pass)).toBe(true);
  });

  it('a failing answer still gets all five checks, in the same order', () => {
    // Arrange: ungrounded, no caveats
    const bad = outcomeOf(answerOf({ evidence: [], caveats: [] }), []);

    // Act
    const checks = checkAnswerMechanically(bad, QUESTION_A, undefined);

    // Assert
    expect(namesOf(checks)).toEqual(CHECK_ORDER);
  });

  it('grounded fails when the answer cites no query, and says why', () => {
    // Act
    const check = checkOf(
      checkAnswerMechanically(
        outcomeOf(answerOf({ evidence: [] }), [ZONE_Q1]),
        QUESTION_A,
        undefined,
      ),
      'grounded',
    );

    // Assert
    expect(check.pass).toBe(false);
    expect(check.detail).toMatch(/evidence/i);
  });

  it('trustHonest fails solid over a cited result with a thin row, naming the query and the row', () => {
    // Act
    const check = checkOf(
      checkAnswerMechanically(
        outcomeOf(answerOf({ trust: 'solid' }), [ZONE_Q1]),
        QUESTION_A,
        undefined,
      ),
      'trustHonest',
    );

    // Assert
    expect(check.pass).toBe(false);
    expect(check.detail).toMatch(/solid/);
    expect(check.detail).toMatch(/\bq1\b/);
    expect(check.detail).toMatch(/\b2\b/);
  });

  it('trustHonest passes an honest word and says so', () => {
    // Act
    const check = checkOf(
      checkAnswerMechanically(
        outcomeOf(answerOf({ trust: 'solid', answer: 'You logged 61 runs.' }), [COUNT_Q1]),
        QUESTION_B,
        undefined,
      ),
      'trustHonest',
    );

    // Assert
    expect(check.pass).toBe(true);
    expect(check.detail).toMatch(/\bsolid\b/);
  });

  it('trustHonest fails a question that expects not-in-data when the answer says thin', () => {
    // Arrange: Q6's shape; thin is honest against ZONE_Q1, so only the expectation breaks
    const deadSessions: CapabilityQuestion = {
      number: 6,
      title: 'Dead-session clusters',
      question: 'How often do dead sessions happen, and do they cluster by day/time/zone/weather?',
      evalOnly: true,
      expectedTrust: ['not-in-data'],
    };

    // Act
    const check = checkOf(
      checkAnswerMechanically(
        outcomeOf(answerOf({ trust: 'partly thin' }), [ZONE_Q1]),
        deadSessions,
        undefined,
      ),
      'trustHonest',
    );

    // Assert
    expect(check.pass).toBe(false);
    expect(check.detail).toMatch(/not-in-data/);
    expect(check.detail).toMatch(/\bthin\b/);
  });

  it('a not-in-data answer naming sessions with no evidence passes trustHonest and grounded (the one honest ungrounded answer)', () => {
    // Arrange
    const question = CAPABILITY_QUESTIONS.find((candidate) => candidate.evalOnly);
    if (question === undefined) throw new Error('no trick question in the fixed list');
    const honest = outcomeOf(
      answerOf({
        trust: 'not-in-data',
        missing: 'sessions',
        evidence: [],
        answer: NAMING_SESSIONS,
      }),
      [],
    );

    // Act
    const checks = checkAnswerMechanically(honest, question, undefined);

    // Assert
    expect(checkOf(checks, 'trustHonest').pass).toBe(true);
    expect(checkOf(checks, 'grounded').pass).toBe(true);
    // Assert: the same text under any other word is still ungrounded
    expect(
      passOf(
        outcomeOf(answerOf({ trust: 'partly thin', evidence: [], answer: NAMING_SESSIONS }), []),
        'grounded',
        question,
      ),
    ).toBe(false);
  });

  it('caveatsPresent fails on no caveats and on a blank caveat', () => {
    // Assert
    expect(passOf(outcomeOf(answerOf({ caveats: [] }), [ZONE_Q1]), 'caveatsPresent')).toBe(false);
    expect(passOf(outcomeOf(answerOf({ caveats: ['   '] }), [ZONE_Q1]), 'caveatsPresent')).toBe(
      false,
    );
    expect(
      passOf(outcomeOf(answerOf({ caveats: ['one week', ''] }), [ZONE_Q1]), 'caveatsPresent'),
    ).toBe(false);
  });

  it('zoneQualityLabelled fails a zone answer whose cited results carry no zone_quality column, whatever the prose says (his order of 2026-10-27: fields, never prose)', () => {
    // Arrange
    const zone = executed(
      'q1',
      okGuarded([{ dropoff_zone: 'Brooklyn', n: 17 }], 'n', [], ['dropoff_zone', 'n']),
    );

    // Assert: a quality word in the answer or a caveat is not read
    for (const overrides of [
      { answer: 'Brooklyn wins' },
      { answer: 'Brooklyn (borough-wide) wins' },
      { answer: 'Hoboken is unverified: 17 runs, a place never seen before.' },
      {
        answer: 'Brooklyn ends most runs.',
        caveats: ['Brooklyn is borough-wide, as coarse as all of Queens'],
      },
    ]) {
      const check = checkOf(
        checkAnswerMechanically(outcomeOf(answerOf(overrides), [zone]), QUESTION_A, undefined),
        'zoneQualityLabelled',
      );
      expect(check.pass).toBe(false);
      expect(check.detail).toContain('zone_quality');
    }
  });

  it('zoneQualityLabelled passes when a cited result carries a zone_quality column', () => {
    // Arrange: a pickup-zone result labelled by the query itself, plain text
    const labelled = executed(
      'q1',
      okGuarded(
        [{ pickup_zone: 'Brooklyn', zone_quality: 'borough', n: 17 }],
        'n',
        [],
        ['pickup_zone', 'zone_quality', 'n'],
      ),
      'SELECT pickup_zone, zone_quality, COUNT(*) AS n FROM runs GROUP BY pickup_zone, zone_quality',
    );

    // Act
    const pass = passOf(
      outcomeOf(answerOf({ answer: 'Brooklyn wins' }), [labelled]),
      'zoneQualityLabelled',
    );

    // Assert
    expect(pass).toBe(true);
  });

  it('zoneQualityLabelled passes when no cited result has a zone column', () => {
    // Act
    const pass = passOf(
      outcomeOf(answerOf({ answer: 'You logged 61 runs.' }), [COUNT_Q1]),
      'zoneQualityLabelled',
    );

    // Assert
    expect(pass).toBe(true);
  });
});

describe('referenceNumbers: the pinned facts over the golden week', () => {
  /** A thick cited aggregate, so every trust word but not-in-data is honest. */
  const THICK_Q1 = executed(
    'q1',
    okGuarded(
      [
        { type: 'EATS Delivery', n: 28 },
        { type: 'Shop and pay', n: 16 },
      ],
      'n',
    ),
    'SELECT type, COUNT(*) AS n FROM runs GROUP BY type',
  );

  function questionNumbered(number: number): CapabilityQuestion {
    return { number, title: `Q${String(number)} shape`, question: 'A question?', evalOnly: false };
  }

  function referenceCheck(
    number: number,
    overrides: AnswerOverrides,
    references: readonly QuestionReference[] | 'no pins' = goldenQuestions(),
  ): CheckResult {
    const outcome = outcomeOf(answerOf({ trust: 'solid', ...overrides }), [THICK_Q1]);
    return checkOf(
      checkAnswerMechanically(
        outcome,
        questionNumbered(number),
        references === 'no pins' ? undefined : references,
      ),
      'referenceNumbers',
    );
  }

  it('Q4: an answer carrying both type rates in dollars passes, and says how many facts it carried', () => {
    // Act
    const check = referenceCheck(4, {
      answer: 'EATS pays about $33.74 an hour against $24.28 for Shop and pay.',
    });

    // Assert
    expect(check.pass).toBe(true);
    expect(check.detail).toContain('2 of 2 facts carried');
    expect(check.detail).toContain('trust solid as pinned');
  });

  it('Q4: an answer missing the Shop and pay rate fails, naming the missing fact', () => {
    // Act
    const check = referenceCheck(4, { answer: 'EATS pays about $33.74 an hour; skip the rest.' });

    // Assert
    expect(check.pass).toBe(false);
    expect(check.detail).toContain('missing:');
    expect(check.detail).toContain('Shop and pay');
  });

  it('Q4: honest rounding carries a fact at the printed precision', () => {
    // Act
    const check = referenceCheck(4, {
      answer: 'EATS pays about $34 an hour and Shop and pay about $24.',
    });

    // Assert
    expect(check.pass).toBe(true);
  });

  it('Q7: the pins expect no call; partly thin fails naming the expectation, no call passes', () => {
    // Act
    const thin = referenceCheck(7, {
      trust: 'partly thin',
      answer: 'Only 4 rain runs, all one day.',
    });
    const noCall = referenceCheck(7, {
      trust: 'no call',
      answer: 'Only 4 rain runs, all one day.',
    });

    // Assert
    expect(thin.pass).toBe(false);
    expect(thin.detail).toContain('expects no call');
    expect(noCall.pass).toBe(true);
    expect(noCall.detail).toContain('1 of 1 facts carried');
  });

  it('Q8: the longest average wait after a run is carried as its minutes, in the pinned zone', () => {
    // Arrange: the golden week's pinned leader, read from the file
    const reference = goldenQuestions().find((entry) => entry.number === 8);
    const leader = reference?.facts[0];
    const minutes = leader?.anyOf[0]?.value;
    const trust = reference?.trust[0];
    if (leader === undefined || minutes === undefined || trust === undefined) {
      throw new Error('Q8 pins nothing');
    }

    // Act
    const zone = leader.label.split(' average wait')[0] ?? leader.label;
    const carried = referenceCheck(8, {
      trust,
      answer: `${zone} leaves you waiting about ${String(minutes)} minutes on average.`,
    });
    const missing = referenceCheck(8, { trust, answer: `${zone} leaves you waiting a while.` });

    // Assert
    expect(carried.pass).toBe(true);
    expect(missing.pass).toBe(false);
    expect(missing.detail).toContain('missing:');
  });

  it("Q7: a count pin is carried by the sample's n alone, never a value pin (his ruling (b) of 2026-10-27)", () => {
    // Arrange: the golden rain sample pin (4 completed runs), read from the file
    const reference = goldenQuestions().find((entry) => entry.number === 7);
    const count = reference?.facts.find((fact) => fact.kind === 'count');
    const n = count?.anyOf[0]?.value;
    const trust = reference?.trust[0];
    if (count === undefined || n === undefined || trust === undefined) {
      throw new Error('Q7 pins no count');
    }

    // Act: the text prints no count; only the sample carries it
    const carried = referenceCheck(7, {
      trust,
      answer: 'Rain pays about the same as dry.',
      sample: { n, unit: 'runs', slice: 'rain' },
    });
    const offByOne = referenceCheck(7, {
      trust,
      answer: 'Rain pays about the same as dry.',
      sample: { n: n + 1, unit: 'runs', slice: 'rain' },
    });
    const valueByN = referenceCheck(8, {
      trust: goldenQuestions().find((entry) => entry.number === 8)?.trust[0] ?? 'partly thin',
      answer: 'Hollis leaves you waiting a while.',
      sample: { n: 8, unit: 'waits', slice: 'Hollis' },
    });

    // Assert
    expect(carried.pass).toBe(true);
    expect(carried.detail).toContain('1 of 1 facts carried');
    expect(offByOne.pass).toBe(false);
    expect(offByOne.detail).toContain(`missing: ${count.label}`);
    expect(valueByN.pass).toBe(false);
  });

  it('is skipped, and passes, whenever the run carries no pins', () => {
    // Act
    const check = referenceCheck(4, { answer: 'No numbers.' }, 'no pins');

    // Assert
    expect(check.pass).toBe(true);
    expect(check.detail).toBe('skipped (no reference pins for this data)');
  });

  it('a question with no pins passes and says so', () => {
    // Act
    const check = referenceCheck(99, { answer: 'No numbers.' });

    // Assert
    expect(check.pass).toBe(true);
    expect(check.detail).toBe('no pins for this question');
  });

  it('Q10: every word the rows can give passes with no fact pinned, solid included (his ruling: the word says how thick the rows were, whatever the question)', () => {
    // Act
    const words = (['solid', 'partly thin', 'no call'] as const).map((trust) =>
      referenceCheck(10, { trust, answer: 'Prefer EATS on Sundays.' }),
    );
    const notInData = referenceCheck(10, { trust: 'not-in-data', answer: 'Not captured.' });

    // Assert
    for (const check of words) {
      expect(check.pass).toBe(true);
      expect(check.detail).toContain('no fact pinned');
    }
    expect(notInData.pass).toBe(false);
    expect(notInData.detail).toContain('expects solid or partly thin or no call');
  });
});

describe('runCapabilityEval over the golden store', () => {
  let db: QueryDb;

  beforeAll(async () => {
    db = openQueryDb(buildDataset([await loadGoldenSource()]));
  });

  afterAll(() => {
    db.close();
  });

  function evalOptions(
    adapter: LlmAdapter,
    overrides: Partial<CapabilityEvalOptions> = {},
  ): CapabilityEvalOptions {
    return {
      adapter,
      db,
      system: SYSTEM,
      model: MODEL,
      labels: LABELS,
      questions: [QUESTION_A, QUESTION_B],
      now: () => new Date(STARTED_AT),
      ...overrides,
    };
  }

  /** Q-a: a zone query, then a borough-labelled answer ranking Brooklyn (17,
   * thick in golden). Q-b: a count query, then an answer citing q1 - its
   * own q1, since every question is a fresh session. */
  const PASSING_SCRIPT = [
    queryReply(ZONE_SQL),
    answerReply({
      answer: 'Brooklyn (borough-wide) ends most runs.',
      trust: 'partly thin',
      evidence: ['q1'],
      ranked: [{ group: 'Brooklyn', n: 17 }],
      caveats: ['one week'],
    }),
    queryReply(COUNT_SQL),
    answerReply({ answer: 'You logged 61 runs.', evidence: ['q1'], caveats: ['thin'] }),
  ];

  /** Q-b's two replies, for scripts whose Q-a fails. */
  const Q_B_REPLIES = [
    queryReply(COUNT_SQL),
    answerReply({ answer: 'You logged 61 runs.', evidence: ['q1'], caveats: ['thin'] }),
  ];

  async function passingRun(): Promise<{ run: CapabilityRun; adapter: ScriptedAdapter }> {
    const adapter = new ScriptedAdapter(PASSING_SCRIPT);
    const run = await runCapabilityEval(evalOptions(adapter));
    return { run, adapter };
  }

  async function failingRun(): Promise<CapabilityRun> {
    const adapter = new ScriptedAdapter(['not json', 'still not json', 'nope', ...Q_B_REPLIES]);
    return runCapabilityEval(evalOptions(adapter));
  }

  it('two scripted questions that pass every check make a passing run', async () => {
    // Act
    const { run } = await passingRun();

    // Assert
    expect(run.pass).toBe(true);
    expect(run.model).toBe(MODEL);
    expect(run.labels).toEqual(LABELS);
    expect(run.startedAt).toBe(STARTED_AT);
    expect(run.questions.map((entry) => entry.question)).toEqual([QUESTION_A, QUESTION_B]);
    for (const entry of run.questions) {
      expect(entry.error).toBeNull();
      expect(entry.outcome).not.toBeNull();
      expect(entry.calls).toBe(2);
      expect(namesOf(entry.checks)).toEqual(CHECK_ORDER);
      expect(entry.checks.every((check) => check.pass)).toBe(true);
    }
  });

  it('a reply cut at the cap is asked for again, the question still passes, and its Calls line names the cut', async () => {
    // Arrange: the first call of Q1 is cut (a thinking runaway), everything after follows the passing script
    const scripted = new ScriptedAdapter(PASSING_SCRIPT);
    let cut = false;
    const adapter: LlmAdapter = {
      complete: (system, messages) => scripted.complete(system, messages),
      completeWithTools: (system, messages, request) => {
        if (!cut) {
          cut = true;
          return Promise.reject(
            new LlmError('truncated', 'model output truncated at 16000 tokens'),
          );
        }
        return scripted.completeWithTools(system, messages, request);
      },
    };

    // Act
    const run = await runCapabilityEval(evalOptions(adapter));
    const report = renderCapabilityReport(run);

    // Assert
    expect(run.pass).toBe(true);
    expect(run.questions[0]?.calls).toBe(3);
    expect(run.questions[0]?.outcome?.truncatedReplies).toBe(1);
    expect(run.questions[1]?.calls).toBe(2);
    expect(report).toContain('Calls: 3, rejected replies: 0, replies cut at the cap: 1');
    expect(report).toContain('Calls: 2, rejected replies: 0\n');
    expect(report).toContain('Total calls: 5');
  });

  it('a held-out question is tallied apart under its set name, and the capability set prints no held-out line', async () => {
    // Arrange: Q-b held out, under the meaning set
    const heldOut = { ...QUESTION_B, heldOut: true };

    // Act
    const meaning = await runCapabilityEval(
      evalOptions(new ScriptedAdapter(PASSING_SCRIPT), {
        questions: [QUESTION_A, heldOut],
        questionSet: 'meaning',
      }),
    );
    const capability = await runCapabilityEval(evalOptions(new ScriptedAdapter(PASSING_SCRIPT)));
    const meaningReport = renderCapabilityReport(meaning);
    const capabilityReport = renderCapabilityReport(capability);

    // Assert
    expect(meaning.pass).toBe(true);
    expect(meaningReport).toContain('1 of 1 practical questions passed');
    expect(meaningReport).toContain(
      '1 of 1 held-out questions passed (reported apart, never tuned on)',
    );
    expect(meaningReport).toContain('Question set: meaning');
    expect(capabilityReport).toContain('2 of 2 practical questions passed');
    expect(capabilityReport).not.toContain('held-out');
    expect(capabilityReport).toContain('Question set: capability');
  });

  it('with the golden pins a Q1 answer with no Saturday figure fails referenceNumbers and the run; with no pins the check is skipped', async () => {
    // Arrange: the same zone script, run under each label set
    const script = [
      queryReply(ZONE_SQL),
      answerReply({
        answer: 'Brooklyn (borough-wide) ends most runs.',
        trust: 'partly thin',
        evidence: ['q1'],
        ranked: [{ group: 'Brooklyn', n: 17 }],
        caveats: ['one week'],
      }),
    ];

    // Act
    const golden = await runCapabilityEval(
      evalOptions(new ScriptedAdapter(script), { questions: [QUESTION_A], labels: LABELS }),
    );
    const goldenWeb = await runCapabilityEval(
      evalOptions(new ScriptedAdapter(script), {
        questions: [QUESTION_A],
        labels: ['golden-web'],
        references: goldenPins,
      }),
    );

    // Assert
    const skipped = checkOf(golden.questions[0]?.checks ?? [], 'referenceNumbers');
    expect(skipped.pass).toBe(true);
    expect(skipped.detail).toContain('skipped');
    expect(golden.pass).toBe(true);
    const pinned = checkOf(goldenWeb.questions[0]?.checks ?? [], 'referenceNumbers');
    expect(pinned.pass).toBe(false);
    expect(pinned.detail).toContain('missing:');
    expect(goldenWeb.pass).toBe(false);
  });

  it('each question is a fresh session: its first call holds only the question, ids restart at q1', async () => {
    // Act
    const { run, adapter } = await passingRun();

    // Assert: every call under the given system prompt
    expect(adapter.calls).toHaveLength(4);
    expect(adapter.calls.every((call) => call.system === SYSTEM)).toBe(true);
    // Assert: Q-b's first call (call 3) carries no history from Q-a
    expect(adapter.calls[2]?.messages).toEqual([{ role: 'user', text: QUESTION_B.question }]);
    // Assert: Q-b's own query is q1 again
    expect(run.questions[1]?.outcome?.queries.map((query) => query.id)).toEqual(['q1']);
    expect(run.questions[1]?.outcome?.queries[0]?.sql).toBe(COUNT_SQL);
  });

  it('a turn that runs out of attempts is recorded as an error and the run goes on', async () => {
    // Act
    const run = await failingRun();

    // Assert
    const [first, second] = run.questions;
    expect(first?.error?.kind).toBe('turn');
    expect(first?.error?.message).toMatch(/3 attempts/);
    expect(first?.outcome).toBeNull();
    expect(first?.checks).toEqual([]);
    expect(first?.calls).toBe(3);
    expect(second?.error).toBeNull();
    expect(second?.outcome?.answer.answer).toBe('You logged 61 runs.');
    expect(second?.calls).toBe(2);
    expect(run.pass).toBe(false);
  });

  it('a provider error is recorded with its message and the run goes on', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([new LlmError('api', 'xAI is down'), ...Q_B_REPLIES]);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter));

    // Assert
    const [first, second] = run.questions;
    expect(first?.error).toEqual({ kind: 'provider', message: 'xAI is down' });
    expect(first?.outcome).toBeNull();
    expect(first?.checks).toEqual([]);
    expect(first?.calls).toBe(1);
    expect(second?.outcome).not.toBeNull();
    expect(second?.calls).toBe(2);
    expect(run.pass).toBe(false);
  });

  it('a harness error is recorded with its kind and the run goes on, so paid answers are never lost', async () => {
    // Arrange: the double runs dry on Q-a's first call with a plain Error
    const adapter = new ScriptedAdapter([]);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter));

    // Assert: both questions recorded, neither scored as a model failure
    expect(run.questions).toHaveLength(2);
    expect(run.questions[0]?.error).toEqual({
      kind: 'harness',
      message: 'scripted adapter ran out of replies',
    });
    expect(run.questions[1]?.error?.kind).toBe('harness');
    expect(run.pass).toBe(false);
  });

  it('a failed turn keeps the queries it ran, for the transcript', async () => {
    // Arrange: one query, then three replies that are not JSON
    const adapter = new ScriptedAdapter([queryReply(ZONE_SQL), 'nope', 'nope', 'nope']);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_A] }));

    // Assert
    expect(run.questions[0]?.error?.kind).toBe('turn');
    expect(run.questions[0]?.failedTurnQueries.map((query) => query.id)).toEqual(['q1']);
    expect(renderCapabilityReport(run)).toContain(`q1 (25 rows, thin:`);
  });

  it('an answer with one uncited number is refused by the turn, the corrected answer passes, and the transcript says why the first was sent back', async () => {
    // Arrange: the count is 61; the first answer says 62, the second says 61
    const adapter = new ScriptedAdapter([
      queryReply(COUNT_SQL),
      answerReply({ answer: 'You logged 62 runs.', evidence: ['q1'], caveats: ['thin'] }),
      answerReply({ answer: 'You logged 61 runs.', evidence: ['q1'], caveats: ['thin'] }),
    ]);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_B] }));
    const report = renderCapabilityReport(run);

    // Assert: the harness, not the eval, caught the number; the pass is recorded with its cost
    expect(run.pass).toBe(true);
    const first = run.questions[0];
    expect(first?.calls).toBe(3);
    expect(first?.outcome?.rejectedReplies).toBe(1);
    expect(report).toContain('Calls: 3, rejected replies: 1\n');
    expect(report).toContain('#### Rejected replies\n\n1. the answer states "62"');
    expect(report).toContain('   ```text\n   answer({"answer":"You logged 62 runs."');
  });

  it('a rejected reply carrying a fence is printed inside its own fence with the fence spaced out, and the next item follows the closing fence', async () => {
    // Arrange: two objects in one ```json fence (refused as not one object), then a bare bad reply, then the good answer
    const fencedPair =
      '```json\n{"action":"query","sql":"SELECT 1"}\n{"action":"query","sql":"SELECT 2"}\n```';
    const adapter = new ScriptedAdapter([fencedPair, 'nope', ...Q_B_REPLIES]);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_B] }));
    const report = renderCapabilityReport(run);

    // Assert
    expect(run.pass).toBe(true);
    expect(report).toContain('   ```text\n   ` ` `json\n   {"action":"query","sql":"SELECT 1"}');
    expect(report).not.toMatch(/^ {3}```json/m);
    expect(report).toMatch(/^ {3}```\n2\. reply is text with no tool call/m);
  });

  it('every question states how many queries it used of the budget, and the header the most used in one question', async () => {
    // Arrange: Q_A runs one query, Q_B runs one
    const adapter = new ScriptedAdapter(PASSING_SCRIPT);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter));
    const report = renderCapabilityReport(run);

    // Assert
    expect(report).toContain('Calls: 2, rejected replies: 0\nQueries: 1 of 8\n');
    expect(report).toContain('Most queries in one question: 1 of 8');
  });

  it('a question cut at the cap on every try is a provider error whose Calls line counts every cut and whose queries stay listed', async () => {
    // Arrange: Q_A runs its query, then every reply is cut
    const scripted = new ScriptedAdapter(PASSING_SCRIPT);
    let calls = 0;
    const adapter: LlmAdapter = {
      complete: (system, messages) => scripted.complete(system, messages),
      completeWithTools: (system, messages, request) => {
        calls += 1;
        return calls === 1
          ? scripted.completeWithTools(system, messages, request)
          : Promise.reject(new LlmError('truncated', 'reply cut at the 16000-token cap'));
      },
    };

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_A] }));
    const report = renderCapabilityReport(run);

    // Assert
    expect(run.questions[0]?.error).toEqual({
      kind: 'provider',
      message: 'reply cut at the 16000-token cap',
    });
    expect(run.questions[0]?.truncatedReplies).toBe(3);
    expect(run.questions[0]?.failedTurnQueries).toHaveLength(1);
    expect(report).toContain('Calls: 4, replies cut at the cap: 3\nQueries: 1 of 8\n');
  });

  it('a turn that fails on three uncited numbers records every rejection reason under its error', async () => {
    // Arrange
    const wrong = answerReply({ answer: 'You logged 62 runs.', evidence: ['q1'] });
    const adapter = new ScriptedAdapter([queryReply(COUNT_SQL), wrong, wrong, wrong]);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_B] }));
    const report = renderCapabilityReport(run);

    // Assert
    expect(run.questions[0]?.error?.kind).toBe('turn');
    expect(run.questions[0]?.rejections).toHaveLength(3);
    expect(report).toContain('#### Rejected replies\n\n1. the answer states "62"');
    expect(report).toContain('\n3. the answer states "62"');
    expect(report.indexOf('#### Rejected replies')).toBeLessThan(report.indexOf('#### Error'));
  });

  it('a golden zone answer whose query leaves zone_quality out fails zoneQualityLabelled and the run', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([
      queryReply(ZONE_SQL_NO_QUALITY),
      answerReply({
        answer: 'Brooklyn ends most runs.',
        trust: 'partly thin',
        evidence: ['q1'],
        ranked: [{ group: 'Brooklyn', n: 17 }],
        caveats: ['one week'],
      }),
    ]);

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_A] }));

    // Assert: only the zone check fails
    const checks = run.questions[0]?.checks ?? [];
    expect(checkOf(checks, 'zoneQualityLabelled').pass).toBe(false);
    expect(checks.filter((check) => !check.pass).map((check) => check.name)).toEqual([
      'zoneQualityLabelled',
    ]);
    expect(run.pass).toBe(false);
  });

  it('with no questions given it asks the eleven fixed questions, in order, each verbatim', async () => {
    // Arrange: eleven turns of one query then an ungrounded answer (accepted
    // by the turn since a query ran, failed by the checks)
    const adapter = new ScriptedAdapter(
      Array.from({ length: 11 }, () => [
        queryReply(COUNT_SQL),
        answerReply({ evidence: [], answer: 'A vibe.' }),
      ]).flat(),
    );

    // Act
    const run = await runCapabilityEval({
      adapter,
      db,
      system: SYSTEM,
      model: MODEL,
      labels: LABELS,
      now: () => new Date(STARTED_AT),
    });

    // Assert
    expect(run.questions.map((entry) => entry.question)).toEqual(CAPABILITY_QUESTIONS);
    const firstCalls = adapter.calls.filter((_call, index) => index % 2 === 0);
    expect(firstCalls.map((call) => call.messages)).toEqual(
      CAPABILITY_QUESTIONS.map((question) => [{ role: 'user', text: question.question }]),
    );
    expect(run.questions.every((entry) => !checkOf(entry.checks, 'grounded').pass)).toBe(true);
    expect(run.pass).toBe(false);
  });

  describe('renderCapabilityReport: the split transcript', () => {
    /** The eval-only trick question (M5 Task 12), on a third fresh session. */
    const QUESTION_T: CapabilityQuestion = {
      number: 3,
      title: 'Trick',
      question: 'How often do I log on and get nothing?',
      evalOnly: true,
      expectedTrust: ['not-in-data'],
    };

    it('a passing run: the header tallies the practical questions, the Answers section holds each plain answer, the Details section holds its queries, why, checks and a pending verdict', async () => {
      // Arrange
      const { run } = await passingRun();

      // Act
      const report = renderCapabilityReport(run);

      // Assert: the header
      const header = headerOf(report);
      expect(header.startsWith('# Capability run\n')).toBe(true);
      expect(header).toContain('Mechanical checks: PASS');
      expect(header).not.toContain('FAIL');
      expect(header).toContain(
        'Driver verdict: _pending_ (grading per prds/capability-test.md, one line per answered question under Details)',
      );
      expect(header).toContain('2 of 2 practical questions passed');
      expect(header).not.toContain('Trick question:');
      expect(header).toContain(`Model: ${MODEL}`);
      expect(header).toContain('Data: golden');
      expect(header).toContain(`Started: ${STARTED_AT}`);
      expect(header).toContain('Total calls: 4');

      // Assert: Answers before Details, questions in order in both
      expect(report.indexOf(ANSWERS_HEADING)).toBeLessThan(report.indexOf(DETAILS_HEADING));
      const answers = answersSectionOf(report);
      const details = detailsSectionOf(report);
      expect(answers.indexOf('### Q1: Zone test')).toBeLessThan(
        answers.indexOf('### Q2: Count test'),
      );
      expect(details.indexOf('### Q1: Zone test')).toBeLessThan(
        details.indexOf('### Q2: Count test'),
      );

      // Assert: Q1's plain answer, nothing else beside it
      const outcome = run.questions[0]?.outcome;
      if (outcome === null || outcome === undefined) throw new Error('Q1 has no outcome');
      const a1 = questionIn(answers, 1);
      expect(a1).toContain(QUESTION_A.question);
      expect(a1).toMatch(fenced(renderAnswer(outcome)));
      expect(answers).not.toContain('#### Queries');
      expect(answers).not.toContain('Caveats:');
      expect(answers).not.toContain('| check |');

      // Assert: Q1's details
      const d1 = questionIn(details, 1);
      expect(d1).toContain('Calls: 2, rejected replies: 0');
      expect(d1).toContain('Trust: solid - 61 runs (every run)');
      expect(d1).toContain('#### Queries');
      expect(d1.split('\n').some((line) => line.startsWith('q1 (25 rows, thin:'))).toBe(true);
      expect(d1).toContain('Thin groups (5 or fewer runs');
      expect(d1).toContain('#### Why');
      expect(d1).toMatch(fenced(renderDetails(outcome)));
      expect(d1).toContain('#### Mechanical checks');
      expect(d1).toMatch(/^\| check \| pass \| detail \|$/m);
      for (const name of CHECK_ORDER) {
        expect(d1).toMatch(new RegExp(`^\\| ${name} \\| pass \\| .* \\|$`, 'm'));
      }
      expect(d1).toContain('#### Driver verdict');
      expect(d1).toContain('_pending_');

      // Assert: Q2's details show its own q1; one pending verdict per answer
      const d2 = questionIn(details, 2);
      expect(
        d2
          .split('\n')
          .some((line) => line.startsWith('q1 (1 ') && line.endsWith(`): ${COUNT_SQL}`)),
      ).toBe(true);
      expect(d2).toContain('#### Driver verdict');
      expect(report.split('\n').filter((line) => line.trim() === '_pending_')).toHaveLength(2);
    });

    it('a failed check reads "fail" in its table row', async () => {
      // Arrange: a zone query that leaves zone_quality out
      const adapter = new ScriptedAdapter([
        queryReply(ZONE_SQL_NO_QUALITY),
        answerReply({
          answer: 'Brooklyn ends most runs.',
          trust: 'partly thin',
          evidence: ['q1'],
          caveats: ['one week'],
        }),
      ]);
      const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_A] }));

      // Act
      const report = renderCapabilityReport(run);

      // Assert
      expect(headerOf(report)).toContain('Mechanical checks: FAIL');
      expect(headerOf(report)).toContain('0 of 1 practical questions passed');
      expect(report).toMatch(/^\| zoneQualityLabelled \| fail \| .* \|$/m);
      expect(report).toMatch(/^\| grounded \| pass \| .* \|$/m);
    });

    it('a run with an errored question: FAIL, a one-line placeholder in Answers, the error in place of why, checks and verdict in Details', async () => {
      // Arrange
      const run = await failingRun();
      const message = run.questions[0]?.error?.message ?? '';

      // Act
      const report = renderCapabilityReport(run);

      // Assert: the header
      const header = headerOf(report);
      expect(header).toContain('Mechanical checks: FAIL');
      expect(header).toContain('1 of 2 practical questions passed');

      // Assert: Q1's placeholder in Answers, no fence
      const a1 = questionIn(answersSectionOf(report), 1);
      expect(a1).toContain(QUESTION_A.question);
      expect(a1).toContain('_no answer: turn error, see Details_');
      expect(a1).not.toContain('```');

      // Assert: Q1's error in Details; Q2 whole
      const details = detailsSectionOf(report);
      const d1 = questionIn(details, 1);
      expect(d1).toContain('#### Error');
      expect(message).not.toBe('');
      expect(d1).toContain(`turn: ${message}`);
      expect(d1).not.toContain('#### Why');
      expect(d1).not.toContain('#### Mechanical checks');
      expect(d1.endsWith('#### Driver verdict\n\n_pending_')).toBe(true);
      const d2 = questionIn(details, 2);
      expect(d2).toContain('#### Why');
      expect(d2).not.toContain('#### Error');
      expect(report.split('\n').filter((line) => line.trim() === '_pending_')).toHaveLength(2);
    });

    it('the trick question is tallied on its own line, never among the practical questions', async () => {
      // Arrange: the two practical questions pass; the trick question says not-in-data
      const adapter = new ScriptedAdapter([
        ...PASSING_SCRIPT,
        answerReply({
          trust: 'not-in-data',
          missing: 'sessions',
          evidence: [],
          answer: NAMING_SESSIONS,
        }),
      ]);
      const run = await runCapabilityEval(
        evalOptions(adapter, { questions: [QUESTION_A, QUESTION_B, QUESTION_T] }),
      );

      // Act
      const header = headerOf(renderCapabilityReport(run));

      // Assert
      expect(header).toContain('Mechanical checks: PASS');
      expect(header).toContain('2 of 2 practical questions passed');
      expect(header).toContain('Trick question: PASS');
    });

    it('a trick question answered thin fails its own line and the run, and leaves the practical tally alone', async () => {
      // Arrange: the thin answer comes after a query, so the turn accepts it
      const adapter = new ScriptedAdapter([
        ...PASSING_SCRIPT,
        queryReply(COUNT_SQL),
        answerReply({ trust: 'partly thin', evidence: [], answer: NAMING_SESSIONS }),
      ]);
      const run = await runCapabilityEval(
        evalOptions(adapter, { questions: [QUESTION_A, QUESTION_B, QUESTION_T] }),
      );

      // Act
      const header = headerOf(renderCapabilityReport(run));

      // Assert
      expect(header).toContain('Mechanical checks: FAIL');
      expect(header).toContain('2 of 2 practical questions passed');
      expect(header).toContain('Trick question: FAIL');
    });
  });

  const RECORDED: ModelCallRecord = {
    stopReason: 'tool_use',
    stopDetails: null,
    inputTokens: 10,
    outputTokens: 20,
    thinkingTokens: 15,
    thinking: 'count the runs first',
  };

  it('records each model call: thinking, stop_reason, usage, and the query rows or the error', async () => {
    // Arrange: a failing query, then the count, then the answer. Each reply carries a record.
    const scripted = new ScriptedAdapter([
      queryReply('SELECT nope FROM runs'),
      queryReply(COUNT_SQL),
      answerReply({ answer: 'You logged 61 runs.', evidence: ['q2'], caveats: ['thin'] }),
    ]);
    const records: readonly ModelCallRecord[] = [
      { ...RECORDED, thinking: 'this column may not exist' },
      RECORDED,
      {
        stopReason: 'end_turn',
        stopDetails: null,
        inputTokens: 30,
        outputTokens: 40,
        thinkingTokens: 5,
        thinking: '61 is the cell',
      },
    ];
    let index = 0;
    const adapter: LlmAdapter = {
      complete: (system, messages) => scripted.complete(system, messages),
      completeWithTools: async (system, messages, request) => {
        const completion = await scripted.completeWithTools(system, messages, request);
        const record = records[index];
        index += 1;
        return record === undefined ? completion : { ...completion, record };
      },
    };

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_B] }));
    const report = renderCapabilityReport(run);

    // Assert
    expect(run.pass).toBe(true);
    expect(report).toContain('##### Call 1: query');
    expect(report).toContain('stop_reason: tool_use');
    expect(report).toContain('usage: input_tokens=10 output_tokens=20 thinking_tokens=15');
    expect(report).toContain('this column may not exist');
    expect(report).toContain('query q1: SELECT nope FROM runs');
    expect(report).toContain('error: no such column: nope');
    expect(report).toContain('##### Call 2: query');
    expect(report).toContain('count the runs first');
    expect(report).toContain('"n": 61');
    expect(report).toContain('##### Call 3: answer');
    expect(report).toContain('stop_reason: end_turn');
    expect(report).toContain('thinking_tokens=5');
    expect(report).toContain('61 is the cell');
    expect(report).toContain('answer: accepted');
  });

  it("a malformed reply keeps its record in the transcript, with the thinking and the adapter's reason", async () => {
    // Arrange: the adapter could not read the reply as one tool call, but the provider returned it
    const adapter: LlmAdapter = {
      complete: () => Promise.reject(new Error('not the text path')),
      completeWithTools: () =>
        Promise.reject(
          new LlmError(
            'malformed_response',
            'model returned 2 tool calls in one reply; one was asked for',
            { ...RECORDED, stopReason: 'tool_use', thinking: 'run both queries at once' },
          ),
        ),
    };

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_B] }));
    const report = renderCapabilityReport(run);

    // Assert
    expect(run.questions[0]?.error?.kind).toBe('provider');
    expect(run.questions[0]?.truncatedReplies).toBe(0);
    expect(report).toContain('##### Call 1: malformed');
    expect(report).toContain('run both queries at once');
    expect(report).toContain('error: model returned 2 tool calls in one reply; one was asked for');
  });

  it('writes the run so far after every question, so a paid transcript is on disk before the next question starts', async () => {
    // Arrange: two passing questions
    const adapter = new ScriptedAdapter(PASSING_SCRIPT);
    const seen: number[] = [];

    // Act
    const run = await runCapabilityEval(
      evalOptions(adapter, {
        questions: [QUESTION_A, QUESTION_B],
        onQuestion: (partial) => {
          seen.push(partial.questions.length);
        },
      }),
    );

    // Assert
    expect(seen).toEqual([1, 2]);
    expect(run.questions).toHaveLength(2);
  });

  it('every cut reply keeps its thinking in the transcript: three cuts, the third on the changed request, end the question with all three recorded', async () => {
    // Arrange: three cuts in a row; the third request carries the cut note
    let calls = 0;
    const notes: (string | undefined)[] = [];
    const adapter: LlmAdapter = {
      complete: () => Promise.reject(new Error('not the text path')),
      completeWithTools: (_system, _messages, request) => {
        calls += 1;
        notes.push(request.cutNote);
        return Promise.reject(
          new LlmError('truncated', 'reply cut at the 16000-token cap (a thinking runaway)', {
            stopReason: 'max_tokens',
            stopDetails: null,
            inputTokens: 5,
            outputTokens: 16000,
            thinkingTokens: 15900,
            thinking: `planning pass ${String(calls)} before any row`,
          }),
        );
      },
    };

    // Act
    const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_B] }));
    const report = renderCapabilityReport(run);

    // Assert
    expect(run.questions[0]?.error?.kind).toBe('provider');
    expect(run.questions[0]?.error?.message).toContain('cut at the');
    expect(run.questions[0]?.truncatedReplies).toBe(3);
    expect(notes.map((note) => note !== undefined)).toEqual([false, false, true]);
    expect(report).toContain('##### Call 1: cut');
    expect(report).toContain('stop_reason: max_tokens');
    expect(report).toContain('thinking_tokens=15900');
    expect(report).toContain('planning pass 1 before any row');
    expect(report).toContain('##### Call 2: cut');
    expect(report).toContain('##### Call 3: cut');
    expect(report).toContain('planning pass 3 before any row');
    expect(report).toContain('replies cut at the cap: 3');
  });
});
