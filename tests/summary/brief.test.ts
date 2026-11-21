import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { BRIEF_ITEMS, checkBrief, type BriefInput } from '../../src/summary/brief.js';
import { factSheetOf, type FactSheet } from '../../src/summary/factSheet.js';
import { weeklySummaryOf } from '../../src/summary/weeklySummary.js';
import { factIdOf, groupIdOf, PAY_GAP, validBriefInput } from './briefFixture.js';
import { FIXTURE_WEEK, openFixtureDb } from './weeksFixture.js';

// The checks every reply of the model must pass before a word of it is
// printed (M6 PR 2 task 10). The sheet is the fixture week's: pay $450.00,
// $18.00 for each hour online, pay 10% under a usual week, 300 minutes
// online with no trip; Astoria $30.00, Courier and mornings $27.00 an hour
// on a trip on the record.

describe('the plain summary checks (unit: brief checks)', () => {
  let db: QueryDb;
  let sheet: FactSheet;
  beforeAll(() => {
    db = openFixtureDb();
    sheet = factSheetOf(weeklySummaryOf(db, FIXTURE_WEEK));
  });
  afterAll(() => {
    db.close();
  });

  const groupId = (name: string): string => groupIdOf(sheet, name);
  const factId = (says: string, groupName?: string): string => factIdOf(sheet, says, groupName);
  const valid = (): BriefInput => validBriefInput(sheet);

  /** The valid reply with one answer changed. */
  function withAnswer(item: string, change: Partial<BriefInput['answers'][number]>): BriefInput {
    const reply = valid();
    return {
      ...reply,
      answers: reply.answers.map((answer) =>
        answer.item === item ? { ...answer, ...change } : answer,
      ),
    };
  }

  function problemsOf(input: unknown): readonly string[] {
    const check = checkBrief(input, sheet);
    return check.ok ? [] : check.problems;
  }

  it('accepts a reply whose every number is a cited fact, rounded as printed, and returns the answers in his order', () => {
    const reply = valid();

    const check = checkBrief({ ...reply, answers: [...reply.answers].reverse() }, sheet);

    if (!check.ok) throw new Error(check.problems.join('; '));
    expect(check.brief.answers.map((answer) => answer.item)).toStrictEqual([...BRIEF_ITEMS]);
    expect(check.brief.keep.map((group) => group.name)).toStrictEqual(['EATS Delivery']);
  });

  it('refuses a number no cited fact holds', () => {
    expect(
      problemsOf(
        withAnswer('made', { text: 'You made $999 this week, about $18 an hour online.' }),
      ),
    ).toStrictEqual([
      '"made" prints $999, which is not the value of a fact it cites: cite the fact it comes from, or leave the number out',
    ]);
  });

  it('refuses a number that is on the sheet when the answer does not cite its fact', () => {
    expect(problemsOf(withAnswer('trending', { facts: [], directions: [] }))).toStrictEqual([
      '"trending" prints 10%, which is not the value of a fact it cites: cite the fact it comes from, or leave the number out',
    ]);
  });

  it("reads a group's own name as a name: the hours in a time of day are not figures to ground", () => {
    expect(
      problemsOf(
        withAnswer('time', { text: 'Your best time is morning (4-10), at $27 an hour on a trip.' }),
      ),
    ).toStrictEqual([]);
    expect(
      problemsOf(withAnswer('time', { text: 'Mornings, 4 to 10, rank highest at $27 an hour.' })),
    ).toHaveLength(2);
  });

  it("refuses a direction that is not the fact's own, and a gap cited with no direction declared", () => {
    const gap = factId(PAY_GAP);

    expect(
      problemsOf(withAnswer('trending', { directions: [{ fact: gap, direction: 'up' }] })),
    ).toStrictEqual([`"trending" declares ${gap} as up, the sheet says down`]);
    expect(problemsOf(withAnswer('trending', { directions: [] }))).toStrictEqual([
      `"trending" cites ${gap}, a gap whose direction is down, and does not declare it in directions`,
    ]);
    const pay = factId('pay for the week');
    expect(
      problemsOf(withAnswer('made', { directions: [{ fact: pay, direction: 'up' }] })),
    ).toStrictEqual([`"made" declares a direction for ${pay}, which is not a gap it cites`]);
  });

  it('refuses a keep-doing list that names a thin group, a zone he cannot choose, or a group not on the sheet', () => {
    const hollis = groupId('Hollis (neighborhood)');
    const nyc = groupId('NYC (borough unknown)');

    expect(problemsOf({ ...valid(), keep: [hollis, nyc, 'g999'] })).toStrictEqual([
      `keep names ${hollis} (Hollis (neighborhood)): only a group marked "can be named to keep doing" may be kept`,
      `keep names ${nyc} (NYC (borough unknown)): only a group marked "can be named to keep doing" may be kept`,
      'keep names g999, which is not on the sheet',
    ]);
  });

  it('refuses a reply that misses one of his six items or answers one twice', () => {
    const reply = valid();
    const [made] = reply.answers;
    if (made === undefined) throw new Error('no first answer');

    expect(
      problemsOf({ ...reply, answers: reply.answers.filter((answer) => answer.item !== 'time') }),
    ).toStrictEqual(['no answer for "time"']);
    expect(problemsOf({ ...reply, answers: [...reply.answers, made] })).toStrictEqual([
      '"made" is answered twice',
    ]);
  });

  it('refuses a fact id that is not on the sheet', () => {
    expect(
      problemsOf(withAnswer('where', { text: 'Astoria leads your record.', facts: ['f9999'] })),
    ).toStrictEqual(['"where" cites f9999, which is not on the sheet']);
  });

  it('refuses a runaway or empty text, and strips control characters from an accepted one', () => {
    expect(problemsOf(withAnswer('time', { text: 'x'.repeat(401), facts: [] }))).toStrictEqual([
      '"time" is 401 characters long: one or two short sentences, at most 400 characters',
    ]);
    expect(problemsOf(withAnswer('time', { text: '  ', facts: [] }))).toStrictEqual([
      '"time" has no text',
    ]);
    const check = checkBrief(
      withAnswer('time', { text: `Mornings ${String.fromCharCode(27)}rank highest.`, facts: [] }),
      sheet,
    );
    if (!check.ok) throw new Error(check.problems.join('; '));
    expect(check.brief.answers.find((answer) => answer.item === 'time')?.text).toBe(
      'Mornings rank highest.',
    );
  });

  it('refuses a reply that is not the shape of the tool, naming what is wrong', () => {
    const [problem] = problemsOf({ answers: 'six of them' });

    expect(problem).toMatch(/^the reply does not fit write_summary: /);
  });
});
