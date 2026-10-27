import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';

/** A key that is present and never sent anywhere: every call here is stubbed. */
const PLACEHOLDER_KEY = 'test-key';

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

const USAGE = {
  input_tokens: 1200,
  output_tokens: 340,
  output_tokens_details: { thinking_tokens: 80 },
};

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
  model = 'claude-sonnet-5-5',
): AnthropicAdapter {
  return new AnthropicAdapter({ apiKey: PLACEHOLDER_KEY, model, onUsage }, client);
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
    expect(params.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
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
      { inputTokens: 1200, outputTokens: 340, thinkingTokens: 80 },
      { inputTokens: 1200, outputTokens: 340, thinkingTokens: 80 },
    ]);
  });

  it('refuses a task budget under the API minimum of 20000 at construction; the cap is independent of it', () => {
    const { client } = stubClient(() => Promise.resolve(messageResponse([])));
    const options = { apiKey: PLACEHOLDER_KEY, model: 'claude-sonnet-5-5', maxOutputTokens: 1000 };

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

  it('maps other API errors to LlmError kind "api" and keeps the status, request id and body', async () => {
    const sdk = sdkError(Anthropic.APIError.prototype, 400, 'thinking.type disabled is not valid');
    Object.assign(sdk, {
      requestID: 'req_test',
      error: { type: 'invalid_request_error', message: 'thinking.type disabled is not valid' },
    });
    const { client } = stubClient(() => Promise.reject(sdk));

    const rejected = adapterWith(client).complete('sys', IMAGE_TURN);

    await expect(rejected).rejects.toMatchObject({ kind: 'api' });
    await expect(rejected).rejects.toThrow(/status 400/);
    await expect(rejected).rejects.toThrow(/request_id req_test/);
    await expect(rejected).rejects.toThrow(/invalid_request_error/);
    await expect(rejected).rejects.toThrow(/thinking\.type disabled is not valid/);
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

describe('AnthropicAdapter - tools on the request (his order of 2026-10-20)', () => {
  const QUERY_TOOL = {
    name: 'query',
    description: 'Run one read-only SELECT.',
    inputSchema: {
      type: 'object',
      properties: { sql: { type: 'string' } },
      required: ['sql'],
      additionalProperties: false,
    },
  };
  const TURN: AdapterMessage[] = [{ role: 'user', text: 'Where do my runs end?' }];

  it('registers each tool strict, one call per reply, tool choice auto, thinking adaptive with the budget', async () => {
    // Arrange
    const { client, stream } = stubClient(() =>
      Promise.resolve(
        messageResponse(
          [{ type: 'tool_use', id: 'toolu_1', name: 'query', input: { sql: 'SELECT 1' } }],
          'tool_use',
        ),
      ),
    );

    // Act
    const completion = await adapterWith(client).completeWithTools('system', TURN, {
      tools: [QUERY_TOOL],
    });

    // Assert
    const params = paramsOf(stream);
    expect(params.tools).toEqual([
      {
        name: 'query',
        description: 'Run one read-only SELECT.',
        input_schema: QUERY_TOOL.inputSchema,
        strict: true,
      },
    ]);
    expect(params.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(params.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(params.output_config).toMatchObject({ effort: 'high' });
    expect(completion.kind).toBe('tool_call');
    if (completion.kind !== 'tool_call') throw new Error('expected a tool call');
    expect(completion.call).toEqual({ id: 'toolu_1', name: 'query', input: { sql: 'SELECT 1' } });
  });

  it('the changed request after cut replies: the note is a second system block, thinking stays adaptive, the tool choice stays auto, effort stays high, and the task budget and its beta are dropped (his OK of 2026-10-26, step 5)', async () => {
    // Arrange
    const { client, stream } = stubClient(() =>
      Promise.resolve(
        messageResponse(
          [{ type: 'tool_use', id: 'toolu_2', name: 'query', input: { sql: 'SELECT 2' } }],
          'tool_use',
        ),
      ),
    );

    // Act
    await adapterWith(client).completeWithTools('system', TURN, {
      tools: [QUERY_TOOL],
      cutNote: 'your last reply ran past the output cap: run one query or answer now',
    });

    // Assert
    const params = paramsOf(stream);
    expect(params.system).toEqual([
      { type: 'text', text: 'system' },
      {
        type: 'text',
        text: 'your last reply ran past the output cap: run one query or answer now',
      },
    ]);
    expect(params.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(params.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(params.output_config).toEqual({ effort: 'high' });
    expect(params.betas).toBeUndefined();
    expect(params.max_tokens).toBe(16000);
  });

  it('a model that does not omit thinking keeps adaptive with no display, and the reply records stop_reason, usage and the thinking text', async () => {
    // Arrange
    const { client, stream } = stubClient(() =>
      Promise.resolve(
        messageResponse(
          [
            { type: 'thinking', thinking: 'compare the zones' },
            { type: 'tool_use', id: 'toolu_9', name: 'query', input: { sql: 'SELECT 1' } },
          ],
          'tool_use',
        ),
      ),
    );

    // Act
    const completion = await adapterWith(client, undefined, 'claude-opus-4-8').completeWithTools(
      'system',
      TURN,
      { tools: [QUERY_TOOL] },
    );

    // Assert: a model that does not omit thinking keeps the previous request
    expect(paramsOf(stream).thinking).toEqual({ type: 'adaptive' });
    expect(completion.record).toEqual({
      stopReason: 'tool_use',
      stopDetails: null,
      inputTokens: 1200,
      outputTokens: 340,
      thinkingTokens: 80,
      thinking: 'compare the zones',
    });
  });

  it('records the thinking text and null thinking tokens when the streamed usage omits output_tokens_details', async () => {
    // Arrange: the real beta stream's finalMessage leaves this field off
    const { client } = stubClient(() =>
      Promise.resolve({
        content: [
          { type: 'thinking', thinking: 'the first query groups by zone' },
          { type: 'tool_use', id: 'toolu_1', name: 'query', input: { sql: 'SELECT 1' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 50, output_tokens: 20 },
      } as unknown as BetaMessage),
    );

    // Act
    const completion = await adapterWith(client).completeWithTools('system', TURN, {
      tools: [QUERY_TOOL],
    });

    // Assert
    expect(completion.record).toEqual({
      stopReason: 'tool_use',
      stopDetails: null,
      inputTokens: 50,
      outputTokens: 20,
      thinkingTokens: null,
      thinking: 'the first query groups by zone',
    });
  });

  it('a refusal records its stop_details by category and explanation, and redacted thinking is named, not dropped', async () => {
    // Arrange: a refusal with a redacted thinking block and a text block
    const { client } = stubClient(() =>
      Promise.resolve({
        ...messageResponse(
          [
            { type: 'redacted_thinking', data: 'opaque' },
            { type: 'text', text: 'I cannot help with that.' },
          ],
          'refusal',
        ),
        stop_details: { category: 'reasoning_extraction', explanation: 'asked for the chain' },
      } as unknown as BetaMessage),
    );

    // Act
    const completion = await adapterWith(client).completeWithTools('system', TURN, {
      tools: [QUERY_TOOL],
    });

    // Assert
    expect(completion.record).toMatchObject({
      stopReason: 'refusal',
      stopDetails: 'reasoning_extraction: asked for the chain',
      thinking: '[redacted thinking]',
    });
  });

  it('stop_details with a category alone records the category', async () => {
    // Arrange
    const { client } = stubClient(() =>
      Promise.resolve({
        ...messageResponse([{ type: 'text', text: 'No.' }], 'refusal'),
        stop_details: { category: 'policy' },
      } as unknown as BetaMessage),
    );

    // Act
    const completion = await adapterWith(client).completeWithTools('system', TURN, {
      tools: [QUERY_TOOL],
    });

    // Assert
    expect(completion.record?.stopDetails).toBe('policy');
  });

  it('a reply cut at the cap keeps the partial thinking, stop_reason and usage on the error', async () => {
    // Arrange
    const { client } = stubClient(() =>
      Promise.resolve(
        messageResponse([{ type: 'thinking', thinking: 'still planning the query' }], 'max_tokens'),
      ),
    );

    // Act
    const error: unknown = await adapterWith(client)
      .completeWithTools('system', TURN, { tools: [QUERY_TOOL] })
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toMatchObject({
      kind: 'truncated',
      record: {
        stopReason: 'max_tokens',
        stopDetails: null,
        inputTokens: 1200,
        outputTokens: 340,
        thinkingTokens: 80,
        thinking: 'still planning the query',
      },
    });
  });

  it('no request for claude-sonnet-5-5 ever carries thinking disabled or a forced tool, with or without the cut note: the API returns 400 for both', async () => {
    // Arrange
    const { client, stream } = stubClient(() =>
      Promise.resolve(
        messageResponse(
          [{ type: 'tool_use', id: 'toolu_2', name: 'query', input: { sql: 'SELECT 2' } }],
          'tool_use',
        ),
      ),
    );
    const adapter = adapterWith(client);

    // Act
    await adapter.completeWithTools('system', TURN, { tools: [QUERY_TOOL] });
    await adapter.completeWithTools('system', TURN, { tools: [QUERY_TOOL], cutNote: 'note' });

    // Assert
    for (const call of stream.mock.calls) {
      const params = call[0];
      expect(params.thinking?.type).toBe('adaptive');
      expect(params.tool_choice?.type).toBe('auto');
    }
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it('a reply with a tool call keeps the provider turn (thinking blocks and all) and replays it verbatim before the tool result', async () => {
    // Arrange: a reply of thinking, text and the call; then the next request carries it back
    const content = [
      { type: 'thinking', thinking: 'plan', signature: 'sig' },
      { type: 'text', text: 'Let me check.' },
      { type: 'tool_use', id: 'toolu_3', name: 'query', input: { sql: 'SELECT 3' } },
    ];
    const { client, stream } = stubClient(() =>
      Promise.resolve(messageResponse(content, 'tool_use')),
    );
    const adapter = adapterWith(client);
    const first = await adapter.completeWithTools('system', TURN, { tools: [QUERY_TOOL] });
    if (first.kind !== 'tool_call') throw new Error('expected a tool call');

    // Act
    await adapter.completeWithTools(
      'system',
      [
        ...TURN,
        first.message,
        {
          role: 'user',
          text: '',
          toolResult: { callId: 'toolu_3', content: '{"id":"q1"}', isError: false },
        },
      ],
      { tools: [QUERY_TOOL] },
    );

    // Assert
    expect(first.message.text).toBe('Let me check.');
    expect(first.message.providerTurn).toEqual(content);
    const second = stream.mock.calls[1]?.[0];
    expect(second?.messages[1]).toEqual({ role: 'assistant', content });
    expect(second?.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_3', content: '{"id":"q1"}', is_error: false },
      ],
    });
  });

  it('a tool result flagged as an error is sent as is_error; an assistant turn without a provider record is rebuilt from the call', async () => {
    // Arrange
    const { client, stream } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: 'ok' }])),
    );
    const call = { id: 'c1', name: 'query', input: { sql: 'SELECT 4' } };

    // Act
    await adapterWith(client).completeWithTools(
      'system',
      [
        ...TURN,
        { role: 'assistant', text: '', toolCall: call },
        { role: 'user', text: '', toolResult: { callId: 'c1', content: 'refused', isError: true } },
      ],
      { tools: [QUERY_TOOL] },
    );

    // Assert
    const params = paramsOf(stream);
    expect(params.messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'c1', name: 'query', input: { sql: 'SELECT 4' } }],
    });
    expect(params.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'refused', is_error: true }],
    });
  });

  it('with the cut note, the replayed provider turn keeps its thinking blocks (thinking is never turned off) and the request carries no task-budget beta', async () => {
    // Arrange
    const content = [
      { type: 'thinking', thinking: 'plan', signature: 'sig' },
      { type: 'tool_use', id: 'toolu_5', name: 'query', input: { sql: 'SELECT 5' } },
    ];
    const { client, stream } = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: 'ok' }])),
    );

    // Act
    await adapterWith(client).completeWithTools(
      'system',
      [
        ...TURN,
        { role: 'assistant', text: '', providerTurn: content },
        {
          role: 'user',
          text: '',
          toolResult: { callId: 'toolu_5', content: '{}', isError: false },
        },
      ],
      { tools: [QUERY_TOOL], cutNote: 'note' },
    );

    // Assert
    const params = paramsOf(stream);
    expect(params.messages[1]).toEqual({ role: 'assistant', content });
    expect(params.betas).toBeUndefined();
  });

  it('two tool calls in one reply are malformed: one was asked for', async () => {
    // Arrange
    const { client } = stubClient(() =>
      Promise.resolve(
        messageResponse(
          [
            { type: 'tool_use', id: 'a', name: 'query', input: { sql: 'SELECT 1' } },
            { type: 'tool_use', id: 'b', name: 'query', input: { sql: 'SELECT 2' } },
          ],
          'tool_use',
        ),
      ),
    );

    // Act + Assert
    await expect(
      adapterWith(client).completeWithTools('s', TURN, { tools: [QUERY_TOOL] }),
    ).rejects.toMatchObject({ kind: 'malformed_response' });
  });

  it('a reply with text and no tool call is a text completion; a reply with neither is malformed; a cut reply is truncated', async () => {
    // Arrange
    const text = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: 'Just prose.' }])),
    );
    const empty = stubClient(() => Promise.resolve(messageResponse([])));
    const cut = stubClient(() =>
      Promise.resolve(messageResponse([{ type: 'text', text: 'thinking...' }], 'max_tokens')),
    );

    // Act + Assert
    const completion = await adapterWith(text.client).completeWithTools('s', TURN, {
      tools: [QUERY_TOOL],
    });
    expect(completion).toMatchObject({ kind: 'text', text: 'Just prose.' });
    await expect(
      adapterWith(empty.client).completeWithTools('s', TURN, { tools: [QUERY_TOOL] }),
    ).rejects.toMatchObject({ kind: 'malformed_response' });
    await expect(
      adapterWith(cut.client).completeWithTools('s', TURN, { tools: [QUERY_TOOL] }),
    ).rejects.toMatchObject({ kind: 'truncated' });
  });
});
