import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';

import { LlmError, type AdapterMessage } from '../../src/llm/adapter.js';
import {
  AnthropicAdapter,
  type AnthropicClientLike,
  type AnthropicStreamParams,
  type AnthropicUsage,
} from '../../src/llm/anthropic.js';

// The Anthropic adapter against a stubbed beta stream: the request shape
// (streaming, effort high, the 16000 cap, the 120000 task budget under
// its beta, adaptive thinking, image-before-text blocks), the usage hook,
// and the explicit error surface. Never the network.

type StreamParams = AnthropicStreamParams;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

const USAGE = { input_tokens: 1200, output_tokens: 340 };

// Builds a real SDK error instance without depending on the constructor
// signature: instanceof checks in the adapter must match the real classes.
function sdkError(
  prototype: object,
  status: number,
  message: string,
): InstanceType<typeof Anthropic.APIError> {
  return Object.assign(Object.create(prototype), {
    status,
    message,
  }) as InstanceType<typeof Anthropic.APIError>;
}

function messageResponse(content: readonly unknown[], stopReason = 'end_turn'): BetaMessage {
  return { content, stop_reason: stopReason, usage: USAGE } as unknown as BetaMessage;
}

/** A client whose beta stream resolves its final message from `impl`. */
function stubClient(impl: (params: StreamParams) => Promise<BetaMessage>) {
  const stream = vi.fn((params: StreamParams) => ({ finalMessage: () => impl(params) }));
  const client = { beta: { messages: { stream } } } as unknown as AnthropicClientLike;
  return { client, stream };
}

function adapterWith(
  client: AnthropicClientLike,
  onUsage?: (usage: AnthropicUsage) => void,
): AnthropicAdapter {
  return new AnthropicAdapter({ apiKey: 'test-key', model: 'claude-sonnet-5-5', onUsage }, client);
}

function paramsOf(stream: ReturnType<typeof stubClient>['stream']): StreamParams {
  const params = stream.mock.calls[0]?.[0];
  if (params === undefined) throw new Error('the stream was never called');
  return params;
}

const IMAGE_TURN: AdapterMessage[] = [
  {
    role: 'user',
    text: 'Extract this screenshot.',
    images: [{ mediaType: 'image/png', base64Data: 'QUJDRA==' }],
  },
];

describe('AnthropicAdapter - request shape', () => {
  it('streams one beta request: model, system, the cap, effort high, the task budget under its beta, adaptive thinking, image-before-text blocks', async () => {
    const { client, stream } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: '{"ok":true}' }])),
    );

    const result = await adapterWith(client).complete('You read screenshots.', IMAGE_TURN);

    expect(result).toBe('{"ok":true}');
    const params = paramsOf(stream);
    expect(params.model).toBe('claude-sonnet-5-5');
    expect(params.system).toBe('You read screenshots.');
    expect(params.max_tokens).toBe(16000);
    expect(params.thinking).toEqual({ type: 'adaptive' });
    expect(params.output_config).toEqual({
      effort: 'high',
      task_budget: { type: 'tokens', total: 120000 },
    });
    expect(params.betas).toEqual(['task-budgets-2026-03-13']);
    expect(params.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'QUJDRA==' },
          },
          { type: 'text', text: 'Extract this screenshot.' },
        ],
      },
    ]);
  });

  it('maps a retry conversation: assistant echo turns and image-free user turns', async () => {
    const { client, stream } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: '{}' }])),
    );
    const conversation: AdapterMessage[] = [
      ...IMAGE_TURN,
      { role: 'assistant', text: 'not json' },
      { role: 'user', text: 'Fix these issues: rows.0.totalCents' },
    ];

    await adapterWith(client).complete('sys', conversation);

    const params = paramsOf(stream);
    expect(params.messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'not json' }],
    });
    expect(params.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Fix these issues: rows.0.totalCents' }],
    });
  });

  it('concatenates multiple text blocks and ignores non-text blocks', async () => {
    const { client } = stubClient(() =>
      Promise.resolve(
        messageResponse([
          { type: 'thinking', thinking: '' },
          { type: 'text', text: '{"a":' },
          { type: 'text', text: '1}' },
        ]),
      ),
    );

    const result = await adapterWith(client).complete('sys', IMAGE_TURN);

    expect(result).toBe('{"a":1}');
  });

  it('reports the usage of every completed call through the hook, a truncated one included', async () => {
    const usages: AnthropicUsage[] = [];
    const record = (usage: AnthropicUsage): void => {
      usages.push(usage);
    };
    const { client } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: 'ok' }])),
    );
    const truncated = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: '{"partial":' }], 'max_tokens')),
    );

    await adapterWith(client, record).complete('sys', IMAGE_TURN);
    await expect(adapterWith(truncated.client, record).complete('sys', IMAGE_TURN)).rejects.toThrow(
      /cut at the 16000-token cap/,
    );

    expect(usages).toEqual([
      { inputTokens: 1200, outputTokens: 340 },
      { inputTokens: 1200, outputTokens: 340 },
    ]);
  });

  it('refuses a task budget under the API minimum of 20000 at construction; the cap is independent of it', () => {
    const { client } = stubClient(() => Promise.resolve(messageResponse([])));
    const options = { apiKey: 'k', model: 'claude-sonnet-5-5', maxOutputTokens: 1000 };

    expect(() => new AnthropicAdapter({ ...options, taskBudgetTokens: 19999 }, client)).toThrow(
      /task budget 19999 is under the API minimum 20000/,
    );
    expect(
      () => new AnthropicAdapter({ ...options, taskBudgetTokens: 20000 }, client),
    ).not.toThrow();
  });
});

describe('AnthropicAdapter - explicit error surface', () => {
  it('refuses to construct with an empty API key', () => {
    expect(() => new AnthropicAdapter({ apiKey: '', model: 'claude-sonnet-5-5' })).toThrow(
      LlmError,
    );
    expect(() => new AnthropicAdapter({ apiKey: '', model: 'claude-sonnet-5-5' })).toThrow(
      /ANTHROPIC_API_KEY/,
    );
  });

  it('maps AuthenticationError to LlmError kind "auth"', async () => {
    const { client } = stubClient(() =>
      Promise.reject(sdkError(Anthropic.AuthenticationError.prototype, 401, 'bad key')),
    );

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'auth',
      message: expect.stringContaining('bad key') as string,
    });
  });

  it('maps RateLimitError to LlmError kind "rate_limit"', async () => {
    const { client } = stubClient(() =>
      Promise.reject(sdkError(Anthropic.RateLimitError.prototype, 429, 'slow down')),
    );

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'rate_limit',
    });
  });

  it('maps other API errors to LlmError kind "api" and keeps the message', async () => {
    const { client } = stubClient(() =>
      Promise.reject(sdkError(Anthropic.APIError.prototype, 500, 'server exploded')),
    );

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'api',
      message: expect.stringContaining('server exploded') as string,
    });
  });

  it('treats a response with no text blocks as malformed', async () => {
    const { client } = stubClient(() => Promise.resolve(messageResponse([])));

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'malformed_response',
    });
  });

  it('reports a max_tokens-truncated response as kind "truncated", naming the cap', async () => {
    const { client } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: '{"partial":' }], 'max_tokens')),
    );

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'truncated',
      message: expect.stringContaining('cut at the 16000-token cap') as string,
    });
  });
});
