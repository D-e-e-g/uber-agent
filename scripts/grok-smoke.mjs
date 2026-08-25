// Manual smoke test: run real screenshots through extractImages + GrokAdapter
// against the live xAI API and print both the raw model reply and the
// validated result. Build first (npm run build) - this imports from dist/.
//
// Usage:
//   set -a && source .env && set +a
//   node scripts/grok-smoke.mjs "<path to screenshot.png>" [more...]
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { LLM_MODEL } from '../dist/config.js';
import { GrokAdapter } from '../dist/llm/grok.js';
import { extractImages } from '../dist/extract/extractImages.js';

const apiKey = process.env.XAI_API_KEY;
if (!apiKey) {
  console.error('XAI_API_KEY is not set. Run: set -a && source .env && set +a');
  process.exit(1);
}

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('usage: node scripts/grok-smoke.mjs <screenshot.png> [more...]');
  process.exit(1);
}

// Track the pipeline's configured model (env override included) so a smoke
// PASS stays evidence about the model ingest actually uses.
const grok = new GrokAdapter({ apiKey, model: LLM_MODEL });
console.log(`model: ${LLM_MODEL}`);

/** Same adapter, but every raw model reply is printed before the pipeline
 * parses it - so a retry (schema rejection) is visible as two raw replies. */
const loggingAdapter = {
  complete: async (systemPrompt, messages) => {
    const reply = await grok.complete(systemPrompt, messages);
    console.log('--- raw Grok reply ---');
    console.log(reply);
    return reply;
  },
};

for (const path of files) {
  const base64Data = (await readFile(path)).toString('base64');
  const image = { file: basename(path), mediaType: 'image/png', base64Data };
  console.log(`\n=== ${image.file} ===`);
  const startedAt = performance.now();
  try {
    const [result] = await extractImages(loggingAdapter, [image]);
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    console.log(`--- validated result (${seconds}s) ---`);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    console.error(`--- FAILED after ${seconds}s ---`);
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    process.exitCode = 1;
  }
}
