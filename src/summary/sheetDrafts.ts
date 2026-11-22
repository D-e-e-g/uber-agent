import { changeOf } from './change.js';
import type { Fact, SheetGroup } from './factSheet.js';
import { counted, money } from './words.js';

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
    hint: null,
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
    hint: null,
    basisSays: [],
    unit: singular,
  };
}

/** What a percent gap is worked out from and marked with. */
export interface GapOf {
  /** The words of the two facts it compares: this week's, the usual. */
  readonly weekSays: string;
  readonly usualSays: string;
  /** What a gap of STANDS_OUT_PERCENT or more is marked with; null for a
   * gap that carries no bar. */
  readonly hint: string | null;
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
      hint: Math.round(change.percent) >= STANDS_OUT_PERCENT ? of.hint : null,
    },
  ];
}

export const note = (text: string): Draft => ({ kind: 'note', text });
export const heading = (text: string): Draft => ({ kind: 'heading', text });
export const entry = (fact: FactDraft): Draft => ({ kind: 'fact', fact });
