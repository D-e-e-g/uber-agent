import { changeOf } from './change.js';
import type { Fact, SheetGroup } from './factSheet.js';
import { counted, money, ordinal } from './words.js';

// The entries of a fact sheet before their ids (factSheet.ts): the facts
// and groups as the week, the trend and the rankings draft them, numbered
// once the whole sheet is laid out.

/** His N2: a group this far from its own usual is worth pointing out. */
export const STANDS_OUT_PERCENT = 15;

/** A fact before its id. `basisSays` names a gap's two figures by their
 * words, among the facts of the same group (or of the week). */
export type FactDraft = Omit<Fact, 'id' | 'groupId' | 'basis'> & {
  readonly basisSays: readonly string[];
};
export type GroupDraft = Omit<SheetGroup, 'id'>;
export type Draft =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'note'; readonly text: string }
  | { readonly kind: 'fact'; readonly fact: FactDraft }
  | { readonly kind: 'group'; readonly group: GroupDraft; readonly facts: readonly FactDraft[] };

export function moneyFact(says: string, cents: number): FactDraft {
  return {
    says,
    value: cents,
    kind: 'money',
    shown: money(cents),
    direction: null,
    standsOut: false,
    basisSays: [],
    unit: null,
  };
}

/** A rate that may be missing (no time to divide by): its fact, or none. */
export function rateFacts(says: string, cents: number | null): FactDraft[] {
  return cents === null ? [] : [moneyFact(says, cents)];
}

export function countFact(says: string, value: number, singular: string): FactDraft {
  return {
    says,
    value,
    kind: 'count',
    shown: counted(value, singular),
    direction: null,
    standsOut: false,
    basisSays: [],
    unit: singular,
  };
}

/** What a place in a ranking is counted in. */
export const PLACE_UNIT = 'place';

/** A place in a ranking, shown as he reads it ("4th"). */
export function placeFact(says: string, place: number): FactDraft {
  return { ...countFact(says, place, PLACE_UNIT), shown: ordinal(place) };
}

/** What a percent gap is worked out from and marked with. */
export interface GapOf {
  /** The words of the two facts it compares: this week's, the usual. */
  readonly weekSays: string;
  readonly usualSays: string;
  /** Whether a gap of STANDS_OUT_PERCENT or more stands out (his N2); a
   * gap of the week as a whole carries no bar: it is always said. */
  readonly hasBar: boolean;
}

/** How far the week is from what it is held to, in percent, or no fact
 * when there is nothing to hold it to. */
export function gapFacts(
  says: string,
  week: number | null,
  before: number | null,
  of: GapOf,
): FactDraft[] {
  const change = changeOf(week, before);
  if (change === null) return [];
  return [
    {
      basisSays: [of.weekSays, of.usualSays],
      unit: null,
      says,
      value: change.percent,
      kind: 'percent',
      shown: `${String(Math.round(change.percent))}%`,
      direction: change.direction,
      standsOut: of.hasBar && Math.round(change.percent) >= STANDS_OUT_PERCENT,
    },
  ];
}

export const note = (text: string): Draft => ({ kind: 'note', text });
export const heading = (text: string): Draft => ({ kind: 'heading', text });
export const entry = (fact: FactDraft): Draft => ({ kind: 'fact', fact });
