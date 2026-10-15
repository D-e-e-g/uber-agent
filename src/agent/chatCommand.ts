import type { Readable, Writable } from 'node:stream';
import type { LlmAdapter } from '../llm/adapter.js';
import { loadDataStore } from '../store/csv.js';
import { loadWeather } from '../store/weather.js';
import { buildBanner } from './banner.js';
import { runChat } from './chatLoop.js';
import { buildDataset, type Dataset, type DatasetSource } from './dataset.js';
import { buildSystemPrompt } from './prompts.js';
import { openQueryDb, type QueryDb } from './queryDb.js';

// The read-model entry shared by the commands that query it (chat here,
// eval-capability in src/eval/capabilityCommand.ts, the golden loader in
// tests): a --data dir as a dataset source, and the sequence every command
// repeats - load every dir, build the read model, open the read-only
// database, close it whatever happens. The chat command itself is the last
// function. cli.ts only parses the arguments and builds the adapter (first,
// so a missing key refuses before any file is read).

/** One --data dir: the label is its path relative to the working directory
 * (cli.ts labelOf), for the banner, refusals and the reference run's
 * golden-source test; the dir is where it is loaded from. */
export interface DataDirArg {
  readonly label: string;
  readonly dir: string;
}

export interface ChatCommandOptions {
  readonly dataDirs: readonly DataDirArg[];
  readonly adapter: LlmAdapter;
  readonly input: Readable;
  readonly output: Writable;
}

/** One --data dir as a dataset source: its three store CSVs plus its
 * weather.csv; a missing file is an empty store. */
export async function loadDatasetSource(label: string, dir: string): Promise<DatasetSource> {
  const [store, weather] = await Promise.all([loadDataStore(dir), loadWeather(dir)]);
  return { label, store, weather };
}

function loadSource(arg: DataDirArg): Promise<DatasetSource> {
  return loadDatasetSource(arg.label, arg.dir);
}

/** Load every --data dir, build the read model, open the read-only
 * database for `use`, and close it whatever happens. */
export async function withDatasetDb<T>(
  dataDirs: readonly DataDirArg[],
  use: (db: QueryDb, dataset: Dataset) => Promise<T>,
): Promise<T> {
  const sources = await Promise.all(dataDirs.map(loadSource));
  const dataset = buildDataset(sources);
  const db = openQueryDb(dataset);
  try {
    return await use(db, dataset);
  } finally {
    db.close();
  }
}

/** Printed under the banner: the two words the session understands. */
const HOW_TO_LINE = 'Type why after an answer for its caveats and evidence; exit to quit.';

export function runChatCommand(options: ChatCommandOptions): Promise<void> {
  return withDatasetDb(options.dataDirs, (db, dataset) =>
    runChat({
      adapter: options.adapter,
      db,
      system: buildSystemPrompt(),
      input: options.input,
      output: options.output,
      startupBanner: [
        buildBanner({ labels: options.dataDirs.map((arg) => arg.label), dataset }),
        HOW_TO_LINE,
      ].join('\n'),
    }),
  );
}
