import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import {
  factSheetOf,
  NO_ONLINE_MINUTES_NOTE,
  sheetTextOf,
  type Fact,
  type FactSheet,
  type SheetGroup,
} from '../../src/summary/factSheet.js';
import type { RankedGroup } from '../../src/summary/rankings.js';
import { weeklySummaryOf, type WeeklySummary } from '../../src/summary/weeklySummary.js';
import { FIXTURE_WEEK, openFixtureDb } from './weeksFixture.js';

// The fact sheet: the week as the model is handed it (M6 PR 2). The figures
// are the fixture's, added up by hand in weeksFixture.ts. Before the week
// of 2026-04-06 the EATS Delivery trips are 2 at $24.00 and 8 at $10.00,
// all 30 minutes: $128.00 over 300 minutes, $25.60 an hour.

function factOf(sheet: FactSheet, says: string, groupName?: string): Fact {
  const group =
    groupName === undefined ? null : sheet.groups.find((candidate) => candidate.name === groupName);
  if (group === undefined) throw new Error(`no group named ${String(groupName)}`);
  const fact = sheet.facts.find(
    (candidate) => candidate.says === says && candidate.groupId === (group?.id ?? null),
  );
  if (fact === undefined) throw new Error(`no fact "${says}" for ${groupName ?? 'the week'}`);
  return fact;
}

function groupOf(sheet: FactSheet, name: string): SheetGroup {
  const group = sheet.groups.find((candidate) => candidate.name === name);
  if (group === undefined) throw new Error(`no group named ${name}`);
  return group;
}

function factsOfGroup(sheet: FactSheet, name: string): readonly Fact[] {
  const { id } = groupOf(sheet, name);
  return sheet.facts.filter((fact) => fact.groupId === id);
}

describe('the fact sheet (unit: fact sheet)', () => {
  let db: QueryDb;
  let summary: WeeklySummary;
  let sheet: FactSheet;
  beforeAll(() => {
    db = openFixtureDb();
    summary = weeklySummaryOf(db, FIXTURE_WEEK);
    sheet = factSheetOf(summary);
  });
  afterAll(() => {
    db.close();
  });

  it("holds the week's own numbers as facts, money in cents, each with the words it is shown in", () => {
    expect(factOf(sheet, 'pay for the week')).toMatchObject({
      value: 45000,
      kind: 'money',
      shown: '$450.00',
      direction: null,
    });
    expect(factOf(sheet, 'pay for each hour online')).toMatchObject({
      value: 1800,
      shown: '$18.00',
    });
    expect(factOf(sheet, 'pay for each hour online without promotions').value).toBe(1600);
    expect(factOf(sheet, 'minutes online with no trip')).toMatchObject({
      value: 300,
      kind: 'count',
      shown: '300 minutes',
    });
    expect(factOf(sheet, 'trips')).toMatchObject({ value: 9, kind: 'count' });
    expect(factOf(sheet, 'pay for each hour on a trip').value).toBe(2400);
  });

  it('a week landed with no online minutes carries no hourly online fact, says so in a note, and owes "made" its pay alone', () => {
    const db = openFixtureDb(undefined, [FIXTURE_WEEK]);
    try {
      const sheet = factSheetOf(weeklySummaryOf(db, FIXTURE_WEEK));
      const said = sheet.facts.map((fact) => fact.says);

      expect(said.filter((says) => /online/.test(says))).toStrictEqual([
        'pay for each hour online in a usual week',
        'minutes online with no trip in a usual week',
      ]);
      expect(sheet.notes).toContain(NO_ONLINE_MINUTES_NOTE);
      expect(sheet.made.map((fact) => fact.says)).toStrictEqual([
        'pay for the week',
        'how far pay for the week is from a usual week',
      ]);
      expect(sheet.standouts.every((fact) => fact.groupId !== null)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('gives every fact its own id', () => {
    const ids = sheet.facts.map((fact) => fact.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^f\d+$/.test(id))).toBe(true);
  });

  it('works out the trend gaps, each with its direction as a word, so the model does no arithmetic', () => {
    expect(factOf(sheet, 'pay in a usual week').value).toBe(50000);
    expect(factOf(sheet, 'how far pay for the week is from a usual week')).toMatchObject({
      value: 10,
      kind: 'percent',
      shown: '10%',
      direction: 'down',
    });
    expect(factOf(sheet, 'how far pay for each hour online is from usual')).toMatchObject({
      value: 10,
      direction: 'down',
    });
  });

  it('judges the minutes online with no trip in minutes: an hour or more off usual stands out (his N3), with the two figures it compares', () => {
    expect(
      factOf(sheet, 'how far the minutes online with no trip are from a usual week'),
    ).toMatchObject({
      value: 200,
      kind: 'count',
      shown: '200 minutes',
      direction: 'up',
      standsOut: true,
      basis: [
        factOf(sheet, 'minutes online with no trip').id,
        factOf(sheet, 'minutes online with no trip in a usual week').id,
      ],
    });
    // Code picks what is said to have stood out, and marks it for the model.
    expect(sheet.standouts.map((fact) => fact.says)).toStrictEqual([
      'how far the minutes online with no trip are from a usual week',
    ]);
    expect(sheetTextOf(sheet)).toContain(
      '200 minutes, direction up [STOOD OUT: say it in "standout"]',
    );
  });

  it("a group's usual is his record before the week, not the record the week is part of (G1)", () => {
    expect(
      factOf(sheet, 'pay for each hour on a trip, usual before this week', 'EATS Delivery').value,
    ).toBe(2560);
    expect(
      factOf(sheet, 'pay for each hour on a trip, on your record', 'EATS Delivery').value,
    ).toBeCloseTo(2470.59, 2);
    const gap = factOf(sheet, 'how far this week is from its usual', 'EATS Delivery');
    expect(gap.value).toBeCloseTo(8.48, 2);
    expect(gap).toMatchObject({
      kind: 'percent',
      shown: '8%',
      direction: 'down',
      standsOut: false,
    });
  });

  it('a group of 5 or fewer trips has its trips and no rate, in the week and on the record', () => {
    // Courier: thick on the record, 2 trips in the week.
    expect(factsOfGroup(sheet, 'Courier').map((fact) => fact.says)).toStrictEqual([
      'pay for each hour on a trip, on your record',
      'pay for each hour on a trip before tips, on your record',
      'dollars on your record',
      'trips on your record',
      'trips this week',
      'dollars this week',
      // New to the ranking this week, so it carries its place.
      'place on your record now',
    ]);
    // Order and pay: 3 trips on the record.
    expect(
      factsOfGroup(sheet, 'Order and pay').map((fact) => [fact.says, fact.kind]),
    ).toStrictEqual([['trips on your record', 'count']]);
    expect(groupOf(sheet, 'Order and pay').status).toBe('too few trips');
  });

  it('says a group as a sentence does: the brackets left off, a whole borough as "all of Brooklyn" (his round 8)', () => {
    expect(groupOf(sheet, 'NYC (borough unknown)')).toMatchObject({
      status: 'reported, never recommend',
      saidAs: 'NYC',
    });
    expect(groupOf(sheet, 'lunch (11-13)').saidAs).toBe('lunch');
    expect(groupOf(sheet, 'Astoria (neighborhood)').saidAs).toBe('Astoria');
    expect(groupOf(sheet, 'Brooklyn (borough-wide: the whole borough as one zone)').saidAs).toBe(
      'all of Brooklyn',
    );
  });

  it('picks a group 15% or more from its usual as standing out (his N2), and keeps one that held up (his N4): code decides both', () => {
    const [first, ...rest] = summary.types.ranked;
    if (first === undefined) throw new Error('the fixture ranks trip types');
    const figures = (cents: number): RankedGroup['record'] => ({
      trips: 10,
      perHrOnTripCents: cents,
      perHrOnTripNoTipCents: cents,
      totalCents: 10000,
    });
    const strong: RankedGroup = { ...first, before: figures(2000), week: figures(2400) };

    const altered = factSheetOf({
      ...summary,
      types: { ...summary.types, ranked: [strong, ...rest] },
    });

    const name = strong.name ?? '';
    expect(factOf(altered, 'how far this week is from its usual', name)).toMatchObject({
      value: 20,
      direction: 'up',
      standsOut: true,
    });
    // The group gap first, then the minutes with no trip.
    expect(altered.standouts.map((fact) => fact.says)).toStrictEqual([
      'how far this week is from its usual',
      'how far the minutes online with no trip are from a usual week',
    ]);
    expect(altered.keep.map((group) => group.name)).toStrictEqual([name]);
    // The fixture week itself: no group at or above its usual, so no keep list.
    expect(sheet.keep).toStrictEqual([]);
  });

  it('picks at most three things that stood out: the groups furthest from their usual, biggest first, the minutes with no trip kept', () => {
    const figures = (cents: number): RankedGroup['record'] => ({
      trips: 10,
      perHrOnTripCents: cents,
      perHrOnTripNoTipCents: cents,
      totalCents: 10000,
    });
    // Three trip types 20%, 50% and 30% over a usual $20.00.
    const moved = summary.types.ranked.map((group, index): RankedGroup => ({
      ...group,
      before: figures(2000),
      week: figures([2400, 3000, 2600][index] ?? 2000),
    }));

    const altered = factSheetOf({ ...summary, types: { ...summary.types, ranked: moved } });

    expect(altered.standouts.map((fact) => [fact.shown, fact.groupId === null])).toStrictEqual([
      ['50%', false],
      ['30%', false],
      ['200 minutes', true],
    ]);
  });

  it('a week of 3 or fewer days and a first week are said as notes, with no trend figure', () => {
    const first = factSheetOf(weeklySummaryOf(db, '2026-03-02'));

    expect(first.notes).toContain(
      'No trend: this is the first week in your record, so there is nothing to hold it against.',
    );
    expect(first.facts.some((fact) => fact.says.includes('usual week'))).toBe(false);
    const thinWeek = factSheetOf({ ...summary, numbers: { ...summary.numbers, daysWorked: 3 } });
    expect(thinWeek.notes).toContain(
      'Only 3 days worked: the money is exact, the hourly rate is too thin to read as a pattern.',
    );
  });

  it('a group thick this week with 5 or fewer trips before it has its week rate and no usual to hold it to', () => {
    // Astoria: 4 trips before the week, 6 in it.
    expect(factsOfGroup(sheet, 'Astoria (neighborhood)').map((fact) => fact.says)).toStrictEqual([
      'pay for each hour on a trip, on your record',
      'dollars on your record',
      'trips on your record',
      'pay for each hour on a trip, this week',
      'dollars this week',
      'trips this week',
    ]);
    expect(groupOf(sheet, 'Astoria (neighborhood)').isKept).toBe(false);
  });

  it('a group under its usual is not kept; one within a rounding of it reads level and is kept, either side', () => {
    // EATS Delivery: 8% under its usual in the fixture.
    expect(groupOf(sheet, 'EATS Delivery').isKept).toBe(false);
    const [first, ...rest] = summary.types.ranked;
    if (first === undefined) throw new Error('the fixture ranks trip types');
    const figures = (cents: number): RankedGroup['record'] => ({
      trips: 10,
      perHrOnTripCents: cents,
      perHrOnTripNoTipCents: cents,
      totalCents: 10000,
    });
    const name = first.name ?? '';

    for (const weekCents of [1995, 2005]) {
      const group: RankedGroup = { ...first, before: figures(2000), week: figures(weekCents) };
      const altered = factSheetOf({
        ...summary,
        types: { ...summary.types, ranked: [group, ...rest] },
      });

      expect(factOf(altered, 'how far this week is from its usual', name).direction).toBe('level');
      expect(groupOf(altered, name).isKept).toBe(true);
    }
  });

  it('a lone thick group is not ranked: there is nothing to rank it against, and the sheet says so', () => {
    const [only] = summary.types.ranked;
    if (only === undefined) throw new Error('the fixture ranks trip types');

    const altered = factSheetOf({ ...summary, types: { ...summary.types, ranked: [only] } });

    const group = groupOf(altered, only.name ?? '');
    expect(group).toMatchObject({ status: 'no ranking', rank: null });
    expect(sheetTextOf(altered)).toContain(`${group.id} ${group.name} [no ranking`);
    expect(altered.notes).toContain(
      'No ranking of trip types: fewer than two have more than 5 trips.',
    );
  });

  it('names the first five of the groups it only reports and counts the rest', () => {
    const [thin] = summary.zones.thin;
    if (thin === undefined) throw new Error('the fixture has a thin zone');
    const more = Array.from({ length: 7 }, (_, index) => ({
      ...thin,
      name: `Zone ${String(index + 1)}`,
      record: { ...thin.record, trips: 2 },
    }));

    const altered = factSheetOf({ ...summary, zones: { ...summary.zones, thin: more } });

    expect(altered.groups.filter((group) => group.name.startsWith('Zone '))).toHaveLength(5);
    expect(altered.notes).toContain('And 2 more zones (too few trips), 4 trips between them.');
  });

  it('a week with fewer than 3 worked weeks before it has no trend, and the note says how many there are', () => {
    const second = factSheetOf(weeklySummaryOf(db, '2026-03-09'));

    expect(second.notes).toContain('No trend: only 1 worked week before this one, and it takes 3.');
    expect(second.facts.some((fact) => fact.says.includes('usual week'))).toBe(false);
  });

  it('says one hour as one hour', () => {
    const altered = factSheetOf({ ...summary, numbers: { ...summary.numbers, onlineMin: 60 } });

    expect(factOf(altered, 'hours online').shown).toBe('1 hour');
  });

  // His notes on PR 15 (2026-11-22): each answer should carry this week's
  // own picture beside the all-time one, and the two rates behind a percent.

  it('a group with trips this week carries what it made this week in dollars, thick or thin (his note 2)', () => {
    expect(factOf(sheet, 'dollars this week', 'Astoria (neighborhood)')).toMatchObject({
      value: 7200,
      kind: 'money',
      shown: '$72.00',
    });
    expect(factOf(sheet, 'dollars this week', 'Hollis (neighborhood)').value).toBe(1800);
    // A ranked group with no trip this week says so as a figure: 0 trips.
    expect(
      factsOfGroup(sheet, 'Brooklyn (borough-wide: the whole borough as one zone)')
        .filter((fact) => fact.says.includes('this week'))
        .map((fact) => [fact.says, fact.shown]),
    ).toStrictEqual([['trips this week', '0 trips']]);
  });

  it('carries the leader of each ranking over his record: its rate, the trips it rests on, and what this week held for it (his rounds 3 and 8)', () => {
    const { zone, type, band } = sheet.record;
    const lineOf = (picture: typeof zone): unknown =>
      picture.leader && [
        picture.leader.group.name,
        picture.leader.rate.shown,
        picture.leader.trips.shown,
        picture.leader.week.says,
        picture.leader.week.shown,
      ];

    // Astoria: 6 trips this week, so a rate. Courier and morning: 2 trips, so the trips.
    expect(lineOf(zone)).toStrictEqual([
      'Astoria (neighborhood)',
      '$30.00',
      '8 trips',
      'pay for each hour on a trip, this week',
      '$24.00',
    ]);
    expect(lineOf(type)).toStrictEqual([
      'Courier',
      '$27.00',
      '6 trips',
      'trips this week',
      '2 trips',
    ]);
    expect(lineOf(band)).toStrictEqual([
      'morning (4-10)',
      '$27.00',
      '6 trips',
      'trips this week',
      '2 trips',
    ]);

    const [first, ...rest] = summary.zones.ranked;
    if (first === undefined) throw new Error('the fixture ranks zones');
    const none = factSheetOf({
      ...summary,
      zones: { ...summary.zones, ranked: [{ ...first, week: null }, ...rest] },
    });
    expect(none.record.zone.leader?.week).toMatchObject({
      says: 'trips this week',
      value: 0,
      shown: '0 trips',
    });
    // One thick group is no ranking, so there is no leader: the lone group is the subject.
    const lone = factSheetOf({ ...summary, types: { ...summary.types, ranked: [first] } });
    expect(lone.record.type).toMatchObject({ leader: null, changes: null });
    expect(lone.record.type.subjects.map((group) => group.name)).toStrictEqual([
      'Astoria (neighborhood)',
    ]);
  });

  it('carries what the week changed at the top of each ranking, the places as facts of the groups that moved and of no other', () => {
    const movesOf = (picture: (typeof sheet.record)['zone']): unknown =>
      picture.changes?.map((move) => [move.group.name, move.before?.shown ?? null, move.now.shown]);

    // Types before the week: EATS Delivery, Shop and pay. Courier had 4 trips then.
    expect(movesOf(sheet.record.type)).toStrictEqual([
      ['EATS Delivery', '1st', '2nd'],
      ['Courier', null, '1st'],
    ]);
    expect(sheet.record.type.subjects.map((group) => group.name)).toStrictEqual([
      'Courier',
      'EATS Delivery',
    ]);
    expect(factOf(sheet, 'place on your record now', 'EATS Delivery')).toMatchObject({
      value: 2,
      kind: 'count',
      unit: 'place',
      shown: '2nd',
    });
    expect(factsOfGroup(sheet, 'Shop and pay').some((fact) => fact.says.startsWith('place'))).toBe(
      false,
    );
    expect(sheet.notes).toContain(
      'Changed at the top of this ranking this week: EATS Delivery (was 1st, now 2nd); Courier (new to the ranking, now 1st).',
    );
    // Zones: only Brooklyn had more than 5 trips before the week, so nothing to hold it against.
    expect(sheet.record.zone.changes).toBeNull();
    expect(sheet.notes).toContain(
      'No ranking before this week to hold this one against: say nothing of change.',
    );
  });

  it('holds what "How much did I make?" owes: the pay and the pay for each hour online, each with its gap from a usual week when there is one (his call 4)', () => {
    expect(sheet.made.map((fact) => fact.says)).toStrictEqual([
      'pay for the week',
      'how far pay for the week is from a usual week',
      'pay for each hour online',
      'how far pay for each hour online is from usual',
    ]);
    const first = factSheetOf(weeklySummaryOf(db, '2026-03-02'));
    expect(first.made.map((fact) => fact.says)).toStrictEqual([
      'pay for the week',
      'pay for each hour online',
    ]);
    expect(first.weeksOnRecord).toBe(1);
    expect(sheet.weeksOnRecord).toBe(5);
  });

  it('a percent gap names the two figures it compares, so an answer can be held to printing them (his note 4)', () => {
    const gap = factOf(sheet, 'how far this week is from its usual', 'EATS Delivery');
    const payGap = factOf(sheet, 'how far pay for the week is from a usual week');

    expect(gap.basis).toStrictEqual([
      factOf(sheet, 'pay for each hour on a trip, this week', 'EATS Delivery').id,
      factOf(sheet, 'pay for each hour on a trip, usual before this week', 'EATS Delivery').id,
    ]);
    expect(payGap.basis).toStrictEqual([
      factOf(sheet, 'pay for the week').id,
      factOf(sheet, 'pay in a usual week').id,
    ]);
    expect(factOf(sheet, 'pay for the week').basis).toStrictEqual([]);
  });

  it('prints the sheet for the model: an id before every fact, the direction beside a gap, no rate for a thin group', () => {
    const text = sheetTextOf(sheet);
    const payGap = factOf(sheet, 'how far pay for the week is from a usual week');
    const orderAndPay = groupOf(sheet, 'Order and pay');

    expect(text).toContain(
      `${payGap.id} how far pay for the week is from a usual week: 10%, direction down`,
    );
    expect(text).toContain(`${orderAndPay.id} Order and pay [too few trips]`);
    const lines = text.split('\n');
    const start = lines.findIndex((line) => line.startsWith(`${orderAndPay.id} `));
    expect(lines[start + 1]).toMatch(/^ {2}f\d+ trips on your record: 3 trips$/);
    expect(lines[start + 2]).not.toMatch(/^ {2}f\d+ /);
  });
});
