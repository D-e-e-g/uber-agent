import { readFile, writeFile } from 'node:fs/promises';
import { parseVerdictsFile, renderTally, tallyVerdicts } from './verdicts.js';

// The tally-verdicts command: read the transcript and his verdicts file,
// tally, write the transcript back with his verdicts in it, report. Every
// refusal is one Error line naming the file; nothing is written on one.

export interface TallyVerdictsArgs {
  transcriptPath: string;
  verdictsPath: string;
}

export async function tallyVerdictsCommand(args: TallyVerdictsArgs): Promise<{ report: string }> {
  const [transcript, verdictsText] = await Promise.all([
    readFile(args.transcriptPath, 'utf8'),
    readFile(args.verdictsPath, 'utf8'),
  ]);
  const parsed = parseVerdictsFile(verdictsText);
  if (!parsed.ok) throw new Error(`${args.verdictsPath}: ${parsed.problem}`);
  const tally = tallyVerdicts(transcript, parsed.file);
  if (!tally.ok) throw new Error(`${args.verdictsPath}: ${tally.problem}`);
  await writeFile(args.transcriptPath, tally.transcript, 'utf8');
  return { report: `${renderTally(tally)}\nWritten: ${args.transcriptPath}` };
}
