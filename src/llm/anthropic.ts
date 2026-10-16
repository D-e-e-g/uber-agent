import Anthropic from '@anthropic-ai/sdk';

import { errorMessageOf } from '../errors.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from './adapter.js';

// The Anthropic adapter (his order of 2026-10-16): every request streams
// through the beta Messages API and resolves to its final message, with
// effort set high, the reply cap at the model's maximum and a task budget
// below it, so the model knows how much it has and finishes before the
// hard cutoff instead of being cut mid-thought (adaptive thinking shares
// the cap with the text and is billed as output). Streaming is what the
// SDK requires for a reply this large; no client timeout is set, so the
// SDK's default ten minutes governs the wait for the response headers
// only, and a stream that stalls mid-body is bounded by the server, not
// here.
//
// Vocabulary
// - reply cap (max_tokens): the hard cutoff per reply; a reply that hits
//   it is reported as truncated, never returned as an answer.
// - task budget: the beta `task-budgets` field, a soft budget the API
//   counts down in the model's context so it paces itself; set under the
//   cap so the pacing lands before the cutoff.
// - usage line: one line per completed call with the token counts, for the
//   cost accounting of a paid run, written only through the hook the
//   caller passes (the CLI wires it to ANTHROPIC_LOG=debug).

/** The beta stream's request, as the SDK types it. */
export type AnthropicStreamParams = Parameters<Anthropic['beta']['messages']['stream']>[0];

/** The slice of the SDK client the adapter uses - injectable for tests. */
export interface AnthropicClientLike {
  beta: {
    messages: {
      stream(params: AnthropicStreamParams): {
        finalMessage(): Promise<Anthropic.Beta.Messages.BetaMessage>;
      };
    };
  };
}

export interface AnthropicUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface AnthropicAdapterOptions {
  apiKey: string;
  model: string;
  maxOutputTokens?: number;
  taskBudgetTokens?: number;
  /** Called once per completed call with its token counts. */
  onUsage?: (usage: AnthropicUsage) => void;
}

/** Sonnet 5.5's maximum output on the Messages API; thinking shares it. */
const DEFAULT_MAX_OUTPUT_TOKENS = 128000;
/** The task budget the model paces itself to, under the cap. */
const DEFAULT_TASK_BUDGET_TOKENS = 120000;
const EFFORT = 'high';
const TASK_BUDGETS_BETA = 'task-budgets-2026-03-13';

function toContentBlocks(message: AdapterMessage): Anthropic.Beta.Messages.BetaContentBlockParam[] {
  const imageBlocks = (message.images ?? []).map((image) => ({
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: image.mediaType,
      data: image.base64Data,
    },
  }));
  return [...imageBlocks, { type: 'text' as const, text: message.text }];
}

function mapSdkError(error: unknown): LlmError {
  if (error instanceof Anthropic.AuthenticationError) {
    return new LlmError('auth', `Anthropic authentication failed: ${error.message}`);
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new LlmError('rate_limit', `Anthropic rate limit hit: ${error.message}`);
  }
  if (error instanceof Anthropic.APIError) {
    return new LlmError('api', `Anthropic API error: ${error.message}`);
  }
  return new LlmError('api', `Anthropic request failed: ${errorMessageOf(error)}`);
}

export class AnthropicAdapter implements LlmAdapter {
  private readonly client: AnthropicClientLike;
  private readonly model: string;
  private readonly maxOutputTokens: number;
  private readonly taskBudgetTokens: number;
  private readonly onUsage: (usage: AnthropicUsage) => void;

  constructor(options: AnthropicAdapterOptions, client?: AnthropicClientLike) {
    if (options.apiKey === '') {
      throw new LlmError('auth', 'Anthropic API key is empty - set ANTHROPIC_API_KEY');
    }
    this.client = client ?? new Anthropic({ apiKey: options.apiKey });
    this.model = options.model;
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.taskBudgetTokens = options.taskBudgetTokens ?? DEFAULT_TASK_BUDGET_TOKENS;
    if (this.taskBudgetTokens > this.maxOutputTokens) {
      throw new LlmError(
        'api',
        `task budget ${String(this.taskBudgetTokens)} exceeds the reply cap ${String(this.maxOutputTokens)}`,
      );
    }
    this.onUsage = options.onUsage ?? (() => undefined);
  }

  async complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    let response: Anthropic.Beta.Messages.BetaMessage;
    try {
      response = await this.client.beta.messages
        .stream({
          model: this.model,
          max_tokens: this.maxOutputTokens,
          system,
          thinking: { type: 'adaptive' },
          output_config: {
            effort: EFFORT,
            task_budget: { type: 'tokens', total: this.taskBudgetTokens },
          },
          betas: [TASK_BUDGETS_BETA],
          messages: messages.map((message) => ({
            role: message.role,
            content: toContentBlocks(message),
          })),
        })
        .finalMessage();
    } catch (error: unknown) {
      throw mapSdkError(error);
    }

    this.onUsage({
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    });

    if (response.stop_reason === 'max_tokens') {
      throw new LlmError(
        'malformed_response',
        `model output truncated at ${String(this.maxOutputTokens)} tokens - raise maxOutputTokens`,
      );
    }

    const text = response.content
      .filter((block): block is Anthropic.Beta.Messages.BetaTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');
    if (text === '') {
      throw new LlmError('malformed_response', 'model returned no text content');
    }
    return text;
  }
}
