import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from '../agent/goldenSource.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from '../../src/llm/adapter.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import type { GuardedResult } from '../../src/agent/sampleSize.js';
import type { AnswerEnvelope, ExecutedQuery } from '../../src/agent/protocol.js';
import { renderAnswer, type TurnOutcome } from '../../src/agent/chatLoop.js';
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
// harness. The ten fixed questions of capability-test.md each run in a fresh
// chat session through the real turn loop over the read-only database; every
// finished turn gets the five mechanical checks (grounded, a count on every
// cited aggregate, nothing thin ranked, caveats present, zone quality
// labelled); a failed turn is recorded and the run goes on; the transcript
// is a markdown report the driver grades by hand (the verdict starts
// pending). Here the model is a scripted double and the data is golden -
// never ./data, never the network.

// Adapter double: replays a script of replies (an Error entry rejects that
// call) and records every call.
class ScriptedAdapter implements LlmAdapter {
  readonly calls: { system: string; messages: readonly AdapterMessage[] }[] = [];

  constructor(private readonly responses: readonly (string | Error)[]) {}

  complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    this.calls.push({ system, messages: [...messages] });
    const reply = this.responses[this.calls.length - 1];
    if (reply === undefined) {
      return Promise.reject(new Error('scripted adapter ran out of replies'));
    }
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  }
}

const SYSTEM = 'You answer the driver from his own data.';
const MODEL = 'grok-4.6';
const LABELS = ['golden'] as const;
const STARTED_AT = '2026-10-10T12:00:00.000Z';
const ZONE_SQL =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';
const NO_COUNT_AGGREGATE_SQL =
  'SELECT dropoff_zone, AVG(total_cents) AS a FROM runs GROUP BY dropoff_zone';
const CHECK_ORDER: readonly CheckName[] = [
  'grounded',
  'countOnAggregates',
  'thinNotRanked',
  'caveatsPresent',
  'zoneQualityLabelled',
];

const QUESTION_A: CapabilityQuestion = {
  number: 1,
  title: 'Zone test',
  question: 'Where do my runs end?',
};
const QUESTION_B: CapabilityQuestion = {
  number: 2,
  title: 'Count test',
  question: 'How many runs did I log?',
};

const BASE_ANSWER: AnswerEnvelope = {
  action: 'answer',
  answer: 'Brooklyn (borough-wide) wins.',
  sampleSize: '61 runs over 6 days',
  caveats: ['one week of data'],
  evidence: ['q1'],
  ranked: [],
};

function answerOf(overrides: Partial<AnswerEnvelope>): AnswerEnvelope {
  return { ...BASE_ANSWER, ...overrides };
}

function queryReply(sql: string): string {
  return JSON.stringify({ action: 'query', sql });
}

function answerReply(overrides: Partial<AnswerEnvelope>): string {
  return JSON.stringify(answerOf(overrides));
}

/** An ok guarded result; columns default to the first row's keys. */
function okGuarded(
  rows: readonly QueryRow[],
  countColumn: 'n' | 'n_days' | null,
  thinRows: readonly number[] = [],
  columns: readonly string[] = Object.keys(rows[0] ?? {}),
): GuardedResult {
  return { ok: true, columns, rows, truncated: false, note: null, countColumn, thinRows };
}

function executed(id: string, result: GuardedResult, sql = ZONE_SQL): ExecutedQuery {
  return { id, sql, result };
}

function outcomeOf(answer: AnswerEnvelope, queries: readonly ExecutedQuery[]): TurnOutcome {
  return { answer, queries, rejectedReplies: 0 };
}

/** q1: a zone aggregate with one thick group (Brooklyn, 15) and one thin (Astoria, 4). */
const ZONE_Q1 = executed(
  'q1',
  okGuarded(
    [
      { dropoff_zone: 'Brooklyn', n: 15 },
      { dropoff_zone: 'Astoria', n: 4 },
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

function passOf(outcome: TurnOutcome, name: CheckName): boolean {
  return checkOf(checkAnswerMechanically(outcome), name).pass;
}

function namesOf(checks: readonly CheckResult[]): readonly CheckName[] {
  return checks.map((check) => check.name);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The report text from one "## Q<n>:" heading up to the next one (or the end). */
function sectionOf(report: string, number: number): string {
  const start = report.indexOf(`## Q${String(number)}: `);
  if (start === -1) throw new Error(`no section for Q${String(number)}`);
  const next = report.indexOf('\n## Q', start + 1);
  return next === -1 ? report.slice(start) : report.slice(start, next);
}

/** Everything before the first question section. */
function headerOf(report: string): string {
  const first = report.indexOf('## Q');
  return first === -1 ? report : report.slice(0, first);
}

describe('CAPABILITY_QUESTIONS: the fixed list of capability-test.md', () => {
  const TITLES = [
    'Best earning windows',
    'Worst dead-time blocks',
    'Trip-type truth test',
    'Price × distance buckets',
    'Weather effect test',
    'Dead-session clusters',
    'Regret-trip signature',
    'Long-trip truth test',
    'Session quality split',
    'Actionable rule candidates',
  ];
  /** One phrase per row that only that row's question text carries. */
  const DISTINGUISHING_PHRASES = [
    'real shift $/hr',
    'dead time',
    'shop/pay',
    'mileage bands',
    'rainy/wet',
    'dead sessions',
    'historical median',
    'next-offer gap',
    'good shifts from bad shifts',
    'top 3',
  ];

  it('holds the ten questions, numbered 1 to 10 in order, under their PRD titles', () => {
    // Assert
    expect(CAPABILITY_QUESTIONS).toHaveLength(10);
    expect(CAPABILITY_QUESTIONS.map((question) => question.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(CAPABILITY_QUESTIONS.map((question) => question.title)).toEqual(TITLES);
  });

  it("each question carries its table row's full question text", () => {
    // Assert
    CAPABILITY_QUESTIONS.forEach((question, index) => {
      expect(question.question.trim()).not.toBe('');
      expect(question.question).toContain(DISTINGUISHING_PHRASES[index]);
    });
  });
});

describe('checkAnswerMechanically: the five checks on one finished turn', () => {
  const GOOD = outcomeOf(answerOf({ evidence: ['q1'], ranked: [{ group: 'Brooklyn', n: 15 }] }), [
    ZONE_Q1,
  ]);

  it('a fully good answer passes all five, in the fixed order', () => {
    // Act
    const checks = checkAnswerMechanically(GOOD);

    // Assert
    expect(namesOf(checks)).toEqual(CHECK_ORDER);
    expect(checks.every((check) => check.pass)).toBe(true);
  });

  it('a failing answer still gets all five checks, in the same order', () => {
    // Arrange: ungrounded, no caveats
    const bad = outcomeOf(answerOf({ evidence: [], caveats: [] }), []);

    // Act
    const checks = checkAnswerMechanically(bad);

    // Assert
    expect(namesOf(checks)).toEqual(CHECK_ORDER);
  });

  it('grounded fails when the answer cites no query, and says why', () => {
    // Act
    const check = checkOf(
      checkAnswerMechanically(outcomeOf(answerOf({ evidence: [] }), [ZONE_Q1])),
      'grounded',
    );

    // Assert
    expect(check.pass).toBe(false);
    expect(check.detail).toMatch(/evidence/i);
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

  it('countOnAggregates fails when a cited aggregate result carries no count column', () => {
    // Arrange: an aggregate the guard should have refused, cited anyway
    const noCount = executed(
      'q1',
      okGuarded([{ dropoff_zone: 'Brooklyn', a: 1450 }], null),
      NO_COUNT_AGGREGATE_SQL,
    );

    // Act
    const pass = passOf(
      outcomeOf(answerOf({ evidence: ['q1'], answer: 'Brooklyn (borough-wide).' }), [noCount]),
      'countOnAggregates',
    );

    // Assert
    expect(pass).toBe(false);
  });

  it('countOnAggregates ignores an uncited aggregate and passes a non-aggregate cited result', () => {
    // Arrange: q1 is a row read (not aggregate, no count); q2 is an uncited count-less aggregate
    const rowRead = executed(
      'q1',
      okGuarded([{ start_time: '6:30 PM' }], null),
      'SELECT start_time FROM runs LIMIT 1',
    );
    const uncited = executed(
      'q2',
      okGuarded([{ dropoff_zone: 'Brooklyn', a: 1450 }], null),
      NO_COUNT_AGGREGATE_SQL,
    );

    // Act
    const pass = passOf(
      outcomeOf(answerOf({ evidence: ['q1'] }), [rowRead, uncited]),
      'countOnAggregates',
    );

    // Assert
    expect(pass).toBe(true);
  });

  it('thinNotRanked fails when the answer ranks a group the guard marked thin', () => {
    // Act
    const pass = passOf(
      outcomeOf(answerOf({ evidence: ['q1'], ranked: [{ group: 'Astoria', n: 4 }] }), [ZONE_Q1]),
      'thinNotRanked',
    );

    // Assert
    expect(pass).toBe(false);
  });

  it('zoneQualityLabelled fails a zone answer with no quality word', () => {
    // Arrange
    const zone = executed(
      'q1',
      okGuarded([{ dropoff_zone: 'Brooklyn', n: 17 }], 'n', [], ['dropoff_zone', 'n']),
    );

    // Act
    const check = checkOf(
      checkAnswerMechanically(outcomeOf(answerOf({ answer: 'Brooklyn wins' }), [zone])),
      'zoneQualityLabelled',
    );

    // Assert
    expect(check.pass).toBe(false);
    expect(check.detail).toMatch(/zone/i);
  });

  it('zoneQualityLabelled passes a zone answer that names its quality', () => {
    // Arrange
    const zone = executed(
      'q1',
      okGuarded([{ dropoff_zone: 'Brooklyn', n: 17 }], 'n', [], ['dropoff_zone', 'n']),
    );

    // Assert: each accepted quality wording
    for (const text of [
      'Brooklyn (borough-wide) wins',
      'Astoria is the best neighborhood',
      'NYC (borough unknown) ends many runs',
      'An unknown zone ends many runs',
    ]) {
      expect(passOf(outcomeOf(answerOf({ answer: text }), [zone]), 'zoneQualityLabelled')).toBe(
        true,
      );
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

  it('a golden zone answer with no quality word fails zoneQualityLabelled and the run', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([
      queryReply(ZONE_SQL),
      answerReply({
        answer: 'Brooklyn ends most runs.',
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

  it('with no questions given it asks the ten fixed questions, in order, each verbatim', async () => {
    // Arrange: ten ungrounded answers (accepted by the turn, failed by the checks)
    const adapter = new ScriptedAdapter(
      Array.from({ length: 10 }, () => answerReply({ evidence: [], answer: 'A vibe.' })),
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
    expect(adapter.calls.map((call) => call.messages)).toEqual(
      CAPABILITY_QUESTIONS.map((question) => [{ role: 'user', text: question.question }]),
    );
    expect(run.questions.every((entry) => !checkOf(entry.checks, 'grounded').pass)).toBe(true);
    expect(run.pass).toBe(false);
  });

  describe('renderCapabilityReport', () => {
    it('a passing run: header verdict and tally, then per question its queries, answer, checks, and a pending verdict', async () => {
      // Arrange
      const { run } = await passingRun();

      // Act
      const report = renderCapabilityReport(run);
      const lines = report.split('\n');

      // Assert: the header
      const header = headerOf(report);
      expect(header).toContain('PASS');
      expect(header).not.toContain('FAIL');
      expect(header).toContain('2 of 2 questions passed');
      expect(header).toContain(MODEL);
      expect(header).toContain('golden');
      expect(header).toContain(STARTED_AT);
      expect(header).toContain('Total calls: 4');

      // Assert: one section per question, in order
      expect(report.indexOf('## Q1: Zone test')).toBeGreaterThan(-1);
      expect(report.indexOf('## Q2: Count test')).toBeGreaterThan(
        report.indexOf('## Q1: Zone test'),
      );

      // Assert: Q1's section
      const q1 = sectionOf(report, 1);
      expect(q1).toContain(QUESTION_A.question);
      expect(q1).toContain('Calls: 2, rejected replies: 0');
      expect(q1).toContain('### Queries');
      expect(q1.split('\n').some((line) => line.startsWith('q1 (25 rows, thin:'))).toBe(true);
      expect(q1).toContain('Thin groups (under 5 runs');
      expect(q1).toContain('### Answer');
      const outcome = run.questions[0]?.outcome;
      if (outcome === null || outcome === undefined) throw new Error('Q1 has no outcome');
      expect(q1).toMatch(
        new RegExp('```[a-z]*\\n' + escapeRegExp(renderAnswer(outcome)) + '\\n```'),
      );
      expect(q1).toContain('### Mechanical checks');
      expect(q1).toMatch(/^\| check \| pass \| detail \|$/m);
      for (const name of CHECK_ORDER) {
        expect(q1).toMatch(new RegExp(`^\\| ${name} \\| pass \\| .* \\|$`, 'm'));
      }
      expect(q1).toContain('### Driver verdict');
      expect(q1).toContain('_pending_');

      // Assert: Q2's section shows its own q1
      const q2 = sectionOf(report, 2);
      expect(q2).toContain(QUESTION_B.question);
      expect(
        q2
          .split('\n')
          .some((line) => line.startsWith('q1 (1 ') && line.endsWith(`): ${COUNT_SQL}`)),
      ).toBe(true);
      expect(q2).toContain('### Driver verdict');
      expect(q2).toContain('_pending_');
      expect(lines.filter((line) => line.trim() === '_pending_')).toHaveLength(2);
    });

    it('a failed check reads "fail" in its table row', async () => {
      // Arrange
      const adapter = new ScriptedAdapter([
        queryReply(ZONE_SQL),
        answerReply({
          answer: 'Brooklyn ends most runs.',
          evidence: ['q1'],
          caveats: ['one week'],
        }),
      ]);
      const run = await runCapabilityEval(evalOptions(adapter, { questions: [QUESTION_A] }));

      // Act
      const report = renderCapabilityReport(run);

      // Assert
      expect(headerOf(report)).toContain('FAIL');
      expect(headerOf(report)).toContain('0 of 1 questions passed');
      expect(report).toMatch(/^\| zoneQualityLabelled \| fail \| .* \|$/m);
      expect(report).toMatch(/^\| grounded \| pass \| .* \|$/m);
    });

    it('a run with an errored question: FAIL, and the error in place of queries, answer, and checks', async () => {
      // Arrange
      const run = await failingRun();
      const message = run.questions[0]?.error?.message ?? '';

      // Act
      const report = renderCapabilityReport(run);

      // Assert
      const header = headerOf(report);
      expect(header).toContain('FAIL');
      expect(header).toContain('1 of 2 questions passed');
      const q1 = sectionOf(report, 1);
      expect(q1).toContain('### Error');
      expect(message).not.toBe('');
      expect(q1).toContain(message);
      expect(q1).not.toContain('### Queries');
      expect(q1).not.toContain('### Answer');
      expect(q1).not.toContain('### Mechanical checks');
      const q2 = sectionOf(report, 2);
      expect(q2).toContain('### Answer');
      expect(q2).not.toContain('### Error');
    });
  });
});
