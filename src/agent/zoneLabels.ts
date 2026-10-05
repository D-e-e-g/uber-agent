import { deriveZone } from '../zones.js';

// Honest zone labels: how much a derived zone can be trusted as a place.
// The app prints one locality per address, and localities are not all the
// same size - so a zone never travels without its quality.
//
// Vocabulary
// - zone: the locality `deriveZone` reads out of an address; where a run
//   ENDED when read from a dropoff.
// - zone quality: how fine that locality is.
//   - neighborhood: a named neighborhood or town (Astoria, Franklin Square).
//   - borough-wide: the locality is a whole borough - the app prints
//     "Brooklyn" for every Brooklyn address, from Greenpoint to Canarsie.
//     Coarse: comparable to all of Queens, not to one Queens neighborhood.
//   - ambiguous: "New York" - the app names no borough and no neighborhood.
//     Shown as "NYC (borough unknown)" so it is never read as Manhattan: the
//     golden week has pickups printed "Astoria Blvd, New York" and "Main St,
//     New York", both Queens street names.
//   - none: no zone could be read.
// - unreadable dropoff: a dropoff that is not the app's own "Unknown" yet
//   has no zone - an address shape the reader has not seen. Counted, so a
//   silent hole in zone coverage shows.

export type ZoneQuality = 'neighborhood' | 'borough-wide' | 'ambiguous' | 'none';

/** A zone and how far to trust it as a place: there is no zone exactly when
 * the quality is 'none'. */
export type ZoneLabel =
  | { readonly zone: string; readonly quality: Exclude<ZoneQuality, 'none'> }
  | { readonly zone: null; readonly quality: 'none' };

/** Localities the app prints for a whole borough. Only Brooklyn has been
 * seen in the stored weeks; the Bronx and Staten Island are addressed the
 * same way by the postal service. */
const BOROUGH_WIDE_LOCALITIES: ReadonlySet<string> = new Set([
  'Brooklyn',
  'Bronx',
  'Staten Island',
]);
const AMBIGUOUS_LOCALITY = 'New York';
export const AMBIGUOUS_ZONE_TEXT = 'NYC (borough unknown)';
/** What the app prints for a dropoff it has no address for (canceled runs). */
const APP_UNKNOWN_DROPOFF = 'Unknown';

const NO_ZONE: ZoneLabel = { zone: null, quality: 'none' };

/** The zone of an address together with its quality. */
export function zoneLabelOf(address: string): ZoneLabel {
  const locality = deriveZone(address);
  if (locality === null) return NO_ZONE;
  if (locality === AMBIGUOUS_LOCALITY) return { zone: AMBIGUOUS_ZONE_TEXT, quality: 'ambiguous' };
  if (BOROUGH_WIDE_LOCALITIES.has(locality)) return { zone: locality, quality: 'borough-wide' };
  return { zone: locality, quality: 'neighborhood' };
}

/** How many dropoffs are not the app's "Unknown" yet read as no zone. */
export function countUnreadableDropoffs(dropoffs: readonly string[]): number {
  return dropoffs.filter(
    (dropoff) => dropoff !== APP_UNKNOWN_DROPOFF && zoneLabelOf(dropoff).quality === 'none',
  ).length;
}
