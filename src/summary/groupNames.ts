// Which groups a text names (his test plan of 2026-11-22: "a wrong
// neighborhood is a wrong fact"). An answer that cites a figure of a zone,
// a trip type or a time of day must say that group by name (brief.ts), so
// a figure of Forest Hills cannot be worded as Astoria's.
//
// A name is said when it stands as its own words, whatever its case, a
// plural s allowed ("mornings", "Courier trips"). A longer name is not
// also the shorter one inside it: "Courier Saver" does not name "Courier".
// Half a name ("EATS" for "EATS Delivery") is not the name.

const LETTER = String.raw`[\p{L}\p{M}]`;

function patternOf(name: string): RegExp {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp(String.raw`(?<!${LETTER})${literal}s?(?!${LETTER})`, 'giu');
}

interface Reading {
  /** The text with every name found so far blanked out. */
  readonly rest: string;
  readonly said: readonly string[];
}

function readingOf(text: string, names: readonly string[]): Reading {
  const longestFirst = [...new Set(names)].sort((a, b) => b.length - a.length);
  return longestFirst.reduce<Reading>(
    (reading, name) => {
      const pattern = patternOf(name);
      return pattern.test(reading.rest)
        ? { rest: reading.rest.replace(pattern, ' '), said: [...reading.said, name] }
        : reading;
    },
    { rest: text, said: [] },
  );
}

/** The names the text says, in the order the names were given. */
export function namesSaidIn(text: string, names: readonly string[]): readonly string[] {
  const { said } = readingOf(text, names);
  return names.filter((name) => said.includes(name));
}

/** The text with every name it says taken out, a space in its place: "two
 * Courier trips" is then a count before its unit (countWords.ts). */
export function withoutNames(text: string, names: readonly string[]): string {
  return readingOf(text, names).rest;
}
