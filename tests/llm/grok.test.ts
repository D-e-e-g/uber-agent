import { describe, expect, it, vi } from 'vitest';

import { LlmError, type AdapterMessage } from '../../src/llm/adapter.js';
import { GrokAdapter, type GrokFetchLike, type GrokHttpResponseLike } from '../../src/llm/grok.js';

function okResponse(body: unknown): GrokHttpResponseLike {
  return { ok: true, status: 200, json: () => Promise.resolve(body) };
}

function errorResponse(status: number, body: unknown): GrokHttpResponseLike {
  return { ok: false, status, json: () => Promise.resolve(body) };
}

function chatCompletion(content: string, finishReason = 'stop'): unknown {
  return {
    choices: [{ message: { role: 'assistant', content }, finish_reason: finishReason }],
  };
}

function stubFetch(impl: GrokFetchLike) {
  const fetchFn = vi.fn(impl);
  return { fetchFn };
}

function adapterWith(fetchFn: GrokFetchLike): GrokAdapter {
  return new GrokAdapter({ apiKey: 'test-key', model: 'grok-4.5' }, fetchFn);
}

const IMAGE_TURN: AdapterMessage[] = [
  {
    role: 'user',
    text: 'Extract this screenshot.',
    images: [{ mediaType: 'image/png', base64Data: 'QUJDRA==' }],
  },
];

interface SentRequest {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  signal: AbortSignal | undefined;
  body: {
    model: string;
    max_tokens: number;
    messages: { role: string; content: unknown }[];
  };
}

function sentRequest(fetchFn: ReturnType<typeof vi.fn>): SentRequest {
  const [url, init] = fetchFn.mock.calls[0] as [
    string,
    { method?: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
  ];
  return {
    url,
    method: init.method,
    headers: init.headers,
    signal: init.signal,
    body: JSON.parse(init.body) as SentRequest['body'],
  };
}

describe('GrokAdapter - request shape', () => {
  it('sends model, system turn, and image-before-text blocks with detail high', async () => {
    const { fetchFn } = stubFetch(() => Promise.resolve(okResponse(chatCompletion('{"ok":true}'))));

    const result = await adapterWith(fetchFn).complete('You read screenshots.', IMAGE_TURN);

    expect(result).toBe('{"ok":true}');
    const request = sentRequest(fetchFn);
    expect(request.url).toBe('https://api.x.ai/v1/chat/completions');
    expect(request.method).toBe('POST');
    expect(request.headers.Authorization).toBe('Bearer test-key');
    expect(request.headers['Content-Type']).toBe('application/json');
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(request.body.model).toBe('grok-4.5');
    expect(request.body.max_tokens).toBeGreaterThan(0);
    expect(request.body.messages[0]).toEqual({ role: 'system', content: 'You read screenshots.' });
    expect(request.body.messages[1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,QUJDRA==', detail: 'high' },
        },
        { type: 'text', text: 'Extract this screenshot.' },
      ],
    });
  });

  it('maps a retry conversation: assistant echo and image-free user turns as plain strings', async () => {
    const { fetchFn } = stubFetch(() => Promise.resolve(okResponse(chatCompletion('{}'))));
    const conversation: AdapterMessage[] = [
      ...IMAGE_TURN,
      { role: 'assistant', text: 'not json' },
      { role: 'user', text: 'Fix these issues: rows.0.totalCents' },
    ];

    await adapterWith(fetchFn).complete('sys', conversation);

    const request = sentRequest(fetchFn);
    expect(request.body.messages[2]).toEqual({ role: 'assistant', content: 'not json' });
    expect(request.body.messages[3]).toEqual({
      role: 'user',
      content: 'Fix these issues: rows.0.totalCents',
    });
  });
});

describe('GrokAdapter - explicit error surface', () => {
  it('refuses to construct with an empty API key', () => {
    expect(() => new GrokAdapter({ apiKey: '', model: 'grok-4.5' })).toThrow(LlmError);
    expect(() => new GrokAdapter({ apiKey: '', model: 'grok-4.5' })).toThrow(/XAI_API_KEY/);
  });

  it('maps HTTP 401 to LlmError kind "auth"', async () => {
    const { fetchFn } = stubFetch(() =>
      Promise.resolve(errorResponse(401, { error: 'invalid api key' })),
    );

    const attempt = adapterWith(fetchFn).complete('sys', IMAGE_TURN);

    await expect(attempt).rejects.toBeInstanceOf(LlmError);
    await expect(attempt).rejects.toMatchObject({ kind: 'auth' });
  });

  it('maps HTTP 403 (e.g. team without credits) to kind "auth" and keeps the message', async () => {
    const { fetchFn } = stubFetch(() =>
      Promise.resolve(
        errorResponse(403, {
          code: 'permission-denied',
          error: "Your newly created team doesn't have any credits or licenses yet.",
        }),
      ),
    );

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'auth',
      message: expect.stringContaining('credits') as string,
    });
  });

  it('maps HTTP 429 to kind "rate_limit"', async () => {
    const { fetchFn } = stubFetch(() =>
      Promise.resolve(errorResponse(429, { error: 'rate limited' })),
    );

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'rate_limit',
    });
  });

  it('maps other HTTP errors to kind "api" and keeps the message', async () => {
    const { fetchFn } = stubFetch(() =>
      Promise.resolve(errorResponse(503, { error: 'server overloaded' })),
    );

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'api',
      message: expect.stringContaining('overloaded') as string,
    });
  });

  it('extracts OpenAI-style nested error messages', async () => {
    const { fetchFn } = stubFetch(() =>
      Promise.resolve(errorResponse(429, { error: { message: 'quota exceeded' } })),
    );

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'rate_limit',
      message: expect.stringContaining('quota exceeded') as string,
    });
  });

  it('maps a timed-out request to kind "api", naming the timeout', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    const { fetchFn } = stubFetch(() => Promise.reject(timeout));

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'api',
      message: expect.stringContaining('timed out') as string,
    });
  });

  it('treats a 2xx response with a non-JSON body as malformed', async () => {
    const { fetchFn } = stubFetch(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      }),
    );

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'malformed_response',
      message: expect.stringContaining('not valid JSON') as string,
    });
  });

  it('maps a network failure to kind "api"', async () => {
    const { fetchFn } = stubFetch(() => Promise.reject(new Error('socket hang up')));

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'api',
      message: expect.stringContaining('socket hang up') as string,
    });
  });

  it('reports a length-truncated completion as kind "truncated", naming the truncation', async () => {
    const { fetchFn } = stubFetch(() =>
      Promise.resolve(okResponse(chatCompletion('{"partial":', 'length'))),
    );

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'truncated',
      message: expect.stringContaining('cut at the 16000-token cap') as string,
    });
  });

  it('treats a completion with no text content as malformed', async () => {
    const { fetchFn } = stubFetch(() => Promise.resolve(okResponse(chatCompletion(''))));

    await expect(adapterWith(fetchFn).complete('sys', IMAGE_TURN)).rejects.toMatchObject({
      kind: 'malformed_response',
    });
  });
});
