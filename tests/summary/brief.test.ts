import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { BRIEF_ITEMS, checkBrief, type BriefInput } from '../../src/summary/brief.js';
import { factSheetOf, type FactSheet } from '../../src/summary/factSheet.js';
import type { RankedGroup } from '../../src/summary/rankings.js';
import { weeklySummaryOf, type WeeklySummary } from '../../src/summary/weeklySummary.js';
import {
  factIdOf,
  groupIdOf,
  NO_TRIP_GAP,
  NO_TRIP_MINUTES,
  PAY_GAP,
  PER_HOUR_GAP,
  PLACE_BEFORE,
  PLACE_NOW,
  RECORD_RATE,
  RECORD_TRIPS,
  USUAL_NO_TRIP_MINUTES,
  VALID_TEXTS,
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

  /** The valid reply with one answer changed. New facts start with no
   * direction declared: the valid answer's own belong to its own gaps. */
  function withAnswer(item: string, change: Partial<BriefInput['answers'][number]>): BriefInput {
    const reply = valid();
    const fresh = change.facts === undefined ? {} : { directions: [] };
    return {
      ...reply,
      answers: reply.answers.map((answer) =>
        answer.item === item ? { ...answer, ...fresh, ...change } : answer,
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

  /** What each answer owes and may speak of (the made, stood-out and
   * record rules) has its own tests below; the tests of the rules every
   * answer shares read past those problems. */
  const LAYER_RULE_PATTERN = /leaves out|leave it out|leave groups out/;
  const ruleProblemsOf = (input: unknown): readonly string[] =>
    problemsOf(input).filter((problem) => !LAYER_RULE_PATTERN.test(problem));

  it('accepts a reply whose every number is a cited fact, rounded as printed, and returns the answers in his order', () => {
    const reply = valid();

    const check = checkBrief({ ...reply, answers: [...reply.answers].reverse() }, sheet);

    if (!check.ok) throw new Error(check.problems.join('; '));
    expect(check.brief.answers.map((answer) => answer.item)).toStrictEqual([...BRIEF_ITEMS]);
  });

  it('refuses a number no cited fact holds', () => {
    expect(
      ruleProblemsOf(
        withAnswer('made', { text: 'You made $999.00 this week, $18.00 an hour online.' }),
      ),
    ).toStrictEqual([notCited('made', '$999.00')]);
  });

  it('refuses a number that is on the sheet when the answer does not cite its fact', () => {
    expect(ruleProblemsOf(withAnswer('made', { facts: [], directions: [] }))).toStrictEqual([
      notCited('made', '$450.00'),
      notCited('made', '10%'),
      notCited('made', '$500.00'),
      notCited('made', '$18.00'),
      notCited('made', '$20.00'),
    ]);
  });

  it("reads a group's own name as a name: the hours in a time of day are not figures to ground", () => {
    expect(
      ruleProblemsOf(
        withAnswer('standout', {
          text: 'Your best time is morning (4-10), at $27.00 an hour on a trip.',
          facts: [factId(RECORD_RATE, 'morning (4-10)')],
        }),
      ),
    ).toStrictEqual([]);
    expect(
      ruleProblemsOf(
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
      ruleProblemsOf(withAnswer('made', { ...gap, text: 'You made about $10 an hour.' })),
    ).toStrictEqual([notCited('made', '$10')]);
    expect(
      ruleProblemsOf(withAnswer('made', { ...gap, text: 'You took 10 trips to Astoria.' })),
    ).toStrictEqual([notCited('made', '10')]);
    // $450.00 is not $45,000 (its cents), not 45000% and not a bare 450.
    expect(
      ruleProblemsOf(withAnswer('made', { facts: [pay], text: 'You made $45,000 this week.' })),
    ).toStrictEqual([notCited('made', '$45,000')]);
    expect(
      ruleProblemsOf(withAnswer('made', { facts: [pay], text: 'Pay rose 45000% this week.' })),
    ).toStrictEqual([notCited('made', '45000%')]);
    expect(
      ruleProblemsOf(withAnswer('made', { facts: [pay], text: 'You made 450 this week.' })),
    ).toStrictEqual([notCited('made', '450')]);
    // 300 minutes is not 3.0 hours.
    expect(
      ruleProblemsOf(
        withAnswer('standout', { facts: [noTrip], text: 'You sat 3.0 hours with no trip.' }),
      ),
    ).toStrictEqual([notCited('standout', '3.0')]);
  });

  it('wants money to the cent, as the sheet shows it (his note 1): a figure rounded to the dollar is sent back with the cents', () => {
    const pay = factId('pay for the week');

    expect(
      ruleProblemsOf(withAnswer('made', { facts: [pay], text: 'You made about $450 this week.' })),
    ).toStrictEqual([
      '"made" prints $450: print money to the cent, as the sheet shows it ($450.00)',
    ]);
    expect(
      ruleProblemsOf(withAnswer('made', { facts: [pay], text: 'You made $450.00 this week.' })),
    ).toStrictEqual([]);
  });

  it('wants the two figures behind a percent (his note 4): the gap alone is sent back, naming both', () => {
    const gap = factId(PAY_GAP);
    const pay = factId('pay for the week');
    const usual = factId('pay in a usual week');
    const directions = [{ fact: gap, direction: 'down' as const }];
    const problem = `"made" prints the 10% of ${gap} without the two figures it compares: print and cite ${pay} ($450.00) and ${usual} ($500.00)`;

    expect(
      ruleProblemsOf(
        withAnswer('made', {
          text: 'Pay is down 10% on a usual week.',
          facts: [gap],
          directions,
        }),
      ),
    ).toStrictEqual([problem]);
    expect(
      ruleProblemsOf(
        withAnswer('made', {
          text: 'Pay is down 10% on a usual week, to $450.00.',
          facts: [gap, pay, usual],
          directions,
        }),
      ),
    ).toStrictEqual([problem]);
    // A gap cited for its direction alone, its percent not printed, asks for nothing more.
    expect(
      ruleProblemsOf(
        withAnswer('made', {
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
      ruleProblemsOf(withAnswer('made', { text, facts: cited }));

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
      ruleProblemsOf(withAnswer('made', { text, facts: [] }));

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
    const many = sheet.facts.slice(0, 13).map((fact) => fact.id);

    expect(ruleProblemsOf(withAnswer('made', { text: 'You had a week.', facts: many }))).toContain(
      '"made" cites 13 facts: at most 12 an answer, only the ones its text rests on',
    );
  });

  it('bounds what a degenerate reply is sent back with: no number is read out of a runaway text, a long id is cut, the list is capped', () => {
    const runaway = '$999 '.repeat(100);
    expect(ruleProblemsOf(withAnswer('made', { text: runaway, facts: [] }))).toStrictEqual([
      '"made" is 499 characters long: one to three short sentences, at most 400 characters',
    ]);

    const [longId] = ruleProblemsOf(
      withAnswer('made', { text: 'You had a week.', facts: ['f'.repeat(5000)] }),
    );
    expect(longId?.length).toBeLessThan(120);

    const figures = Array.from({ length: 30 }, (_, index) => String(1000 + index)).join(' ');
    const flood = ruleProblemsOf(withAnswer('made', { text: figures, facts: [] }));
    // 30 figures no fact holds, and the four figures "made" owes left out.
    expect(flood).toHaveLength(21);
    expect(flood.at(-1)).toBe('and 14 more problems of the same kinds');
  });

  it("refuses a direction that is not the fact's own, and a gap cited with no direction declared", () => {
    const gap = factId(PAY_GAP);
    const hourGap = { fact: factId(PER_HOUR_GAP), direction: 'down' as const };

    expect(
      ruleProblemsOf(withAnswer('made', { directions: [{ fact: gap, direction: 'up' }, hourGap] })),
    ).toStrictEqual([`"made" declares ${gap} as up, the sheet says down`]);
    expect(ruleProblemsOf(withAnswer('made', { directions: [hourGap] }))).toStrictEqual([
      `"made" cites ${gap}, a gap whose direction is down, and does not declare it in directions`,
    ]);
    const pay = factId('pay for the week');
    expect(
      ruleProblemsOf(
        withAnswer('made', {
          directions: [{ fact: gap, direction: 'down' }, hourGap, { fact: pay, direction: 'up' }],
        }),
      ),
    ).toStrictEqual([`"made" declares a direction for ${pay}, which is not a gap it cites`]);
  });

  // His test plan of 2026-11-22: his four notes are checks on every
  // summary, and a wrong neighborhood is a wrong fact.

  it('wants a figure said of the group it belongs to, by name: a wrong neighborhood is a wrong fact', () => {
    const rate = factId(RECORD_RATE, 'Astoria (neighborhood)');
    const astoria = groupId('Astoria (neighborhood)');
    const problem = `"standout" cites ${rate}, a figure of ${astoria}, without naming it: say "Astoria"`;
    const standout = (text: string): readonly string[] =>
      ruleProblemsOf(withAnswer('standout', { text, facts: [rate] }));

    expect(standout('One zone pays $30.00 an hour on a trip.')).toStrictEqual([problem]);
    expect(standout('Hollis pays $30.00 an hour on a trip.')).toStrictEqual([problem]);
    expect(standout('Astoria pays $30.00 an hour on a trip.')).toStrictEqual([]);
  });

  it('wants "How much did I make?" to hold the pay and the pay for each hour online, each against a usual week (his call 4: trending is folded in), and no group', () => {
    const reply = valid();
    const made = reply.answers.find((answer) => answer.item === 'made');
    if (made === undefined) throw new Error('no made answer');
    const astoria = factId(RECORD_RATE, 'Astoria (neighborhood)');

    expect(
      problemsOf(
        withAnswer('made', {
          text: 'You made $450.00 this week, $18.00 for each hour online.',
          facts: [factId('pay for the week'), factId('pay for each hour online')],
          directions: [],
        }),
      ),
    ).toStrictEqual([
      `"made" leaves out ${factId(PAY_GAP)} (how far pay for the week is from a usual week: 10%): print and cite it`,
      `"made" leaves out ${factId(PER_HOUR_GAP)} (how far pay for each hour online is from usual: 10%): print and cite it`,
    ]);
    expect(
      problemsOf(
        withAnswer('made', {
          text: `${made.text} Astoria pays $30.00 an hour on a trip.`,
          facts: [...made.facts, astoria],
          directions: made.directions,
        }),
      ),
    ).toStrictEqual([
      `"made" cites ${astoria}, a figure of ${groupId('Astoria (neighborhood)')} ("Astoria"): this answer is about the week as a whole, leave groups out`,
    ]);
  });

  it('wants "What stood out?" to say what code picked, all of it, with its two figures, and nothing else (his pick: code picks)', () => {
    const gap = factId(NO_TRIP_GAP);
    const week = factId(NO_TRIP_MINUTES);
    const usual = factId(USUAL_NO_TRIP_MINUTES);
    const dollars = factId(WEEK_DOLLARS, 'EATS Delivery');
    const standout = (
      text: string,
      facts: readonly string[],
      directions: BriefInput['answers'][number]['directions'] = [{ fact: gap, direction: 'up' }],
    ): readonly string[] =>
      problemsOf(withAnswer('standout', { text, facts: [...facts], directions }));

    expect(standout('Nothing stood out this week.', [], [])).toStrictEqual([
      `"standout" leaves out ${gap} (how far the minutes online with no trip are from a usual week: 200 minutes), which stood out this week: print and cite it`,
    ]);
    expect(
      standout('You sat 200 minutes more online with no trip than usual.', [gap]),
    ).toStrictEqual([
      `"standout" prints the 200 minutes of ${gap} without the two figures it compares: print and cite ${week} (300 minutes) and ${usual} (100 minutes)`,
    ]);
    expect(
      standout(`${VALID_TEXTS.standout} EATS Delivery made $82.00.`, [gap, week, usual, dollars]),
    ).toStrictEqual([
      `"standout" cites ${dollars}, which is neither something that stood out this week nor a figure of its group: leave it out`,
    ]);
  });

  it('wants a record answer to name the leader with its rate, the trips it rests on and what this week held for it (his rounds 3 and 8)', () => {
    const courier = groupId('Courier');
    const rate = factId(RECORD_RATE, 'Courier');
    const trips = factId(RECORD_TRIPS, 'Courier');
    const weekTrips = factId(WEEK_TRIPS, 'Courier');
    const moved = [factId(PLACE_BEFORE, 'EATS Delivery'), factId(PLACE_NOW, 'EATS Delivery')];
    const change = 'EATS Delivery fell from 1st to 2nd.';
    const types = (text: string, facts: readonly string[]): readonly string[] =>
      problemsOf(withAnswer('types', { text, facts: [...facts, ...moved] }));
    const noLeader = `"types" leaves out the leader of your record: name ${courier} as "Courier" and print its rate, ${rate} ($27.00), and the trips it rests on, ${trips} (6 trips)`;
    const noWeek = `"types" names the record's leader ${courier} ("Courier") without what this week held for it: print and cite ${weekTrips} (2 trips)`;

    expect(types(change, [])).toStrictEqual([noLeader]);
    // The rate with no trips beside it says nothing of how firm it is.
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip, 2 of them this week. ${change}`,
        [rate, weekTrips],
      ),
    ).toStrictEqual([noLeader]);
    expect(
      types(`Courier leads your record at $27.00 an hour on a trip over 6 trips. ${change}`, [
        rate,
        trips,
      ]),
    ).toStrictEqual([noWeek]);
    // A count word, and the group's name between the count and its unit.
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip over 6 trips, with only two Courier trips this week. ${change}`,
        [rate, trips, weekTrips],
      ),
    ).toStrictEqual([]);
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip over 6 trips, though it felt like nine Courier trips. ${change}`,
        [rate, trips, weekTrips],
      ),
    ).toStrictEqual([notCited('types', 'nine'), noWeek]);
    // The count of another unit is not the leader's trips.
    expect(
      types(
        `Courier leads your record at $27.00 an hour on a trip over 6 trips, over 2 days. ${change}`,
        [rate, trips, weekTrips],
      ),
    ).toStrictEqual([notCited('types', '2'), noWeek]);
  });

  it("holds the leader's week when it had no trips: the answer says so about trips and cites the 0", () => {
    const [first, ...rest] = summary.types.ranked;
    if (first === undefined) throw new Error('the fixture ranks trip types');
    const quiet = factSheetOf({
      ...summary,
      types: { ...summary.types, ranked: [{ ...first, week: null }, ...rest] },
    });
    const reply = validBriefInput(quiet);
    const id = (says: string, name: string): string => factIdOf(quiet, says, name);
    const zero = id(WEEK_TRIPS, 'Courier');
    const cited = [
      id(RECORD_RATE, 'Courier'),
      id(RECORD_TRIPS, 'Courier'),
      id(PLACE_BEFORE, 'EATS Delivery'),
      id(PLACE_NOW, 'EATS Delivery'),
    ];
    const types = (clause: string, facts: readonly string[]): readonly string[] => {
      const check = checkBrief(
        {
          ...reply,
          answers: reply.answers.map((answer) =>
            answer.item === 'types'
              ? {
                  ...answer,
                  text: `Courier leads your record at $27.00 an hour on a trip over 6 trips${clause}. EATS Delivery fell from 1st to 2nd.`,
                  facts: [...facts],
                }
              : answer,
          ),
        },
        quiet,
      );
      return check.ok ? [] : check.problems;
    };
    const problem = `"types" names the record's leader ${groupIdOf(quiet, 'Courier')} ("Courier") without what this week held for it: say it had no trips this week and cite ${zero} (0 trips)`;

    expect(types('', cited)).toStrictEqual([problem]);
    expect(types(', but you had no Courier trips this week', cited)).toStrictEqual([problem]);
    for (const clause of [
      ', but you had no Courier trips this week',
      ', with 0 trips this week',
      ', but you didn’t take any Courier trips this week',
      ", but you didn't run a single trip of it this week",
      ', but it had none this week',
      ', with zero trips this week',
    ]) {
      expect(types(clause, [...cited, zero])).toStrictEqual([]);
    }
    // A "no" about something else is not the leader's week.
    expect(types('. There is no ranking for this week alone', [...cited, zero])).toStrictEqual([
      problem,
    ]);
    expect(types(' and is not to be missed', [...cited, zero])).toStrictEqual([problem]);
    // The no-change wording the prompt asks for is not the leader's week either.
    expect(types(', and nothing changed at the top', [...cited, zero])).toStrictEqual([problem]);
    expect(
      types('. No change at the top, where it rests on those trips', [...cited, zero]),
    ).toStrictEqual([problem]);
  });

  it('wants each change at the top said with the group and its places, and a record answer to speak of nothing else', () => {
    const eats = groupId('EATS Delivery');
    const before = factId(PLACE_BEFORE, 'EATS Delivery');
    const now = factId(PLACE_NOW, 'EATS Delivery');
    const leader = [
      factId(RECORD_RATE, 'Courier'),
      factId(RECORD_TRIPS, 'Courier'),
      factId(WEEK_TRIPS, 'Courier'),
    ];
    const shop = factId(RECORD_RATE, 'Shop and pay');
    const line =
      'Courier leads your record at $27.00 an hour on a trip over 6 trips, 2 of them this week.';
    const types = (text: string, facts: readonly string[]): readonly string[] =>
      problemsOf(withAnswer('types', { text, facts: [...facts] }));
    const noChange = `"types" leaves out a change at the top this week: name ${eats} as "EATS Delivery" and print its place, from ${before} (1st) to ${now} (2nd)`;

    expect(types(line, leader)).toStrictEqual([noChange]);
    // Half of a move is not the move.
    expect(types(`${line} EATS Delivery is now 2nd.`, [...leader, now])).toStrictEqual([noChange]);
    // The new leader's own place needs no print: that it leads says it.
    expect(
      types(`${line} EATS Delivery fell from 1st to 2nd.`, [...leader, before, now]),
    ).toStrictEqual([]);
    // A place is a fact of a group the week moved: no other group has one to print.
    expect(
      types(`${line} EATS Delivery fell from 1st to 2nd, and Shop and pay is 3rd.`, [
        ...leader,
        before,
        now,
      ]),
    ).toStrictEqual([
      notCited('types', '3'),
      `"types" speaks of ${groupId('Shop and pay')} ("Shop and pay"), which is neither the leader of this ranking nor a group the week moved: leave it out`,
    ]);
    expect(
      types(`${line} EATS Delivery fell from 1st to 2nd. Shop and pay pays $20.00.`, [
        ...leader,
        before,
        now,
        shop,
      ]),
    ).toStrictEqual([
      `"types" cites ${shop}, which is not a figure of the leader of this ranking or of a group the week moved: leave it out`,
    ]);
  });

  /** The problems of one answer, on a sheet other than the fixture's: the
   * answer alone is sent, and only what is said of it is read. */
  function problemsOn(
    other: FactSheet,
    item: string,
    answer: { text: string; facts: readonly string[]; directions?: unknown },
  ): readonly string[] {
    const check = checkBrief({ answers: [{ item, directions: [], ...answer }] }, other);
    return (check.ok ? [] : check.problems).filter((problem) => problem.startsWith(`"${item}"`));
  }

  it('takes a whole borough that leads by the name a sentence gives it, and says that name in what it sends back', () => {
    const lead = summary.zones.ranked.find((group) => group.quality === 'borough-wide');
    if (lead === undefined) throw new Error('the fixture has a borough-wide zone');
    const others = summary.zones.ranked.filter((group) => group !== lead);
    const top = factSheetOf({
      ...summary,
      zones: {
        ...summary.zones,
        ranked: [{ ...lead, record: { ...lead.record, perHrOnTripCents: 3100 } }, ...others],
      },
    });
    const name = 'Brooklyn (borough-wide: the whole borough as one zone)';
    const facts = [
      factIdOf(top, RECORD_RATE, name),
      factIdOf(top, RECORD_TRIPS, name),
      factIdOf(top, WEEK_TRIPS, name),
    ];
    const where = (text: string): readonly string[] => problemsOn(top, 'where', { text, facts });
    const rest =
      'leads your record at $31.00 an hour on a trip over 6 trips, with no trips this week.';

    expect(where(`All of Brooklyn ${rest}`)).toStrictEqual([]);
    expect(where(`Brooklyn ${rest}`)).toContain(
      `"where" leaves out the leader of your record: name ${groupIdOf(top, name)} as "all of Brooklyn" and print its rate, ${facts[0] ?? ''} ($31.00), and the trips it rests on, ${facts[1] ?? ''} (6 trips)`,
    );
  });

  it('holds a group that stood out the way it holds the minutes: said by name, with its two figures', () => {
    const [first, ...rest] = summary.types.ranked;
    if (first === undefined) throw new Error('the fixture ranks trip types');
    const figures = (cents: number): RankedGroup['record'] => ({
      trips: 10,
      perHrOnTripCents: cents,
      perHrOnTripNoTipCents: cents,
      totalCents: 10000,
    });
    const strong = factSheetOf({
      ...summary,
      types: {
        ...summary.types,
        ranked: [{ ...first, before: figures(2000), week: figures(2400) }, ...rest],
      },
    });
    const id = (says: string, name?: string): string => factIdOf(strong, says, name);
    const gap = id('how far this week is from its usual', 'Courier');
    const minutes = [id(NO_TRIP_GAP), id(NO_TRIP_MINUTES), id(USUAL_NO_TRIP_MINUTES)];
    const courier = [
      gap,
      id('pay for each hour on a trip, this week', 'Courier'),
      id('pay for each hour on a trip, usual before this week', 'Courier'),
    ];
    const directions = [
      { fact: gap, direction: 'up' as const },
      { fact: id(NO_TRIP_GAP), direction: 'up' as const },
    ];
    const said = 'Courier paid $24.00 an hour on a trip against a usual $20.00, 20% over.';

    expect(
      problemsOn(strong, 'standout', {
        text: `${said} ${VALID_TEXTS.standout}`,
        facts: [...courier, ...minutes],
        directions,
      }),
    ).toStrictEqual([]);
    expect(
      problemsOn(strong, 'standout', {
        text: VALID_TEXTS.standout,
        facts: minutes,
        directions: directions.slice(1),
      }),
    ).toStrictEqual([
      `"standout" leaves out ${gap} (how far this week is from its usual: 20%), which stood out this week: print and cite it`,
    ]);
  });

  it('wants a group new to the top three said with its place, and takes a ranking with one group or none as it is', () => {
    const [courier, eats, shop] = summary.types.ranked;
    if (courier === undefined || eats === undefined || shop === undefined) {
      throw new Error('the fixture ranks three trip types');
    }
    // EATS Delivery still leads; Courier, new to the ranking, is 2nd.
    const joined = factSheetOf({
      ...summary,
      types: { ...summary.types, ranked: [eats, courier, shop] },
    });
    const id = (says: string, name: string): string => factIdOf(joined, says, name);
    const leader = [
      id(RECORD_RATE, 'EATS Delivery'),
      id(RECORD_TRIPS, 'EATS Delivery'),
      id('pay for each hour on a trip, this week', 'EATS Delivery'),
    ];
    const line =
      'EATS Delivery leads your record at $24.71 an hour on a trip over 17 trips, and paid $23.43 this week.';
    const place = id(PLACE_NOW, 'Courier');

    expect(problemsOn(joined, 'types', { text: line, facts: leader })).toStrictEqual([
      `"types" leaves out a change at the top this week: name ${groupIdOf(joined, 'Courier')} as "Courier" and print its place, now ${place} (2nd)`,
    ]);
    expect(
      problemsOn(joined, 'types', {
        text: `${line} Courier joined the ranking at 2nd.`,
        facts: [...leader, place],
      }),
    ).toStrictEqual([]);

    // One group alone: it is the subject, and nothing leads.
    const lone = factSheetOf({ ...summary, types: { ...summary.types, ranked: [courier] } });
    const rate = factIdOf(lone, RECORD_RATE, 'Courier');
    const thin = factIdOf(lone, RECORD_TRIPS, 'Order and pay');
    expect(
      problemsOn(lone, 'types', {
        text: 'Courier is your only trip type with enough trips to rate, at $27.00 an hour on a trip.',
        facts: [rate],
      }),
    ).toStrictEqual([]);
    expect(
      problemsOn(lone, 'types', {
        text: 'Courier is the only one to rate, at $27.00 an hour on a trip. Order and pay has 3 trips.',
        facts: [rate, thin],
      }),
    ).toStrictEqual([
      `"types" cites ${thin}, which is not a figure of the one group this ranking can rate: leave it out`,
    ]);
    // No group with enough trips: the answer says so, with no figure.
    const none = factSheetOf({ ...summary, types: { ...summary.types, ranked: [] } });
    expect(
      problemsOn(none, 'types', {
        text: 'No trip type has enough trips to rank yet.',
        facts: [],
      }),
    ).toStrictEqual([]);
  });

  it('lets an answer speak only of its own groups, with or without a figure (his pick: no "best this week" lines)', () => {
    const made = valid().answers.find((answer) => answer.item === 'made');
    if (made === undefined) throw new Error('no made answer');

    expect(
      problemsOf(
        withAnswer('types', {
          text: `${VALID_TEXTS.types} Shop and pay was your best type this week.`,
        }),
      ),
    ).toStrictEqual([
      `"types" speaks of ${groupId('Shop and pay')} ("Shop and pay"), which is neither the leader of this ranking nor a group the week moved: leave it out`,
    ]);
    expect(
      problemsOf(withAnswer('standout', { text: `${VALID_TEXTS.standout} Courier did well too.` })),
    ).toStrictEqual([
      `"standout" speaks of ${groupId('Courier')} ("Courier"), which did not stand out this week: leave it out`,
    ]);
    expect(
      problemsOf(withAnswer('made', { text: `${made.text} Most of it came in Astoria.` })),
    ).toStrictEqual([
      `"made" speaks of ${groupId('Astoria (neighborhood)')} ("Astoria"): this answer is about the week as a whole, leave groups out`,
    ]);
    // A time of day is also an ordinary word: outside its own answer it is not read as a group.
    expect(
      problemsOf(withAnswer('made', { text: `${made.text} It was a late start.` })),
    ).toStrictEqual([]);
  });

  it('holds a place only by a number printed as a place: "1st" is not grounds for "1 slow day"', () => {
    const facts = [
      factId(RECORD_RATE, 'Courier'),
      factId(RECORD_TRIPS, 'Courier'),
      factId(WEEK_TRIPS, 'Courier'),
      factId(PLACE_BEFORE, 'EATS Delivery'),
      factId(PLACE_NOW, 'EATS Delivery'),
    ];

    expect(
      problemsOf(
        withAnswer('types', {
          text: 'Courier leads your record at $27.00 an hour on a trip over 6 trips, 2 of them this week. EATS Delivery fell from 1st to 2nd after 1 slow stretch.',
          facts,
        }),
      ),
    ).toStrictEqual([notCited('types', '1')]);
  });

  it('says a whole borough as "all of Brooklyn": the bare name is not its name (his round 8)', () => {
    const trips = factId(RECORD_TRIPS, 'Brooklyn (borough-wide: the whole borough as one zone)');
    const brooklyn = groupId('Brooklyn (borough-wide: the whole borough as one zone)');
    const standout = (text: string): readonly string[] =>
      ruleProblemsOf(withAnswer('standout', { text, facts: [trips], directions: [] }));

    expect(standout('Brooklyn has 6 trips on your record.')).toStrictEqual([
      `"standout" cites ${trips}, a figure of ${brooklyn}, without naming it: say "all of Brooklyn"`,
    ]);
    expect(standout('All of Brooklyn has 6 trips on your record.')).toStrictEqual([]);
  });

  it('refuses a reply that misses one of his five items or answers one twice', () => {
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
      ruleProblemsOf(withAnswer('made', { text: 'You had a week.', facts: ['f9999'] })),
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
      withAnswer('made', { text: `${String.fromCharCode(27)}${VALID_TEXTS.made}` }),
      sheet,
    );
    if (!check.ok) throw new Error(check.problems.join('; '));
    expect(check.brief.answers.find((answer) => answer.item === 'made')?.text).toBe(
      VALID_TEXTS.made,
    );
  });

  it('refuses a reply that is not the shape of the tool, naming what is wrong', () => {
    const [problem] = problemsOf({ answers: 'five of them' });

    expect(problem).toMatch(/^the reply does not fit write_summary: /);
  });
});
