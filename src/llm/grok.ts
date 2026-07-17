import { LlmError, type AdapterMessage, type VisionAdapter } from './adapter.js';

/** The slice of fetch's Response the adapter reads — injectable for tests. */
export interface GrokHttpResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GrokFetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<GrokHttpResponseLike>;

export interface GrokAdapterOptions {
  apiKey: string;
  model: string;
  maxOutputTokens?: number;
  baseUrl?: string;
}

const DEFAULT_MAX_OUTPUT_TOKENS = 16000;
const DEFAULT_BASE_URL = 'https://api.x.ai/v1';
/** Full-fidelity image reads — the screenshots carry small dense text. */
const IMAGE_DETAIL = 'high';

type GrokContent =
  | string
  | ({ type: 'image_url'; image_url: { url: string; detail: string } } | { type: 'text'; text: string })[];

function toGrokContent(message: AdapterMessage): GrokContent {
  const images = message.images ?? [];
  if (images.length === 0) {
    return message.text;
  }
  return [
    ...images.map((image) => ({
      type: 'image_url' as const,
      image_url: {
        url: `data:${image.mediaType};base64,${image.base64Data}`,
        detail: IMAGE_DETAIL,
      },
    })),
    { type: 'text' as const, text: message.text },
  ];
}

/** xAI error bodies come as {code, error: string} or OpenAI-style {error: {message}}. */
function extractErrorMessage(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === 'string') {
      return error;
    }
    if (typeof error === 'object' && error !== null && 'message' in error) {
      const message = (error as { message: unknown }).message;
      if (typeof message === 'string') {
        return message;
      }
    }
  }
  return JSON.stringify(body).slice(0, 300);
}

function errorKindForStatus(status: number): 'auth' | 'rate_limit' | 'api' {
  if (status === 401 || status === 403) {
    return 'auth';
  }
  if (status === 429) {
    return 'rate_limit';
  }
  return 'api';
}

interface GrokChatCompletion {
  choices?: { message?: { content?: unknown }; finish_reason?: unknown }[];
}

export class GrokAdapter implements VisionAdapter {
  private readonly fetchFn: GrokFetchLike;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly maxOutputTokens: number;
  private readonly baseUrl: string;

  constructor(options: GrokAdapterOptions, fetchFn?: GrokFetchLike) {
    if (options.apiKey === '') {
      throw new LlmError('auth', 'xAI API key is empty — set XAI_API_KEY');
    }
    this.fetchFn = fetchFn ?? (globalThis.fetch as unknown as GrokFetchLike);
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  }

  async complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    let response: GrokHttpResponseLike;
    try {
      response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: this.maxOutputTokens,
          messages: [
            { role: 'system', content: system },
            ...messages.map((message) => ({
              role: message.role,
              content: toGrokContent(message),
            })),
          ],
        }),
      });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new LlmError('api', `xAI request failed: ${detail}`);
    }

    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new LlmError(
        errorKindForStatus(response.status),
        `xAI API error (HTTP ${String(response.status)}): ${extractErrorMessage(body)}`,
      );
    }

    const completion = (await response.json()) as GrokChatCompletion;
    const choice = completion.choices?.[0];
    if (choice?.finish_reason === 'length') {
      throw new LlmError(
        'malformed_response',
        `model output truncated at ${String(this.maxOutputTokens)} tokens — raise maxOutputTokens`,
      );
    }
    const text = choice?.message?.content;
    if (typeof text !== 'string' || text === '') {
      throw new LlmError('malformed_response', 'model returned no text content');
    }
    return text;
  }
}
