import type { BriefInput } from '../../src/summary/brief.js';
import type { FactSheet } from '../../src/summary/factSheet.js';

// A reply of the model that passes every check on the fixture week's sheet
// (weeksFixture.ts, the week of 2026-04-06), for the tests of the checks,
// the writing loop and the command.

export function groupIdOf(sheet: FactSheet, name: string): string {
  const group = sheet.groups.find((candidate) => candidate.name === name);
  if (group === undefined) throw new Error(`no group ${name}`);
  return group.id;
}

export function factIdOf(sheet: FactSheet, says: string, groupName?: string): string {
  const group = groupName === undefined ? null : groupIdOf(sheet, groupName);
  const fact = sheet.facts.find(
    (candidate) => candidate.says === says && candidate.groupId === group,
  );
  if (fact === undefined) throw new Error(`no fact ${says}`);
  return fact.id;
}

export const RECORD_RATE = 'pay for each hour on a trip, on your record';
export const WEEK_DOLLARS = 'dollars this week';
export const WEEK_TRIPS = 'trips this week';
export const PAY_GAP = 'how far pay for the week is from a usual week';

export function validBriefInput(sheet: FactSheet): BriefInput {
  return {
    answers: [
      {
        item: 'made',
        text: 'You made $450.00 this week, $18.00 for each hour online.',
        facts: [factIdOf(sheet, 'pay for the week'), factIdOf(sheet, 'pay for each hour online')],
        directions: [],
      },
      {
        item: 'trending',
        text: 'Pay is down 10% on a usual week: $450.00 against $500.00.',
        facts: [
          factIdOf(sheet, PAY_GAP),
          factIdOf(sheet, 'pay for the week'),
          factIdOf(sheet, 'pay in a usual week'),
        ],
        directions: [{ fact: factIdOf(sheet, PAY_GAP), direction: 'down' }],
      },
      {
        item: 'where',
        text: 'Astoria leads your record at $30.00 an hour on a trip, and made you the most this week: $72.00.',
        facts: [
          factIdOf(sheet, RECORD_RATE, 'Astoria (neighborhood)'),
          factIdOf(sheet, WEEK_DOLLARS, 'Astoria (neighborhood)'),
        ],
        directions: [],
      },
      {
        item: 'types',
        text: 'Courier ranks highest at $27.00 an hour on a trip, with 2 trips this week. This week the most came from EATS Delivery: $82.00.',
        facts: [
          factIdOf(sheet, RECORD_RATE, 'Courier'),
          factIdOf(sheet, WEEK_TRIPS, 'Courier'),
          factIdOf(sheet, WEEK_DOLLARS, 'EATS Delivery'),
        ],
        directions: [],
      },
      {
        item: 'time',
        text: 'Mornings rank highest at $27.00 an hour on a trip, with only two trips this week. This week the most came from lunch: $82.00.',
        facts: [
          factIdOf(sheet, RECORD_RATE, 'morning (4-10)'),
          factIdOf(sheet, WEEK_TRIPS, 'morning (4-10)'),
          factIdOf(sheet, WEEK_DOLLARS, 'lunch (11-13)'),
        ],
        directions: [],
      },
      {
        item: 'standout',
        text: 'The time online with no trip stands out: 300 minutes. Keep taking EATS Delivery trips.',
        facts: [factIdOf(sheet, 'minutes online with no trip')],
        directions: [],
      },
    ],
    keep: [groupIdOf(sheet, 'EATS Delivery')],
  };
}
