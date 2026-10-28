import { describe, expect, it } from 'vitest';
import type { QueryRow } from '../../src/agent/queryDb.js';
import { totalsOf, type GuardedResult } from '../../src/agent/sampleSize.js';
import type { CheckedAnswer, ExecutedQuery, Trust } from '../../src/agent/protocol.js';
import type { TurnOutcome } from '../../src/agent/chatLoop.js';
import { trustProblems } from '../../src/eval/trustCheck.js';

// The trust word against the cited rows (M5 Task 2, D3; recut on his ruling
// of 2026-10-27: the word is computed in code from the cited rows). The
// check recomputes the word from the outcome's rows and fails a word that
// drifted from them, and judges it against the question's expectation.
// Pure function over one finished turn, no database.

const ZONE_SQL =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';

const BASE_ANSWER: CheckedAnswer = {
  action: 'answer',
  answer: 'Brooklyn (borough-wide) wins.',
  trust: 'solid',
  missing: null,
  sample: { n: 61, unit: 'runs', slice: 'every completed run' },
  caveats: ['one week of data'],
  evidence: ['q1'],
  ranked: [],
};

function answerOf(overrides: Partial<CheckedAnswer>): CheckedAnswer {
  return { ...BASE_ANSWER, ...overrides };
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

/** q1: a plain count, one thick row. */
const THICK_Q1 = executed('q1', okGuarded([{ n: 61 }], 'n'), COUNT_SQL);

/** q1: a zone aggregate with one thick group (Brooklyn, 15) and one thin (Astoria, 4). */
const THIN_Q1 = executed(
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

/** q2: a zone aggregate that matched no row. */
const EMPTY_Q2 = executed('q2', okGuarded([], 'n', [], ['dropoff_zone', 'n']));

/** q1: an aggregate the guard refused. */
const FAILED_Q1 = executed(
  'q1',
  { ok: false, kind: 'missing-n', message: 'an aggregate query must return its sample size' },
  'SELECT dropoff_zone, AVG(total_cents) FROM runs GROUP BY dropoff_zone',
);

function problemsOf(
  trust: Trust,
  queries: readonly ExecutedQuery[],
  overrides: Partial<CheckedAnswer> = {},
  expectedTrust?: readonly Trust[],
): readonly string[] {
  return trustProblems(outcomeOf(answerOf({ trust, ...overrides }), queries), expectedTrust);
}

describe('trustProblems: the recorded word must be the one the cited rows compute', () => {
  it('unit: each word passes over the rows that compute it: solid on thick rows, thin on mixed rows, too-thin on empty or nothing cited, not-in-data on a missing measurement', () => {
    // Assert
    expect(problemsOf('solid', [THICK_Q1])).toEqual([]);
    expect(problemsOf('thin', [THIN_Q1], { sample: { n: 15, unit: 'runs', slice: '' } })).toEqual(
      [],
    );
    expect(
      problemsOf('too-thin', [THICK_Q1, EMPTY_Q2], {
        evidence: ['q2'],
        sample: { n: 0, unit: 'runs', slice: '' },
      }),
    ).toEqual([]);
    expect(problemsOf('too-thin', [THICK_Q1], { evidence: [], sample: null })).toEqual([]);
    expect(problemsOf('too-thin', [FAILED_Q1], { sample: null })).toEqual([]);
    expect(
      problemsOf('not-in-data', [], { missing: 'sessions', evidence: [], sample: null }),
    ).toEqual([]);
  });

  it('unit: a word that drifted from its rows is one problem naming both words and the rows read (a hand-built or replayed outcome)', () => {
    // Act: solid recorded over the thin row the answer ranks
    const problems = problemsOf('solid', [THIN_Q1], {
      answer: 'Astoria leads.',
      ranked: [{ group: 'Astoria', n: 4 }],
      sample: { n: 15, unit: 'runs', slice: '' },
    });

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/trust solid but the cited rows compute too-thin/);
    expect(problems[0]).toMatch(/\bq1\b/);
    expect(problems[0]).toMatch(/\brow 2\b/);
  });

  it('unit: an empty cited result beside thick rows computes too-thin, and the drift message names it', () => {
    // Act
    const problems = problemsOf('solid', [THICK_Q1, EMPTY_Q2], { evidence: ['q1', 'q2'] });

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/trust solid but the cited rows compute too-thin/);
    expect(problems[0]).toMatch(/empty cited result: q2/);
  });

  it('unit: an uncited result with a thin row does not count: solid over the thick cited one stands', () => {
    // Arrange: q1 thick and cited, q2 thin but not cited
    const thinUncited = executed('q2', THIN_Q1.result);

    // Assert
    expect(problemsOf('solid', [THICK_Q1, thinUncited])).toEqual([]);
  });

  it('unit: the answer text is never read for the word: a claim about sessions with the missing field set is not-in-data, the same claim without it is whatever the rows compute', () => {
    // Assert
    expect(
      problemsOf('not-in-data', [THICK_Q1], {
        missing: 'sessions',
        answer: 'Dead sessions cluster on Fridays after 8 PM in Brooklyn.',
      }),
    ).toEqual([]);
    expect(
      problemsOf('not-in-data', [THICK_Q1], {
        missing: null,
        answer: 'Sessions within a day are not captured; the gap between runs is the only proxy.',
      })[0],
    ).toMatch(/trust not-in-data but the cited rows compute solid/);
  });
});

describe('trustProblems: the expected trust words of a question', () => {
  it('unit: a word outside the expectation is a problem naming the expected words and the word used', () => {
    // Act: thin is honest against the rows, only the expectation is broken
    const problems = problemsOf('thin', [THIN_Q1], {}, ['not-in-data']);

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/not-in-data/);
    expect(problems[0]).toMatch(/\bthin\b/);
  });

  it('unit: a word inside the expectation adds no problem', () => {
    // Assert
    expect(problemsOf('solid', [THICK_Q1], {}, ['thin', 'solid'])).toEqual([]);
    expect(problemsOf('thin', [THIN_Q1], {}, ['thin', 'solid'])).toEqual([]);
  });

  it('unit: no expectation given means no expectation', () => {
    // Assert
    expect(problemsOf('solid', [THICK_Q1], {}, undefined)).toEqual([]);
    expect(problemsOf('thin', [THIN_Q1])).toEqual([]);
  });

  it('unit: problems stack - a drifted word that is also outside the expectation gives two', () => {
    // Act: thin is what THIN_Q1 computes with no row used; solid drifted from it
    const problems = problemsOf(
      'solid',
      [THIN_Q1],
      { sample: { n: 15, unit: 'runs', slice: '' } },
      ['not-in-data'],
    );

    // Assert
    expect(problems).toHaveLength(2);
    expect(problems.some((problem) => /\bq1\b/.test(problem))).toBe(true);
    expect(problems.some((problem) => /not-in-data/.test(problem))).toBe(true);
  });
});
