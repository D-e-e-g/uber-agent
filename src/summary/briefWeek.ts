import { stripControlCharacters } from '../agent/protocol.js';
import { isPrinted, type AnswerText, type Printed } from './briefNumbers.js';
import type { Fact, FactSheet, SheetGroup, WeekFigure, WeekPicture } from './factSheet.js';
import { namesSaidIn } from './groupNames.js';
import type { RankingDimension } from './rankings.js';

// The checks of a plain summary (brief.ts) that hold a figure to its group
// and the week to its own picture: a figure is said of its own group by
// name, the where, type and time answers say what the week alone held, and
// an answer that names the record's leader says what this week held for it.

/** The groups the answer's text says by name. */
export function groupsNamedIn(answer: AnswerText, sheet: FactSheet): readonly SheetGroup[] {
  const said = namesSaidIn(
    stripControlCharacters(answer.text),
    sheet.groups.map((group) => group.saidAs),
  );
  return sheet.groups.filter((group) => said.includes(group.saidAs));
}

/** His test plan of 2026-11-22: "a wrong neighborhood is a wrong fact". A
 * figure of a group must be said of that group: an answer that cites a
 * group's fact names the group. */
export function nameProblems(
  answer: AnswerText,
  cited: readonly Fact[],
  named: readonly SheetGroup[],
  sheet: FactSheet,
): string[] {
  return sheet.groups
    .filter((group) => !named.includes(group))
    .flatMap((group) => {
      const fact = cited.find((candidate) => candidate.groupId === group.id);
      return fact === undefined
        ? []
        : [
            `"${answer.item}" cites ${fact.id}, a figure of ${group.id} (${group.name}), without naming it: say a figure of the group it belongs to, by the name the sheet gives it`,
          ];
    });
}

/** What an answer says, as the week checks read it. */
export interface AnswerReading {
  /** The facts it cites. */
  readonly cited: readonly Fact[];
  /** The numbers its text prints. */
  readonly printed: readonly Printed[];
  /** The groups its text names. */
  readonly named: readonly SheetGroup[];
}

/** The answers that are about one dimension, and so owe this week's own
 * picture of it. */
const ITEM_DIMENSION: Readonly<Record<string, RankingDimension | undefined>> = {
  where: 'zone',
  types: 'type',
  time: 'band',
};

/** A week with no trip may be said in words: "no trips there this week",
 * "didn't take a trip", "it had none". A "no" that is not about trips ("no
 * ranking this week") is not it: the word "trip" must follow in the same
 * sentence. */
const SAYS_NONE_PATTERN = new RegExp(
  [
    String.raw`(?<![\p{L}\p{M}])(?:none|nothing)(?![\p{L}\p{M}])`,
    String.raw`(?:(?<![\p{L}\p{M}])(?:no|zero|not|never|without)(?![\p{L}\p{M}])|n['\u2019]t)[^.!?]*?(?<![\p{L}\p{M}])trips?(?![\p{L}\p{M}])`,
  ].join('|'),
  'iu',
);

/** His note of round 3 on PR 15 ("the record is this, but this week
 * actually there was only three trips of it"): an answer that names the
 * record's leader says what this week held for it, the one figure the sheet
 * carries for that (factSheet.ts weekPicture). A leader with a rate this
 * week that is also where the week's most dollars came from owes nothing
 * more: the answer already says what it made. */
function leaderProblems(
  answer: AnswerText,
  { cited, printed, named }: AnswerReading,
  { leader, mostDollars }: WeekPicture,
): string[] {
  if (leader === null || !named.includes(leader.group)) return [];
  const { group, fact } = leader;
  if (fact.kind === 'money' && group === mostDollars?.group) return [];
  const hadNone = fact.kind === 'count' && fact.value === 0;
  const isSaid =
    cited.includes(fact) &&
    (isPrinted(fact, printed) ||
      (hadNone && SAYS_NONE_PATTERN.test(stripControlCharacters(answer.text))));
  if (isSaid) return [];
  const ask = hadNone ? 'say it had no trips this week and cite' : 'print and cite';
  return [
    `"${answer.item}" names the record's leader ${group.id} (${group.name}) without what this week held for it: ${ask} ${fact.id} (${fact.shown})`,
  ];
}

/** His notes 2 and 3 on PR 15, as checks on every summary: the where, type
 * and time answers each say where the most dollars came from this week and
 * what it made, and which group ranked highest this week with its rate,
 * whenever the sheet has them. */
export function weekPictureProblems(
  answer: AnswerText,
  reading: AnswerReading,
  sheet: FactSheet,
): string[] {
  const dimension = ITEM_DIMENSION[answer.item];
  if (dimension === undefined) return [];
  const picture = sheet.weekPicture[dimension];
  const { mostDollars, top } = picture;
  const { cited, printed, named } = reading;
  const isSaid = (figure: WeekFigure): boolean =>
    named.includes(figure.group) && cited.includes(figure.fact) && isPrinted(figure.fact, printed);
  const ask = (figure: WeekFigure, what: string): string =>
    `name ${figure.group.id} (${figure.group.name}) and print ${what}, ${figure.fact.id} (${figure.fact.shown})`;
  return [
    ...leaderProblems(answer, reading, picture),
    ...(mostDollars === null || isSaid(mostDollars)
      ? []
      : [
          `"${answer.item}" leaves out where the most dollars came from this week: ${ask(mostDollars, 'what it made')}`,
        ]),
    ...(top === null || isSaid(top)
      ? []
      : [
          `"${answer.item}" leaves out which ranked highest this week: ${ask(top, 'its rate this week')}`,
        ]),
  ];
}
