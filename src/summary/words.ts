import { TIME_OF_DAY_BANDS } from '../agent/meaning.js';
import { formatCentsToDisplayDollars } from '../money.js';
import type { RankedGroup } from './rankings.js';

// The words the numbers report and the fact sheet share: money, counts and
// a group's name, so a zone, a type or a band reads the same in both.

/** How many of the groups a section only reports are named; the rest are
 * counted. */
export const MAX_REPORTED_NAMED = 5;

export function money(cents: number): string {
  return `$${formatCentsToDisplayDollars(Math.round(cents))}`;
}

export function counted(count: number, singular: string): string {
  return `${String(count)} ${singular}${count === 1 ? '' : 's'}`;
}

const QUALITY_WORDS: Readonly<Record<string, string>> = {
  neighborhood: 'neighborhood',
  'borough-wide': 'borough-wide: the whole borough as one zone',
  unverified: 'a locality not seen before',
};

/** A group's name as he reads it: a zone with how fine it is, a band with
 * its hours, a dropoff with no zone said as such (the app printed none, or
 * the address could not be read). */
export function groupNameOf(group: Pick<RankedGroup, 'name' | 'quality'>): string {
  if (group.name === null) return 'no dropoff zone read';
  const band = TIME_OF_DAY_BANDS.find((candidate) => candidate.name === group.name);
  if (group.quality === null && band !== undefined) {
    return `${band.name} (${String(band.fromHour)}-${String(band.toHour)})`;
  }
  const quality = group.quality === null ? undefined : QUALITY_WORDS[group.quality];
  return quality === undefined ? group.name : `${group.name} (${quality})`;
}
