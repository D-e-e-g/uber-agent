import type { LlmAdapter } from './adapter.js';
import { AnthropicAdapter } from './anthropic.js';
import { GrokAdapter } from './grok.js';

/** The model-id prefixes the factory knows how to route. */
const XAI_PREFIX = 'grok-';
const ANTHROPIC_PREFIX = 'claude-';

type Env = Readonly<Record<string, string | undefined>>;

/** Pick the provider from the model id alone (PRD b2: model is config, never
 * a code dependency). Only explicit families route: grok-* speaks the xAI API,
 * claude-* speaks Anthropic. Anything else is refused by name so a typo never
 * surfaces as a missing-key error for a provider that was never meant. */
export function createAdapter(model: string, env: Env): LlmAdapter {
  if (model.startsWith(XAI_PREFIX)) {
    return new GrokAdapter({ apiKey: requireKey(env, 'XAI_API_KEY', model), model });
  }
  if (model.startsWith(ANTHROPIC_PREFIX)) {
    return new AnthropicAdapter({ apiKey: requireKey(env, 'ANTHROPIC_API_KEY', model), model });
  }
  throw new Error(`unknown model "${model}": use ${XAI_PREFIX}* or ${ANTHROPIC_PREFIX}*`);
}

function requireKey(env: Env, variable: string, model: string): string {
  const apiKey = env[variable];
  if (apiKey === undefined || apiKey === '') {
    throw new Error(`model "${model}" requires ${variable} to be set`);
  }
  return apiKey;
}
