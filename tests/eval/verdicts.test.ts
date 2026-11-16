import { beforeAll, describe, expect, it } from 'vitest';
import {
  VERDICT_WORDS,
  agreesWithChecks,
  parseVerdictsFile,
  tallyVerdicts,
  type VerdictsFile,
} from '../../src/eval/verdicts.js';
import { PENDING_HEADER_LINE, PENDING_VERDICT } from '../../src/eval/transcriptShape.js';
import { INJECTED_ANSWER, buildFixtureTranscript } from './transcriptFixture.js';

// His verdicts are the spec (the grader-first principle of 2026-10-27):
// each paid run gets a verdicts file beside its transcript, one of four
// fixed words per judged question with his own words in a note, and the
// tally writes into the transcript how often the mechanical checks agreed
// with him. The transcript is the one the real renderer writes
// (transcriptFixture.ts): Q1 passes, Q2 fails a check and carries planted
// structure in its answer, Q3 errored.

let TRANSCRIPT: string;

beforeAll(async () => {
  TRANSCRIPT = await buildFixtureTranscript();
});

/** The verdict block of one question in Details: the real Details heading
 * is the last one, since Q2's planted answer carries a copy in Answers. */
function verdictBlockOf(transcript: string, question: number): string {
  const details = transcript.slice(transcript.lastIndexOf('\n## Details\n'));
  const start = details.indexOf(`\n### Q${String(question)}: `);
  const next = details.indexOf('\n### Q', start + 1);
  const block = details.slice(start, next < 0 ? undefined : next);
  return block.slice(block.lastIndexOf('#### Driver verdict'));
}

const FILE: VerdictsFile = {
  verdicts: [
    { question: 1, verdict: 'useful', note: 'this is what I would do' },
    { question: 2, verdict: 'useful', note: 'the zones are right' },
    { question: 3, verdict: 'wrong', note: '' },
  ],
};

describe('the verdicts file', () => {
  it('unit: the four words are the fixed enum, and a file is one verdict per question with his note', () => {
    // Assert
    expect(VERDICT_WORDS).toEqual(['useful', 'not useful', 'wrong', 'correctly declines']);
    const parsed = parseVerdictsFile(JSON.stringify(FILE));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('unreachable');
    expect(parsed.file).toEqual(FILE);
  });

  it('unit: a word off the enum, a repeated question, a multi-line note, an empty file or malformed JSON is refused by name', () => {
    // Arrange
    const refused = (file: unknown): string => {
      const parsed = parseVerdictsFile(typeof file === 'string' ? file : JSON.stringify(file));
      if (parsed.ok) throw new Error('expected a refusal');
      return parsed.problem;
    };

    // Assert
    expect(refused({ verdicts: [{ question: 1, verdict: 'great', note: '' }] })).toMatch(/verdict/);
    expect(
      refused({
        verdicts: [
          { question: 1, verdict: 'useful', note: '' },
          { question: 1, verdict: 'wrong', note: '' },
        ],
      }),
    ).toMatch(/question 1 is judged twice/);
    expect(
      refused({ verdicts: [{ question: 1, verdict: 'useful', note: 'a\n### Q9: b' }] }),
    ).toMatch(/one line/);
    expect(refused({ verdicts: [] })).toMatch(/verdicts file/);
    expect(refused('{')).toMatch(/not JSON/);
  });

  it('unit: a check PASS agrees with useful or correctly declines; a FAIL with not useful or wrong', () => {
    // Assert
    expect(agreesWithChecks('useful', true)).toBe(true);
    expect(agreesWithChecks('correctly declines', true)).toBe(true);
    expect(agreesWithChecks('not useful', false)).toBe(true);
    expect(agreesWithChecks('wrong', false)).toBe(true);
    expect(agreesWithChecks('useful', false)).toBe(false);
    expect(agreesWithChecks('wrong', true)).toBe(false);
  });
});

describe('tallyVerdicts over the rendered transcript', () => {
  it("unit: reads each judged question's mechanical result from its checks table (an errored question is a fail) and counts the agreements", () => {
    // Act
    const tally = tallyVerdicts(TRANSCRIPT, FILE);

    // Assert
    expect(tally.ok).toBe(true);
    if (!tally.ok) throw new Error('unreachable');
    expect(tally.rows).toEqual([
      { question: 1, verdict: 'useful', mechanical: 'pass', agreed: true },
      { question: 2, verdict: 'useful', mechanical: 'fail', agreed: false },
      { question: 3, verdict: 'wrong', mechanical: 'error', agreed: true },
    ]);
    expect({ judged: tally.judged, useful: tally.useful, agreed: tally.agreed }).toEqual({
      judged: 3,
      useful: 2,
      agreed: 2,
    });
  });

  it('unit: writes his verdict under each judged question, the errored one included, and the agreement line into the header; an unjudged question stays pending', () => {
    // Act
    const tally = tallyVerdicts(TRANSCRIPT, { verdicts: FILE.verdicts.slice(0, 2) });

    // Assert
    expect(tally.ok).toBe(true);
    if (!tally.ok) throw new Error('unreachable');
    expect(tally.transcript.split('\n')[3]).toBe(
      'Driver verdict: 2 of 2 judged questions useful or correctly declining; checks agreed with his verdict on 1 of 2',
    );
    expect(verdictBlockOf(tally.transcript, 1)).toBe(
      '#### Driver verdict\n\nuseful: this is what I would do',
    );
    expect(verdictBlockOf(tally.transcript, 2)).toBe(
      '#### Driver verdict\n\nuseful: the zones are right',
    );
    expect(verdictBlockOf(tally.transcript, 3)).toBe(`#### Driver verdict\n\n${PENDING_VERDICT}`);
    expect(tally.transcript).not.toContain(PENDING_HEADER_LINE);
    // Everything else is byte for byte the renderer's
    const whole = tallyVerdicts(TRANSCRIPT, FILE);
    if (!whole.ok) throw new Error('unreachable');
    expect(verdictBlockOf(whole.transcript, 3)).toBe('#### Driver verdict\n\nwrong');
    expect(whole.transcript.length - TRANSCRIPT.length).toBe(
      whole.transcript.split('\n')[3]!.length -
        PENDING_HEADER_LINE.length +
        ('useful: this is what I would do'.length - PENDING_VERDICT.length) +
        ('useful: the zones are right'.length - PENDING_VERDICT.length) +
        ('wrong'.length - PENDING_VERDICT.length),
    );
  });

  it('unit: structure planted in a model answer is model text inside a fence and never read: Q2 still tallies off its own table, and the planted question is refused', () => {
    // Arrange: the planted lines are in the transcript, inside the fences
    expect(TRANSCRIPT).toContain(INJECTED_ANSWER);

    // Act
    const planted = tallyVerdicts(TRANSCRIPT, {
      verdicts: [{ question: 9, verdict: 'useful', note: '' }],
    });
    const real = tallyVerdicts(TRANSCRIPT, { verdicts: [FILE.verdicts[1]!] });

    // Assert
    expect(planted).toEqual({ ok: false, problem: 'verdicts file: Q9 not in the transcript' });
    expect(real.ok).toBe(true);
    if (!real.ok) throw new Error('unreachable');
    expect(real.rows).toEqual([
      { question: 2, verdict: 'useful', mechanical: 'fail', agreed: false },
    ]);
    expect(real.transcript).toContain(INJECTED_ANSWER);
    expect(real.transcript.match(/^useful: the zones are right$/gm)).toHaveLength(1);
  });

  it("unit: planted structure that is the words around a number word sits on the renderer's one report line, and the tally reads the question as before", () => {
    // Arrange: the number word of Q2's answer sits between the planted checks heading and check row
    const line =
      'Number words (reported, never checked): 1 - "one" in "#### Mechanical checks one | grounded |"';

    // Act
    const tally = tallyVerdicts(TRANSCRIPT, { verdicts: [FILE.verdicts[1]!] });

    // Assert
    expect(TRANSCRIPT.split('\n').filter((entry) => entry.startsWith('Number words ('))).toContain(
      line,
    );
    if (!tally.ok) throw new Error('unreachable');
    expect(tally.rows).toEqual([
      { question: 2, verdict: 'useful', mechanical: 'fail', agreed: false },
    ]);
    expect(tally.transcript.split('\n')).toContain(line);
  });

  it('unit: tallying again replaces the earlier verdicts, and a question left out of the new file goes back to pending', () => {
    // Act
    const once = tallyVerdicts(TRANSCRIPT, FILE);
    if (!once.ok) throw new Error('unreachable');
    const twice = tallyVerdicts(once.transcript, {
      verdicts: [{ question: 1, verdict: 'not useful', note: 'changed my mind' }],
    });
    const same = tallyVerdicts(once.transcript, FILE);

    // Assert
    expect(twice.ok).toBe(true);
    if (!twice.ok) throw new Error('unreachable');
    expect(verdictBlockOf(twice.transcript, 1)).toBe(
      '#### Driver verdict\n\nnot useful: changed my mind',
    );
    expect(verdictBlockOf(twice.transcript, 2)).toBe(`#### Driver verdict\n\n${PENDING_VERDICT}`);
    expect(verdictBlockOf(twice.transcript, 3)).toBe(`#### Driver verdict\n\n${PENDING_VERDICT}`);
    expect(twice.transcript).not.toContain('this is what I would do');
    expect(twice.transcript.split('\n')[3]).toBe(
      'Driver verdict: 0 of 1 judged questions useful or correctly declining; checks agreed with his verdict on 0 of 1',
    );
    expect(same.ok && same.transcript).toBe(once.transcript);
  });

  it('unit: a transcript ending in a newline keeps it, and one without stays without', () => {
    // Act
    const without = tallyVerdicts(TRANSCRIPT, FILE);
    const withNewline = tallyVerdicts(`${TRANSCRIPT}\n`, FILE);

    // Assert
    if (!without.ok || !withNewline.ok) throw new Error('unreachable');
    expect(without.transcript.endsWith('\n')).toBe(false);
    expect(withNewline.transcript).toBe(`${without.transcript}\n`);
  });
});
