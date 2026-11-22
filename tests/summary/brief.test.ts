import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { BRIEF_ITEMS, checkBrief, type BriefInput } from '../../src/summary/brief.js';
import { factSheetOf, type FactSheet } from '../../src/summary/factSheet.js';
import type { RankedGroup } from '../../src/summary/rankings.js';
import { weeklySummaryOf, type WeeklySummary } from '../../src/summary/weeklySummary.js';
import {
  factIdOf,
  groupIdOf,
  PAY_GAP,
  RECORD_RATE,
  validBriefInput,
  WEEK_DOLLARS,
  WEEK_TRIPS,
} from './briefFixture.js';
import { FIXTURE_WEEK, openFixtureDb } from './weeksFixture.js';

// The checks every reply of the model must pass before a word of it is
// printed (M6 PR 2 task 10). The sheet is the fixture week's: pay $450.00,
// $18.00 for each hour online, pay 10% under a usual week, 300 minutes
// online with no trip; Astoria $30.00, Courier and mornings $27.00 an hour
// on a trip on the record.

describe('the plain summary checks (unit: brief checks)', () => {
  let db: QueryDb;
  let sheet: FactSheet;
  let summary: WeeklySummary;
  beforeAll(() => {
    db = openFixtureDb();
    summary = weeklySummaryOf(db, FIXTURE_WEEK);
    sheet = factSheetOf(summary);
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

  /** The problem a printed number gets when no cited fact of its kind holds it. */
  const notCited = (item: string, raw: string): string =>
    `"${item}" prints ${raw}, which is not the value of a fact of that kind it cites: cite the fact it comes from, or leave the number out`;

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
        withAnswer('made', { text: 'You made $999.00 this week, $18.00 an hour online.' }),
      ),
    ).toStrictEqual([notCited('made', '$999.00')]);
  });

  it('refuses a number that is on the sheet when the answer does not cite its fact', () => {
    expect(problemsOf(withAnswer('trending', { facts: [], directions: [] }))).toStrictEqual([
      notCited('trending', '10%'),
      notCited('trending', '$450.00'),
      notCited('trending', '$500.00'),
    ]);
  });

  it("reads a group's own name as a name: the hours in a time of day are not figures to ground", () => {
    expect(
      problemsOf(
        withAnswer('standout', {
          text: 'Your best time is morning (4-10), at $27.00 an hour on a trip.',
          facts: [factId(RECORD_RATE, 'morning (4-10)')],
        }),
      ),
    ).toStrictEqual([]);
    expect(
      problemsOf(
        withAnswer('standout', {
          text: 'Mornings, 4 to 10, rank highest at $27.00 an hour.',
          facts: [factId(RECORD_RATE, 'morning (4-10)')],
        }),
      ),
    ).toStrictEqual([notCited('standout', '4'), notCited('standout', '10')]);
  });

  it('holds a number to a fact of its own kind: money to money, a percent to a gap, a bare number to a count', () => {
    const pay = factId('pay for the week');
    const gap = {
      facts: [factId(PAY_GAP)],
      directions: [{ fact: factId(PAY_GAP), direction: 'down' as const }],
    };
    const noTrip = factId('minutes online with no trip');

    // The 10% gap is not $10 and not 10 trips.
    expect(
      problemsOf(withAnswer('trending', { ...gap, text: 'You made about $10 an hour.' })),
    ).toStrictEqual([notCited('trending', '$10')]);
    expect(
      problemsOf(withAnswer('trending', { ...gap, text: 'You took 10 trips to Astoria.' })),
    ).toStrictEqual([notCited('trending', '10')]);
    // $450.00 is not $45,000 (its cents), not 45000% and not a bare 450.
    expect(
      problemsOf(withAnswer('made', { facts: [pay], text: 'You made $45,000 this week.' })),
    ).toStrictEqual([notCited('made', '$45,000')]);
    expect(
      problemsOf(withAnswer('made', { facts: [pay], text: 'Pay rose 45000% this week.' })),
    ).toStrictEqual([notCited('made', '45000%')]);
    expect(
      problemsOf(withAnswer('made', { facts: [pay], text: 'You made 450 this week.' })),
    ).toStrictEqual([notCited('made', '450')]);
    // 300 minutes is not 3.0 hours.
    expect(
      problemsOf(
        withAnswer('standout', { facts: [noTrip], text: 'You sat 3.0 hours with no trip.' }),
      ),
    ).toStrictEqual([notCited('standout', '3.0')]);
  });

  it('wants money to the cent, as the sheet shows it (his note 1): a figure rounded to the dollar is sent back with the cents', () => {
    const pay = factId('pay for the week');

    expect(
      problemsOf(withAnswer('made', { facts: [pay], text: 'You made about $450 this week.' })),
    ).toStrictEqual([
      '"made" prints $450: print money to the cent, as the sheet shows it ($450.00)',
    ]);
    expect(
      problemsOf(withAnswer('made', { facts: [pay], text: 'You made $450.00 this week.' })),
    ).toStrictEqual([]);
  });

  it('wants the two figures behind a percent (his note 4): the gap alone is sent back, naming both', () => {
    const gap = factId(PAY_GAP);
    const pay = factId('pay for the week');
    const usual = factId('pay in a usual week');
    const directions = [{ fact: gap, direction: 'down' as const }];
    const problem = `"trending" prints the 10% of ${gap} without the two figures it compares: print and cite ${pay} ($450.00) and ${usual} ($500.00)`;

    expect(
      problemsOf(
        withAnswer('trending', {
          text: 'Pay is down 10% on a usual week.',
          facts: [gap],
          directions,
        }),
      ),
    ).toStrictEqual([problem]);
    expect(
      problemsOf(
        withAnswer('trending', {
          text: 'Pay is down 10% on a usual week, to $450.00.',
          facts: [gap, pay, usual],
          directions,
        }),
      ),
    ).toStrictEqual([problem]);
    // A gap cited for its direction alone, its percent not printed, asks for nothing more.
    expect(
      problemsOf(
        withAnswer('trending', {
          text: 'Pay is a little under a usual week.',
          facts: [gap],
          directions,
        }),
      ),
    ).toStrictEqual([]);
  });

  it('reads a small count written as a word, when a unit follows it, as the number it names', () => {
    const facts = [factId('pay for the week'), factId('days worked')];
    const made = (text: string, cited = facts): readonly string[] =>
      problemsOf(withAnswer('made', { text, facts: cited }));

    expect(made('You made $450.00 over five days.')).toStrictEqual([]);
    expect(made('You made $450.00 over two days.')).toStrictEqual([notCited('made', 'two')]);
    expect(made('One trip stood out.', [])).toStrictEqual([notCited('made', 'One')]);
    expect(made('You made $450.00 over four worked weeks.')).toStrictEqual([
      notCited('made', 'four'),
    ]);
    // The unit is part of the match: five days is not five trips.
    expect(made('You made $450.00 over five trips.')).toStrictEqual([notCited('made', 'five')]);
    // A digit before its unit is held the same way.
    expect(made('You made $450.00 over 5 trips.')).toStrictEqual([notCited('made', '5')]);
    expect(made('You made $450.00 over 5 days.')).toStrictEqual([]);
    expect(made('You made $450.00 over 5 worked days.')).toStrictEqual([]);
    // One to ten only: a larger count written out is not read.
    expect(made('Eleven trips is a guess.', [])).toStrictEqual([]);
    // With no unit after it, a number word is prose, not a figure: it is left to his read.
    expect(
      made('The two that held up are worth another week, this one included.', []),
    ).toStrictEqual([]);
    expect(made('Twenty-one trips is a guess.', [])).toStrictEqual([]);
  });

  it('reads a clock time, an hour window, a slash, an ordinal and a word like "amid" as numbers to ground: only a date is set aside', () => {
    const made = (text: string): readonly string[] =>
      problemsOf(withAnswer('made', { text, facts: [] }));

    expect(made('You made about $99 amid a slow week.')).toStrictEqual([notCited('made', '$99')]);
    expect(made('Astoria was 3/5 of your trips.')).toStrictEqual([
      notCited('made', '3'),
      notCited('made', '5'),
    ]);
    expect(made('You were online between 30 and 40 hours.')).toStrictEqual([
      notCited('made', '30'),
      notCited('made', '40'),
    ]);
    expect(made('Dinner, 6 to 9 PM, ranks highest.')).toStrictEqual([
      notCited('made', '6'),
      notCited('made', '9'),
    ]);
    expect(made('Astoria is only your 3rd best zone.')).toStrictEqual([notCited('made', '3')]);
    expect(made('The week of Apr 6 (2026-04-06) was a slow one.')).toStrictEqual([]);
  });

  it('refuses an answer that cites more facts than one or two sentences rest on', () => {
    const many = sheet.facts.slice(0, 11).map((fact) => fact.id);

    expect(problemsOf(withAnswer('made', { text: 'You had a week.', facts: many }))).toContain(
      '"made" cites 11 facts: at most 10 an answer, only the ones its text rests on',
    );
  });

  it('bounds what a degenerate reply is sent back with: no number is read out of a runaway text, a long id is cut, the list is capped', () => {
    const runaway = '$999 '.repeat(100);
    expect(problemsOf(withAnswer('made', { text: runaway, facts: [] }))).toStrictEqual([
      '"made" is 499 characters long: one to three short sentences, at most 400 characters',
    ]);

    const [longId] = problemsOf(
      withAnswer('made', { text: 'You had a week.', facts: ['f'.repeat(5000)] }),
    );
    expect(longId?.length).toBeLessThan(120);

    const figures = Array.from({ length: 30 }, (_, index) => String(1000 + index)).join(' ');
    const flood = problemsOf(withAnswer('made', { text: figures, facts: [] }));
    expect(flood).toHaveLength(21);
    expect(flood.at(-1)).toBe('and 10 more problems of the same kinds');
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

  // His test plan of 2026-11-22: his four notes are checks on every
  // summary, and a wrong neighborhood is a wrong fact.

  it('wants a figure said of the group it belongs to, by name: a wrong neighborhood is a wrong fact', () => {
    const rate = factId(RECORD_RATE, 'Astoria (neighborhood)');
    const astoria = groupId('Astoria (neighborhood)');
    const problem = `"standout" cites ${rate}, a figure of ${astoria} (Astoria (neighborhood)), without naming it: say a figure of the group it belongs to, by the name the sheet gives it`;
    const standout = (text: string): readonly string[] =>
      problemsOf(withAnswer('standout', { text, facts: [rate] }));

    expect(standout('One zone pays $30.00 an hour on a trip.')).toStrictEqual([problem]);
    expect(standout('Hollis pays $30.00 an hour on a trip.')).toStrictEqual([problem]);
    expect(standout('Astoria pays $30.00 an hour on a trip.')).toStrictEqual([]);
  });

  it('wants the where, type and time answers to say where the most dollars came from this week and what it made (his note 2)', () => {
    const astoria = groupId('Astoria (neighborhood)');
    const dollars = factId(WEEK_DOLLARS, 'Astoria (neighborhood)');
    const rate = factId(RECORD_RATE, 'Astoria (neighborhood)');

    expect(
      problemsOf(
        withAnswer('where', {
          text: 'Astoria leads your record at $30.00 an hour on a trip.',
          facts: [rate],
        }),
      ),
    ).toStrictEqual([
      `"where" leaves out where the most dollars came from this week: name ${astoria} (Astoria (neighborhood)) and print what it made, ${dollars} ($72.00)`,
    ]);
    const lunch = groupId('lunch (11-13)');
    expect(
      problemsOf(
        withAnswer('time', {
          text: 'Mornings rank highest at $27.00 an hour on a trip, with 2 trips this week.',
          facts: [factId(RECORD_RATE, 'morning (4-10)'), factId(WEEK_TRIPS, 'morning (4-10)')],
        }),
      ),
    ).toStrictEqual([
      `"time" leaves out where the most dollars came from this week: name ${lunch} (lunch (11-13)) and print what it made, ${factId(WEEK_DOLLARS, 'lunch (11-13)')} ($82.00)`,
    ]);
  });

  it("wants this week's highest-ranked group named with its rate when the sheet ranks the week (his note 3)", () => {
    const figures = (cents: number, totalCents: number): RankedGroup['record'] => ({
      trips: 10,
      perHrOnTripCents: cents,
      perHrOnTripNoTipCents: cents,
      totalCents,
    });
    const [first, second, third] = summary.bands.ranked;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('the fixture ranks three bands');
    }
    // Morning made the most dollars this week; lunch paid best for each hour.
    const ranked = factSheetOf({
      ...summary,
      bands: {
        ...summary.bands,
        ranked: [
          { ...first, week: figures(2100, 9000) },
          { ...second, week: figures(2600, 8200) },
          third,
        ],
      },
    });
    const id = (says: string, name: string): string => factIdOf(ranked, says, name);
    const reply = validBriefInput(ranked);
    const withTime = (text: string, facts: readonly string[]): unknown => ({
      ...reply,
      answers: reply.answers.map((answer) =>
        answer.item === 'time' ? { ...answer, text, facts: [...facts] } : answer,
      ),
    });
    const lunch = groupIdOf(ranked, 'lunch (11-13)');
    const weekRate = id('pay for each hour on a trip, this week', 'lunch (11-13)');

    const missing = checkBrief(
      withTime(
        'Mornings lead your record at $27.00 an hour, and made the most this week: $90.00.',
        [id(RECORD_RATE, 'morning (4-10)'), id(WEEK_DOLLARS, 'morning (4-10)')],
      ),
      ranked,
    );
    const said = checkBrief(
      withTime(
        'Mornings lead your record at $27.00 an hour, and made the most this week: $90.00. Lunch ranked highest this week at $26.00 an hour.',
        [id(RECORD_RATE, 'morning (4-10)'), id(WEEK_DOLLARS, 'morning (4-10)'), weekRate],
      ),
      ranked,
    );

    expect(missing.ok ? [] : missing.problems).toStrictEqual([
      `"time" leaves out which ranked highest this week: name ${lunch} (lunch (11-13)) and print its rate this week, ${weekRate} ($26.00)`,
    ]);
    expect(said.ok).toBe(true);
  });

  it("wants what this week held for the record's leader whenever an answer names it (his note of round 3)", () => {
    const courier = groupId('Courier');
    const trips = factId(WEEK_TRIPS, 'Courier');
    const eats = factId(WEEK_DOLLARS, 'EATS Delivery');
    const rate = factId(RECORD_RATE, 'Courier');
    const types = (text: string, facts: readonly string[]): readonly string[] =>
      problemsOf(withAnswer('types', { text, facts: [...facts] }));
    const most = 'This week the most came from EATS Delivery: $82.00.';

    expect(
      types(`Courier leads your record at $27.00 an hour on a trip. ${most}`, [rate, eats]),
    ).toStrictEqual([
      `"types" names the record's leader ${courier} (Courier) without what this week held for it: print and cite ${trips} (2 trips)`,
    ]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, but with only two trips this week. ${most}`,
        [rate, trips, eats],
      ),
    ).toStrictEqual([]);
    // An answer that does not name the leader owes nothing about it.
    expect(types(most, [eats])).toStrictEqual([]);
    // The group's name may stand between the count and its unit.
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, but you had only two Courier trips this week. ${most}`,
        [rate, trips, eats],
      ),
    ).toStrictEqual([]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, with 2 Courier trips this week. ${most}`,
        [rate, trips, eats],
      ),
    ).toStrictEqual([]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, though it felt like nine Courier trips. ${most}`,
        [rate, trips, eats],
      ),
    ).toContain(notCited('types', 'nine'));
    // The count of another unit is not the leader's trips.
    expect(
      types(`Courier leads your record at $27.00 an hour on a trip, over 2 days. ${most}`, [
        rate,
        trips,
        eats,
      ]),
    ).toStrictEqual([
      notCited('types', '2'),
      `"types" names the record's leader ${courier} (Courier) without what this week held for it: print and cite ${trips} (2 trips)`,
    ]);
  });

  it("wants the leader's trips even when the most dollars of the week came from it, and its week rate when it had one and the week's picture does not already owe it", () => {
    const [first, second, ...rest] = summary.types.ranked;
    if (first?.week == null || second === undefined) throw new Error('the fixture ranks two types');
    const figures = (cents: number, totalCents: number): RankedGroup['week'] => ({
      trips: 10,
      perHrOnTripCents: cents,
      perHrOnTripNoTipCents: cents,
      totalCents,
    });
    const check = (
      sheetOf: FactSheet,
      text: string,
      facts: readonly string[],
    ): readonly string[] => {
      const reply = validBriefInput(sheetOf);
      const result = checkBrief(
        {
          ...reply,
          answers: reply.answers.map((answer) =>
            answer.item === 'types' ? { ...answer, text, facts: [...facts] } : answer,
          ),
        },
        sheetOf,
      );
      return result.ok ? [] : result.problems;
    };

    // Courier: 2 trips this week, yet the most dollars of the week.
    const rich = factSheetOf({
      ...summary,
      types: {
        ...summary.types,
        ranked: [{ ...first, week: { ...first.week, totalCents: 20000 } }, second, ...rest],
      },
    });
    const richTrips = factIdOf(rich, WEEK_TRIPS, 'Courier');
    const richFacts = [
      factIdOf(rich, RECORD_RATE, 'Courier'),
      factIdOf(rich, WEEK_DOLLARS, 'Courier'),
    ];
    expect(
      check(
        rich,
        'Courier leads your record at $27.00 an hour on a trip, and made the most this week: $200.00.',
        richFacts,
      ),
    ).toStrictEqual([
      `"types" names the record's leader ${groupIdOf(rich, 'Courier')} (Courier) without what this week held for it: print and cite ${richTrips} (2 trips)`,
    ]);
    expect(
      check(
        rich,
        'Courier leads your record at $27.00 an hour on a trip, and made the most this week: $200.00 over 2 trips.',
        [...richFacts, richTrips],
      ),
    ).toStrictEqual([]);

    // Courier: enough trips for a rate this week, but neither the week's top nor its most dollars.
    const busy = factSheetOf({
      ...summary,
      types: {
        ...summary.types,
        ranked: [{ ...first, week: figures(2000, 5000) }, second, ...rest],
      },
    });
    const busyRate = factIdOf(busy, 'pay for each hour on a trip, this week', 'Courier');
    const eatsFacts = [
      factIdOf(busy, WEEK_DOLLARS, 'EATS Delivery'),
      factIdOf(busy, 'pay for each hour on a trip, this week', 'EATS Delivery'),
    ];
    const picture =
      'EATS Delivery made the most this week, $82.00, and ranked highest at $23.43 an hour.';
    expect(
      check(busy, `Courier leads your record at $27.00 an hour on a trip. ${picture}`, [
        factIdOf(busy, RECORD_RATE, 'Courier'),
        ...eatsFacts,
      ]),
    ).toStrictEqual([
      `"types" names the record's leader ${groupIdOf(busy, 'Courier')} (Courier) without what this week held for it: print and cite ${busyRate} ($20.00)`,
    ]);
    expect(
      check(
        busy,
        `Courier leads your record at $27.00 an hour on a trip, $20.00 this week. ${picture}`,
        [factIdOf(busy, RECORD_RATE, 'Courier'), busyRate, ...eatsFacts],
      ),
    ).toStrictEqual([]);
  });

  it("holds the leader's week when it had no trips: the answer says so in words and cites the 0", () => {
    const [first, ...rest] = summary.types.ranked;
    if (first === undefined) throw new Error('the fixture ranks trip types');
    const quiet = factSheetOf({
      ...summary,
      types: { ...summary.types, ranked: [{ ...first, week: null }, ...rest] },
    });
    const reply = validBriefInput(quiet);
    const zero = factIdOf(quiet, WEEK_TRIPS, 'Courier');
    const types = (text: string, facts: readonly string[]): readonly string[] => {
      const check = checkBrief(
        {
          ...reply,
          answers: reply.answers.map((answer) =>
            answer.item === 'types' ? { ...answer, text, facts: [...facts] } : answer,
          ),
        },
        quiet,
      );
      return check.ok ? [] : check.problems;
    };
    const cited = [
      factIdOf(quiet, RECORD_RATE, 'Courier'),
      factIdOf(quiet, WEEK_DOLLARS, 'EATS Delivery'),
    ];
    const most = 'This week the most came from EATS Delivery: $82.00.';
    const problem = `"types" names the record's leader ${groupIdOf(quiet, 'Courier')} (Courier) without what this week held for it: say it had no trips this week and cite ${zero} (0 trips)`;

    expect(
      types(`Courier leads your record at $27.00 an hour on a trip. ${most}`, cited),
    ).toStrictEqual([problem]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, but you had no Courier trips this week. ${most}`,
        cited,
      ),
    ).toStrictEqual([problem]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, but you had no Courier trips this week. ${most}`,
        [...cited, zero],
      ),
    ).toStrictEqual([]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, with 0 trips this week. ${most}`,
        [...cited, zero],
      ),
    ).toStrictEqual([]);
    // Other ways to say none.
    for (const clause of [
      'but you didn\u2019t take any Courier trips this week',
      "but you didn't run a single trip of it this week",
      'but it had none this week',
      'with zero trips this week',
    ]) {
      expect(
        types(`Courier leads your record at $27.00 an hour on a trip, ${clause}. ${most}`, [
          ...cited,
          zero,
        ]),
      ).toStrictEqual([]);
    }
    // A "no" about something else is not the leader's week.
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip. There is no ranking for this week alone. ${most}`,
        [...cited, zero],
      ),
    ).toStrictEqual([problem]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip and is not to be missed. ${most}`,
        [...cited, zero],
      ),
    ).toStrictEqual([problem]);
  });

  it("asks nothing more when the record's leader is already this week's own picture", () => {
    // Astoria leads the record and the week's dollars: the valid reply says what it made.
    const check = checkBrief(valid(), sheet);

    expect(check.ok).toBe(true);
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
      problemsOf(withAnswer('made', { text: 'You had a week.', facts: ['f9999'] })),
    ).toStrictEqual(['"made" cites f9999, which is not on the sheet']);
  });

  it('refuses a runaway or empty text, and strips control characters from an accepted one', () => {
    expect(problemsOf(withAnswer('made', { text: 'x'.repeat(401), facts: [] }))).toStrictEqual([
      '"made" is 401 characters long: one to three short sentences, at most 400 characters',
    ]);
    expect(problemsOf(withAnswer('made', { text: '  ', facts: [] }))).toStrictEqual([
      '"made" has no text',
    ]);
    const check = checkBrief(
      withAnswer('made', { text: `A slow ${String.fromCharCode(27)}week.`, facts: [] }),
      sheet,
    );
    if (!check.ok) throw new Error(check.problems.join('; '));
    expect(check.brief.answers.find((answer) => answer.item === 'made')?.text).toBe('A slow week.');
  });

  it('refuses a reply that is not the shape of the tool, naming what is wrong', () => {
    const [problem] = problemsOf({ answers: 'six of them' });

    expect(problem).toMatch(/^the reply does not fit write_summary: /);
  });
});
