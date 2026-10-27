import { errorMessageOf } from '../errors.js';
import {
  LlmError,
  type AdapterMessage,
  type Completion,
  type LlmAdapter,
  type ToolRequest,
  type ToolSpec,
} from './adapter.js';

// The xAI adapter over the OpenAI-shaped chat completions endpoint. Tools
// go on the request as strict functions (his order of 2026-10-20); the
// model answers with `tool_calls`, whose arguments are a JSON string the
// adapter parses, and a result goes back as a `tool` turn matched by id.
// One call per reply: parallel tool calls are off.

/** The slice of fetch's Response the adapter reads - injectable for tests. */
export interface GrokHttpResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GrokFetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<GrokHttpResponseLike>;

export interface GrokAdapterOptions {
  apiKey: string;
  model: string;
  maxOutputTokens?: number;
  baseUrl?: string;
}

const DEFAULT_MAX_OUTPUT_TOKENS = 16000;
const DEFAULT_BASE_URL = 'https://api.x.ai/v1';
type GrokImageDetail = 'high' | 'low' | 'auto';
/** Full-fidelity image reads - the screenshots carry small dense text. */
const IMAGE_DETAIL: GrokImageDetail = 'high';
/** Vision requests with large outputs can run minutes; a hung socket must not stall the loop forever. */
const REQUEST_TIMEOUT_MS = 300_000;
const MAX_ERROR_BODY_CHARS = 300;

type GrokContentBlock =
  | { type: 'image_url'; image_url: { url: string; detail: GrokImageDetail } }
  | { type: 'text'; text: string };
type GrokContent = string | GrokContentBlock[];

interface GrokToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type GrokMessage =
  | {
      role: 'system' | 'user' | 'assistant';
      content: GrokContent | null;
      tool_calls?: GrokToolCall[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

function toGrokContent(message: AdapterMessage): GrokContent {
  const images = message.images ?? [];
  if (images.length === 0) {
    return message.text;
  }
  const imageBlocks: GrokContentBlock[] = images.map((image) => ({
    type: 'image_url',
    image_url: {
      url: `data:${image.mediaType};base64,${image.base64Data}`,
      detail: IMAGE_DETAIL,
    },
  }));
  return [...imageBlocks, { type: 'text', text: message.text }];
}

/** The system message, the cut note appended when the request carries one. */
function systemOf(system: string, cutNote: string | undefined): string {
  return cutNote === undefined ? system : `${system}\n\n${cutNote}`;
}

function toGrokMessage(message: AdapterMessage): GrokMessage {
  if (message.toolResult !== undefined) {
    return {
      role: 'tool',
      tool_call_id: message.toolResult.callId,
      content: message.toolResult.content,
    };
  }
  if (message.role === 'assistant' && message.toolCall !== undefined) {
    const call = message.toolCall;
    return {
      role: 'assistant',
      content: message.text === '' ? null : message.text,
      tool_calls: [
        {
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.input) },
        },
      ],
    };
  }
  return { role: message.role, content: toGrokContent(message) };
}

function toGrokTool(tool: ToolSpec): unknown {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      strict: true,
    },
  };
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
  return JSON.stringify(body).slice(0, MAX_ERROR_BODY_CHARS);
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
  choices?: {
    message?: { content?: unknown; tool_calls?: unknown };
    finish_reason?: unknown;
  }[];
}

function isGrokToolCall(value: unknown): value is GrokToolCall {
  if (typeof value !== 'object' || value === null) return false;
  const call = value as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
  return (
    typeof call.id === 'string' &&
    typeof call.function?.name === 'string' &&
    typeof call.function.arguments === 'string'
  );
}

function parseArguments(call: GrokToolCall): unknown {
  try {
    return JSON.parse(call.function.arguments) as unknown;
  } catch {
    throw new LlmError(
      'malformed_response',
      `tool call ${call.function.name} carried arguments that are not JSON`,
    );
  }
}

export class GrokAdapter implements LlmAdapter {
  private readonly fetchFn: GrokFetchLike;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly maxOutputTokens: number;
  private readonly baseUrl: string;

  constructor(options: GrokAdapterOptions, fetchFn?: GrokFetchLike) {
    if (options.apiKey === '') {
      throw new LlmError('auth', 'xAI API key is empty - set XAI_API_KEY');
    }
    this.fetchFn = fetchFn ?? globalThis.fetch;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  }

  async complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    const choice = await this.request(system, messages, undefined);
    const text = choice.message?.content;
    if (typeof text !== 'string' || text === '') {
      throw new LlmError('malformed_response', 'model returned no text content');
    }
    return text;
  }

  async completeWithTools(
    system: string,
    messages: readonly AdapterMessage[],
    request: ToolRequest,
  ): Promise<Completion> {
    const choice = await this.request(system, messages, request);
    const content = choice.message?.content;
    const text = typeof content === 'string' ? content : '';
    const calls: unknown[] = Array.isArray(choice.message?.tool_calls)
      ? choice.message.tool_calls
      : [];
    if (calls.length > 1) {
      throw new LlmError(
        'malformed_response',
        `model returned ${String(calls.length)} tool calls in one reply; one was asked for`,
      );
    }
    const [first] = calls;
    if (isGrokToolCall(first)) {
      const call = { id: first.id, name: first.function.name, input: parseArguments(first) };
      return { kind: 'tool_call', call, message: { role: 'assistant', text, toolCall: call } };
    }
    if (text === '') {
      throw new LlmError('malformed_response', 'model returned neither a tool call nor text');
    }
    return { kind: 'text', text, message: { role: 'assistant', text } };
  }

  /** One request; the first choice back, a cut reply thrown as truncated. */
  private async request(
    system: string,
    messages: readonly AdapterMessage[],
    request: ToolRequest | undefined,
  ): Promise<NonNullable<GrokChatCompletion['choices']>[number]> {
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
            { role: 'system', content: systemOf(system, request?.cutNote) },
            ...messages.map(toGrokMessage),
          ],
          ...(request === undefined
            ? {}
            : {
                tools: request.tools.map(toGrokTool),
                tool_choice: 'auto',
                parallel_tool_calls: false,
              }),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new LlmError('api', `xAI request timed out after ${String(REQUEST_TIMEOUT_MS)}ms`);
      }
      throw new LlmError('api', `xAI request failed: ${errorMessageOf(error)}`);
    }

    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new LlmError(
        errorKindForStatus(response.status),
        `xAI API error (HTTP ${String(response.status)}): ${extractErrorMessage(body)}`,
      );
    }

    let completion: GrokChatCompletion;
    try {
      completion = (await response.json()) as GrokChatCompletion;
    } catch {
      throw new LlmError('malformed_response', 'xAI response body was not valid JSON');
    }
    const choice = completion.choices?.[0];
    if (choice?.finish_reason === 'length') {
      throw new LlmError(
        'truncated',
        `reply cut at the ${String(this.maxOutputTokens)}-token cap (a thinking runaway)`,
      );
    }
    return choice ?? {};
  }
}
