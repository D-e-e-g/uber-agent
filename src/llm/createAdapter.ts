import type { LlmAdapter } from './adapter.js';
import { AnthropicAdapter } from './anthropic.js';
import { GrokAdapter } from './grok.js';

/** Pick the provider from the model id alone (PRD b2: model is config, never
 * a code dependency): grok-* speaks the xAI API, everything else Anthropic. */
export function createAdapter(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
): LlmAdapter {
  if (model.startsWith('grok')) {
    const apiKey = env.XAI_API_KEY;
    if (apiKey === undefined || apiKey === '') {
      throw new Error(`model "${model}" requires XAI_API_KEY to be set`);
    }
    return new GrokAdapter({ apiKey, model });
  }
  const apiKey = env.ANTHROPIC_API_KEY;
  if (apiKey === undefined || apiKey === '') {
    throw new Error(`model "${model}" requires ANTHROPIC_API_KEY to be set`);
  }
  return new AnthropicAdapter({ apiKey, model });
}
