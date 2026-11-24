// The usage text and the command names of the CLI (cli.ts), kept apart so
// the entry point stays a readable size.

export const USAGE = [
  'usage: node dist/cli.js capture-week --week <YYYY-MM-DD, a Monday> [--out <dir>]   (attaches to your signed-in Chrome)',
  '       node dist/cli.js set-day-minutes <YYYY-MM-DD> <online-min> <active-min> [--data <data-dir>]',
  '       node dist/cli.js ingest-web <captures-web/week-dir> [--data <data-dir>]',
  "       node dist/cli.js weekly-brief [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]   (one week's summary in plain English, the latest stored week when none is named; ingest-web prints it for the week it lands; with no model key it prints the numbers report and says why)",
  "       node dist/cli.js weekly-summary [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]   (one week's numbers report, keyless)",
  '       node dist/cli.js recommend [--for <YYYY-MM-DD>] [--data <data-dir>]   (before a shift: what your record says of that day, today when none is named; keyless)',
  '       node dist/cli.js fetch-weather [--from <YYYY-MM-DD> --to <YYYY-MM-DD>] [--data <data-dir>]',
  '       node dist/cli.js chat [--data <data-dir>]...   (default: ./data; type why after an answer, exit to quit)',
  '       node dist/cli.js eval-capability [--data <data-dir>]... [--report <file>] [--set capability|meaning] [--question <n>]...   (same --data default as chat; --set picks the question set, capability by default; --question runs only those questions of it)',
  '       node dist/cli.js pin-references [--data <data-dir>] [--set capability|meaning]   (writes <data-dir>/references.json, or references-meaning.json for the meaning set: the reference pins derived from that data)',
  '       node dist/cli.js tally-verdicts <transcript.md> <verdicts.json>   (writes his verdicts into the transcript and prints how often the checks agreed with him)',
  '     fallback path (screenshots):',
  '       node dist/cli.js ingest <captures-dir> [--data <data-dir>] [--cache <cache-dir>]',
  '       node dist/cli.js extract <image-or-folder>... [--cache <cache-dir>]',
  '       node dist/cli.js show-cache [captures-dir] [--cache <cache-dir>]',
  '       node dist/cli.js eval-golden [captures-dir] [--data <data-dir>] [--cache <cache-dir>] [--cache-only]',
].join('\n');

export const KNOWN_COMMANDS = [
  'ingest',
  'eval-golden',
  'show-cache',
  'extract',
  'fetch-weather',
  'set-day-minutes',
  'capture-week',
  'ingest-web',
  'weekly-summary',
  'weekly-brief',
  'recommend',
  'chat',
  'eval-capability',
  'pin-references',
  'tally-verdicts',
] as const;
export type KnownCommand = (typeof KNOWN_COMMANDS)[number];
