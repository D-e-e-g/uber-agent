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
export const RECORD_TRIPS = 'trips on your record';
export const WEEK_RATE = 'pay for each hour on a trip, this week';
export const WEEK_DOLLARS = 'dollars this week';
export const WEEK_TRIPS = 'trips this week';
export const PLACE_BEFORE = 'place on your record before this week';
export const PLACE_NOW = 'place on your record now';
export const PAY_GAP = 'how far pay for the week is from a usual week';
export const PER_HOUR_GAP = 'how far pay for each hour online is from usual';
export const NO_TRIP_GAP = 'how far the minutes online with no trip are from a usual week';
export const NO_TRIP_MINUTES = 'minutes online with no trip';
export const USUAL_NO_TRIP_MINUTES = 'minutes online with no trip in a usual week';

/** The lines the valid reply prints, as the command shows them. */
export const VALID_TEXTS = {
  made: 'You made $450.00 this week, 10% under a usual $500.00. That is $18.00 for each hour online against a usual $20.00, 10% under.',
  standout: 'You sat 300 minutes online with no trip against a usual 100, 200 minutes more.',
  where:
    'Astoria leads your record at $30.00 an hour on a trip over 8 trips, and paid $24.00 this week.',
  types:
    'Courier leads your record at $27.00 an hour on a trip over 6 trips, 2 of them this week. It is new to the ranking, and EATS Delivery fell from 1st to 2nd.',
  time: 'Mornings lead your record at $27.00 an hour on a trip over 6 trips, with only two trips this week. Morning is new to the ranking, and lunch fell from 1st to 2nd.',
} as const;

export function validBriefInput(sheet: FactSheet): BriefInput {
  const id = (says: string, groupName?: string): string => factIdOf(sheet, says, groupName);
  return {
    answers: [
      {
        item: 'made',
        text: VALID_TEXTS.made,
        facts: [
          id('pay for the week'),
          id(PAY_GAP),
          id('pay in a usual week'),
          id('pay for each hour online'),
          id('pay for each hour online in a usual week'),
          id(PER_HOUR_GAP),
        ],
        directions: [
          { fact: id(PAY_GAP), direction: 'down' },
          { fact: id(PER_HOUR_GAP), direction: 'down' },
        ],
      },
      {
        item: 'standout',
        text: VALID_TEXTS.standout,
        facts: [id(NO_TRIP_GAP), id(NO_TRIP_MINUTES), id(USUAL_NO_TRIP_MINUTES)],
        directions: [{ fact: id(NO_TRIP_GAP), direction: 'up' }],
      },
      {
        item: 'where',
        text: VALID_TEXTS.where,
        facts: [
          id(RECORD_RATE, 'Astoria (neighborhood)'),
          id(RECORD_TRIPS, 'Astoria (neighborhood)'),
          id(WEEK_RATE, 'Astoria (neighborhood)'),
        ],
        directions: [],
      },
      {
        item: 'types',
        text: VALID_TEXTS.types,
        facts: [
          id(RECORD_RATE, 'Courier'),
          id(RECORD_TRIPS, 'Courier'),
          id(WEEK_TRIPS, 'Courier'),
          id(PLACE_BEFORE, 'EATS Delivery'),
          id(PLACE_NOW, 'EATS Delivery'),
        ],
        directions: [],
      },
      {
        item: 'time',
        text: VALID_TEXTS.time,
        facts: [
          id(RECORD_RATE, 'morning (4-10)'),
          id(RECORD_TRIPS, 'morning (4-10)'),
          id(WEEK_TRIPS, 'morning (4-10)'),
          id(PLACE_BEFORE, 'lunch (11-13)'),
          id(PLACE_NOW, 'lunch (11-13)'),
        ],
        directions: [],
      },
    ],
  };
}
