import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';

import { LlmError, type AdapterMessage } from '../../src/llm/adapter.js';
import { AnthropicAdapter, type AnthropicClientLike } from '../../src/llm/anthropic.js';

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

function messageResponse(
  content: readonly unknown[],
  stopReason = 'end_turn',
): Anthropic.Message {
  return { content, stop_reason: stopReason } as unknown as Anthropic.Message;
}

function stubClient(impl: (params: Anthropic.MessageCreateParams) => Promise<Anthropic.Message>) {
  const create = vi.fn(impl);
  const client = { messages: { create } } as unknown as AnthropicClientLike;
  return { client, create };
}

function adapterWith(client: AnthropicClientLike): AnthropicAdapter {
  return new AnthropicAdapter({ apiKey: 'test-key', model: 'claude-opus-4-8' }, client);
}

const IMAGE_TURN: AdapterMessage[] = [
  {
    role: 'user',
    text: 'Extract this screenshot.',
    images: [{ mediaType: 'image/png', base64Data: 'QUJDRA==' }],
  },
];

describe('AnthropicAdapter - request shape', () => {
  it('sends model, system, and the image-before-text content blocks', async () => {
    const { client, create } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: '{"ok":true}' }])),
    );

    const result = await adapterWith(client).complete('You read screenshots.', IMAGE_TURN);

    expect(result).toBe('{"ok":true}');
    const params = create.mock.calls[0]?.[0] as Anthropic.MessageCreateParams;
    expect(params.model).toBe('claude-opus-4-8');
    expect(params.system).toBe('You read screenshots.');
    expect(params.max_tokens).toBeGreaterThan(0);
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
    const { client, create } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: '{}' }])),
    );
    const conversation: AdapterMessage[] = [
      ...IMAGE_TURN,
      { role: 'assistant', text: 'not json' },
      { role: 'user', text: 'Fix these issues: rows.0.totalCents' },
    ];

    await adapterWith(client).complete('sys', conversation);

    const params = create.mock.calls[0]?.[0] as Anthropic.MessageCreateParams;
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
});

describe('AnthropicAdapter - explicit error surface', () => {
  it('refuses to construct with an empty API key', () => {
    expect(() => new AnthropicAdapter({ apiKey: '', model: 'claude-opus-4-8' })).toThrow(
      LlmError,
    );
    expect(() => new AnthropicAdapter({ apiKey: '', model: 'claude-opus-4-8' })).toThrow(
      /ANTHROPIC_API_KEY/,
    );
  });

  it('maps AuthenticationError to LlmError kind "auth"', async () => {
    const { client } = stubClient(() =>
      Promise.reject(sdkError(Anthropic.AuthenticationError.prototype, 401, 'invalid x-api-key')),
    );

    const attempt = adapterWith(client).complete('sys', IMAGE_TURN);

    await expect(attempt).rejects.toBeInstanceOf(LlmError);
    await expect(attempt).rejects.toMatchObject({ kind: 'auth' });
  });

  it('maps RateLimitError to LlmError kind "rate_limit"', async () => {
    const { client } = stubClient(() =>
      Promise.reject(sdkError(Anthropic.RateLimitError.prototype, 429, 'rate limited')),
    );

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'rate_limit',
    });
  });

  it('maps other API errors to LlmError kind "api" and keeps the message', async () => {
    const { client } = stubClient(() =>
      Promise.reject(sdkError(Anthropic.InternalServerError.prototype, 529, 'overloaded')),
    );

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'api',
      message: expect.stringContaining('overloaded') as string,
    });
  });

  it('treats a response with no text blocks as malformed', async () => {
    const { client } = stubClient(() => Promise.resolve(messageResponse([])));

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'malformed_response',
    });
  });

  it('treats a max_tokens-truncated response as malformed, naming the truncation', async () => {
    const { client } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: '{"partial":' }], 'max_tokens')),
    );

    await expect(adapterWith(client).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'malformed_response',
      message: expect.stringContaining('truncat') as string,
    });
  });
});
