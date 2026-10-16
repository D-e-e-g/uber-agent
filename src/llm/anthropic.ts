import Anthropic from '@anthropic-ai/sdk';

import { errorMessageOf } from '../errors.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from './adapter.js';

/** The slice of the SDK client the adapter uses - injectable for tests. */
export interface AnthropicClientLike {
  messages: {
    create(params: Anthropic.MessageCreateParams): Promise<Anthropic.Message>;
  };
}

export interface AnthropicAdapterOptions {
  apiKey: string;
  model: string;
  maxOutputTokens?: number;
}

// The reply cap covers adaptive thinking plus the text (both billed as
// output): at 16000 Sonnet 5.5 spent whole replies thinking and the eval lost
// the question (stop_reason max_tokens), so the default is 64000, half the
// model's 128K maximum. The SDK refuses a non-streaming request whose cap
// could take over ten minutes at its 128K-per-hour rule unless the client
// carries an explicit timeout, so the client is built with one.
const DEFAULT_MAX_OUTPUT_TOKENS = 64000;
const REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

function toContentBlocks(message: AdapterMessage): Anthropic.ContentBlockParam[] {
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

  constructor(options: AnthropicAdapterOptions, client?: AnthropicClientLike) {
    if (options.apiKey === '') {
      throw new LlmError('auth', 'Anthropic API key is empty - set ANTHROPIC_API_KEY');
    }
    this.client = client ?? new Anthropic({ apiKey: options.apiKey, timeout: REQUEST_TIMEOUT_MS });
    this.model = options.model;
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  }

  async complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    let response: Anthropic.Message;
    try {
      response = await this.client.messages.create({
        model: this.model,
        max_tokens: this.maxOutputTokens,
        system,
        thinking: { type: 'adaptive' },
        messages: messages.map((message) => ({
          role: message.role,
          content: toContentBlocks(message),
        })),
      });
    } catch (error: unknown) {
      throw mapSdkError(error);
    }

    if (response.stop_reason === 'max_tokens') {
      throw new LlmError(
        'malformed_response',
        `model output truncated at ${String(this.maxOutputTokens)} tokens - raise maxOutputTokens`,
      );
    }

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');
    if (text === '') {
      throw new LlmError('malformed_response', 'model returned no text content');
    }
    return text;
  }
}
