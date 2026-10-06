// Zone derivation: the app renders a dropoff - and a pickup, in the merchant
// column, whenever it shows an address rather than a store name (most
// canceled runs, some completed ones) - as "<street>, <locality>, <state>,
// <country>", e.g. "110th St, South Richmond Hill, NY, US". The locality - a
// neighborhood, a borough, or "New York", which names no borough - is the zone the
// driver's "which zones pay" questions group by. Derived at query time from
// the stored address, never stored: the address is the fact, the zone is a
// reading of it.

const ADDRESS_PART_COUNT = 4;
/** State and country render as two-letter codes ("NY", "US"). Shape only, not
 * value: a dropoff over the state line is still a real zone. */
const REGION_CODE_PATTERN = /^[A-Z]{2}$/;

/** The zone of an address, or null when the text is not a four-part address
 * ending in two region codes (the app's "Unknown", a merchant name, a shape
 * never seen) - unknown is an honest answer, a guess is not. */
export function deriveZone(address: string): string | null {
  const parts = address.split(',').map((part) => part.trim());
  const [street, locality, state, country] = parts;
  if (parts.length !== ADDRESS_PART_COUNT || !street || !locality || !state || !country) {
    return null;
  }
  if (!REGION_CODE_PATTERN.test(state) || !REGION_CODE_PATTERN.test(country)) {
    return null;
  }
  return locality;
}
