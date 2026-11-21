import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import {
  factSheetOf,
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

  it('judges the minutes online with no trip in minutes, and hints at an hour or more off usual (his N3)', () => {
    expect(
      factOf(sheet, 'how far the minutes online with no trip are from a usual week'),
    ).toMatchObject({
      value: 200,
      kind: 'count',
      shown: '200 minutes',
      direction: 'up',
      hint: 'an hour or more off your usual: worth a sentence',
    });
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
    expect(gap).toMatchObject({ kind: 'percent', shown: '8%', direction: 'down', hint: null });
  });

  it('a group of 5 or fewer trips has its trips and no rate, in the week and on the record', () => {
    // Courier: thick on the record, 2 trips in the week.
    expect(factsOfGroup(sheet, 'Courier').map((fact) => fact.says)).toStrictEqual([
      'pay for each hour on a trip, on your record',
      'pay for each hour on a trip before tips, on your record',
      'dollars on your record',
      'trips on your record',
      'trips this week',
    ]);
    // Order and pay: 3 trips on the record.
    expect(
      factsOfGroup(sheet, 'Order and pay').map((fact) => [fact.says, fact.kind]),
    ).toStrictEqual([['trips on your record', 'count']]);
    expect(groupOf(sheet, 'Order and pay').status).toBe('too few trips');
  });

  it('only a thick-in-the-week group he can choose may be named to keep doing', () => {
    const canKeep = (name: string): boolean => groupOf(sheet, name).canKeep;

    expect(canKeep('Astoria (neighborhood)')).toBe(true);
    expect(canKeep('Hollis (neighborhood)')).toBe(false);
    expect(canKeep('Brooklyn (borough-wide: the whole borough as one zone)')).toBe(false);
    expect(groupOf(sheet, 'NYC (borough unknown)')).toMatchObject({
      status: 'reported, never recommend',
      canKeep: false,
    });
    expect(canKeep('EATS Delivery')).toBe(true);
  });

  it('hints at a group 15% or more from its usual (his N2) and at one that held up (his N4)', () => {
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
      hint: '15% or more from its usual: worth pointing out',
    });
    expect(groupOf(altered, name).hint).toBe(
      'held up this week (at or above its usual): a candidate for keep doing',
    );
  });

  it('says so when the best-paying group on his record had no trips that week (his N4)', () => {
    const [first, ...rest] = summary.zones.ranked;
    if (first === undefined) throw new Error('the fixture ranks zones');

    const altered = factSheetOf({
      ...summary,
      zones: { ...summary.zones, ranked: [{ ...first, week: null }, ...rest] },
    });

    expect(altered.notes).toContain(
      'Your best-paying zone on your record, Astoria (neighborhood), had no trips this week.',
    );
    expect(sheet.notes.some((note) => note.includes('best-paying zone'))).toBe(false);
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
      'trips this week',
    ]);
    expect(groupOf(sheet, 'Astoria (neighborhood)').hint).toBeNull();
  });

  it('a group under its usual carries no held-up hint; one within a rounding of it reads level and held up, either side', () => {
    // EATS Delivery: 8% under its usual in the fixture.
    expect(groupOf(sheet, 'EATS Delivery').hint).toBeNull();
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
      expect(groupOf(altered, name).hint).toBe(
        'held up this week (at or above its usual): a candidate for keep doing',
      );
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

  it('prints the sheet for the model: an id before every fact, the direction and the hint beside a gap, no rate for a thin group', () => {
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
