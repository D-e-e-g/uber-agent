import type { LlmAdapter } from './adapter.js';
import { AnthropicAdapter, type AnthropicUsage } from './anthropic.js';
import { GrokAdapter } from './grok.js';

/** The model-id prefixes the factory knows how to route. */
const XAI_PREFIX = 'grok-';
const ANTHROPIC_PREFIX = 'claude-';

type Env = Readonly<Record<string, string | undefined>>;

/** The SDK's own debug switch; under it the adapter also prints one usage
 * line per call to stderr, apart from the chat and the reports on stdout,
 * so a paid run's token totals can be summed from its log (a streamed
 * reply never logs its body). The adapter's effort, cap and task budget
 * are the same for every command, chat and extraction alike: his order of
 * 2026-10-16 was every request. */
const USAGE_LOG_VARIABLE = 'ANTHROPIC_LOG';
const USAGE_LOG_LEVEL = 'debug';

function logUsage(usage: AnthropicUsage): void {
  const thinking = usage.thinkingTokens === null ? 'none' : String(usage.thinkingTokens);
  process.stderr.write(
    `[usage] input_tokens=${String(usage.inputTokens)} output_tokens=${String(usage.outputTokens)} thinking_tokens=${thinking}\n`,
  );
}

/** Pick the provider from the model id alone (PRD b2: model is config, never
 * a code dependency). Only explicit families route: grok-* speaks the xAI API,
 * claude-* speaks Anthropic. Anything else is refused by name so a typo never
 * surfaces as a missing-key error for a provider that was never meant. */
export function createAdapter(model: string, env: Env): LlmAdapter {
  if (model.startsWith(XAI_PREFIX)) {
    return new GrokAdapter({ apiKey: requireKey(env, 'XAI_API_KEY', model), model });
  }
  if (model.startsWith(ANTHROPIC_PREFIX)) {
    return new AnthropicAdapter({
      apiKey: requireKey(env, 'ANTHROPIC_API_KEY', model),
      model,
      onUsage: env[USAGE_LOG_VARIABLE] === USAGE_LOG_LEVEL ? logUsage : undefined,
    });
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
