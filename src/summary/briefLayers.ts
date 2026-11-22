import { stripControlCharacters } from '../agent/protocol.js';
import { isPrinted, type AnswerText, type Printed } from './briefNumbers.js';
import type {
  Fact,
  FactSheet,
  LeaderLine,
  PlaceMove,
  RecordPicture,
  SheetGroup,
} from './factSheet.js';
import { namesSaidIn } from './groupNames.js';
import type { RankingDimension } from './rankings.js';

// The checks of a plain summary (brief.ts) that hold each answer to its
// subject (his choices of 2026-11-22: a narrow week, and his record
// updated with it; code picks what is said, the model words it):
// - a figure is said of its own group by name;
// - "made" says the week's pay and its pay for each hour online, each
//   against a usual week, and speaks of no group;
// - "standout" says what code picked as standing out, all of it and
//   nothing else;
// - "where", "types" and "time" name the leader of his record with its
//   rate, the trips it rests on and what this week held for it, say each
//   change the week made at the top of the ranking, and nothing else.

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
            `"${answer.item}" cites ${fact.id}, a figure of ${group.id}, without naming it: say "${group.saidAs}"`,
          ];
    });
}

/** What an answer says, as these checks read it. */
export interface AnswerReading {
  /** The facts it cites. */
  readonly cited: readonly Fact[];
  /** The numbers its text prints. */
  readonly printed: readonly Printed[];
  /** The groups its text names. */
  readonly named: readonly SheetGroup[];
}

/** A group an answer names that is not one it is about: a line with no
 * figure in it ("Shop and pay was your best type this week") is still a
 * line he chose to drop. A group whose fact the answer cites is already
 * refused for that. */
function strayNameProblems(
  answer: AnswerText,
  { cited, named }: AnswerReading,
  about: { readonly groups: readonly SheetGroup[]; readonly within: readonly RankingDimension[] },
  why: string,
): string[] {
  return named
    .filter((group) => about.within.includes(group.dimension) && !about.groups.includes(group))
    .filter((group) => !cited.some((fact) => fact.groupId === group.id))
    .map((group) => `"${answer.item}" speaks of ${group.id} ("${group.saidAs}")${why}`);
}

/** Whether the answer cites the fact and prints its value. A gap the
 * sheet calls level has no size worth printing: cited is enough. */
function isSaid(fact: Fact, { cited, printed }: AnswerReading): boolean {
  return cited.includes(fact) && (fact.direction === 'level' || isPrinted(fact, printed));
}

/** "How much did I make?" (his call 4 of 2026-11-22: what is trending is
 * folded into it): the week as a whole, held against a usual week. */
function madeProblems(answer: AnswerText, reading: AnswerReading, sheet: FactSheet): string[] {
  const groupOf = (fact: Fact): SheetGroup | undefined =>
    sheet.groups.find((group) => group.id === fact.groupId);
  return [
    ...reading.cited.flatMap((fact) => {
      const group = groupOf(fact);
      return group === undefined
        ? []
        : [
            `"${answer.item}" cites ${fact.id}, a figure of ${group.id} ("${group.saidAs}"): this answer is about the week as a whole, leave groups out`,
          ];
    }),
    // A time of day is also an ordinary word ("a late start"): only a zone
    // or a trip type is read as a group here.
    ...strayNameProblems(
      answer,
      reading,
      { groups: [], within: ['zone', 'type'] },
      ': this answer is about the week as a whole, leave groups out',
    ),
    ...sheet.made
      .filter((fact) => !isSaid(fact, reading))
      .map(
        (fact) =>
          `"${answer.item}" leaves out ${fact.id} (${fact.says}: ${fact.shown}): print and cite it`,
      ),
  ];
}

/** "What stood out?" (his pick of 2026-11-22: code picks, so three runs
 * of a week say the same things): every fact code picked, and beside them
 * only the two figures a pick compares and the other figures of its
 * group. */
function standoutProblems(answer: AnswerText, reading: AnswerReading, sheet: FactSheet): string[] {
  const picks = sheet.standouts;
  const belongs = (fact: Fact): boolean =>
    picks.some(
      (pick) =>
        pick === fact ||
        pick.basis.includes(fact.id) ||
        (pick.groupId !== null && pick.groupId === fact.groupId),
    );
  return [
    ...reading.cited
      .filter((fact) => !belongs(fact))
      .map(
        (fact) =>
          `"${answer.item}" cites ${fact.id}, which is neither something that stood out this week nor a figure of its group: leave it out`,
      ),
    ...strayNameProblems(
      answer,
      reading,
      {
        groups: sheet.groups.filter((group) => picks.some((pick) => pick.groupId === group.id)),
        within: ['zone', 'type', 'band'],
      },
      ', which did not stand out this week: leave it out',
    ),
    ...picks
      .filter((pick) => !isSaid(pick, reading))
      .map(
        (pick) =>
          `"${answer.item}" leaves out ${pick.id} (${pick.says}: ${pick.shown}), which stood out this week: print and cite it`,
      ),
  ];
}

const LETTER = String.raw`[\p{L}\p{M}]`;
/** How many words may stand between "no" and "trips": "no Courier Saver
 * trips", "didn't take a single trip". */
const MAX_WORDS_TO_TRIPS = 4;

/** A week with no trip may be said in words: "no trips there this week",
 * "didn't take a trip", "it had none". A "no" that is not about trips ("no
 * change at the top", "no ranking this week") is not it: the word "trip"
 * must follow within a few words, with no comma between. */
const SAYS_NONE_PATTERN = new RegExp(
  [
    String.raw`(?<!${LETTER})none(?!${LETTER})`,
    String.raw`(?:(?<!${LETTER})(?:no|zero|not|never|without)(?!${LETTER})|n['\u2019]t)(?:\s+(?:${LETTER}|['\u2019-])+){0,${String(MAX_WORDS_TO_TRIPS)}}\s+trips?(?!${LETTER})`,
  ].join('|'),
  'iu',
);

/** The leader of his record (his rounds 3 and 8 of 2026-11-22): named,
 * with its rate, the trips that rate rests on, and what this week held
 * for it ("this week actually there was only three trips of it"). */
function leaderProblems(answer: AnswerText, reading: AnswerReading, leader: LeaderLine): string[] {
  const { group, rate, trips, week } = leader;
  if (!reading.named.includes(group) || !isSaid(rate, reading) || !isSaid(trips, reading)) {
    return [
      `"${answer.item}" leaves out the leader of your record: name ${group.id} as "${group.saidAs}" and print its rate, ${rate.id} (${rate.shown}), and the trips it rests on, ${trips.id} (${trips.shown})`,
    ];
  }
  const hadNone = week.kind === 'count' && week.value === 0;
  const saysNone = hadNone && SAYS_NONE_PATTERN.test(stripControlCharacters(answer.text));
  if (isSaid(week, reading) || (reading.cited.includes(week) && saysNone)) return [];
  const ask = hadNone ? 'say it had no trips this week and cite' : 'print and cite';
  return [
    `"${answer.item}" names the record's leader ${group.id} ("${group.saidAs}") without what this week held for it: ${ask} ${week.id} (${week.shown})`,
  ];
}

/** What the week changed at the top of a ranking: each group it moved,
 * named, with its places. The new leader's own place needs no print: that
 * it leads says it, and a leader new to the ranking has no other place. */
function changeProblems(
  answer: AnswerText,
  reading: AnswerReading,
  { leader, changes }: RecordPicture,
): string[] {
  const isMoveSaid = ({ group, before, now }: PlaceMove): boolean =>
    reading.named.includes(group) &&
    (before === null || isSaid(before, reading)) &&
    (group === leader?.group || isSaid(now, reading));
  return (changes ?? [])
    .filter((move) => !(move.group === leader?.group && move.before === null))
    .filter((move) => !isMoveSaid(move))
    .map(({ group, before, now }) => {
      const places =
        before === null
          ? `now ${now.id} (${now.shown})`
          : `from ${before.id} (${before.shown}) to ${now.id} (${now.shown})`;
      return `"${answer.item}" leaves out a change at the top this week: name ${group.id} as "${group.saidAs}" and print its place, ${places}`;
    });
}

/** A record answer: its ranking's leader and what the week moved, and no
 * other group (his pick: no week "best" or "most dollars" lines). A
 * ranking with no leader has its one group to speak of, or none. */
function recordProblems(
  answer: AnswerText,
  reading: AnswerReading,
  picture: RecordPicture,
  dimension: RankingDimension,
): string[] {
  const isSubject = (fact: Fact): boolean =>
    picture.subjects.some((group) => group.id === fact.groupId);
  const subject =
    picture.leader === null
      ? 'the one group this ranking can rate'
      : 'the leader of this ranking or of a group the week moved';
  const why =
    picture.leader === null
      ? ', which is not the one group this ranking can rate: leave it out'
      : ', which is neither the leader of this ranking nor a group the week moved: leave it out';
  return [
    ...reading.cited
      .filter((fact) => !isSubject(fact))
      .map(
        (fact) =>
          `"${answer.item}" cites ${fact.id}, which is not a figure of ${subject}: leave it out`,
      ),
    ...strayNameProblems(answer, reading, { groups: picture.subjects, within: [dimension] }, why),
    ...(picture.leader === null ? [] : leaderProblems(answer, reading, picture.leader)),
    ...changeProblems(answer, reading, picture),
  ];
}

/** The ranking each record answer is about. */
const RECORD_DIMENSIONS: Readonly<Record<string, RankingDimension | undefined>> = {
  where: 'zone',
  types: 'type',
  time: 'band',
};

/** What an answer owes and may speak of, by which of his items it is. */
export function layerProblems(
  answer: AnswerText,
  reading: AnswerReading,
  sheet: FactSheet,
): string[] {
  if (answer.item === 'made') return madeProblems(answer, reading, sheet);
  if (answer.item === 'standout') return standoutProblems(answer, reading, sheet);
  const dimension = RECORD_DIMENSIONS[answer.item];
  return dimension === undefined
    ? []
    : recordProblems(answer, reading, sheet.record[dimension], dimension);
}
