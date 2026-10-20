import Anthropic from '@anthropic-ai/sdk';

import { errorMessageOf } from '../errors.js';
import {
  LlmError,
  type AdapterMessage,
  type Completion,
  type LlmAdapter,
  type ToolRequest,
  type ToolSpec,
} from './adapter.js';

// The Anthropic adapter (his orders of 2026-10-16): every request streams
// through the beta Messages API and resolves to its final message, with
// effort set high and a task budget (adaptive thinking shares the reply
// cap with the text and is billed as output). No client timeout is set,
// so the SDK's default ten minutes governs the wait for the response
// headers only, and a stream that stalls mid-body is bounded by the
// server, not here.
//
// Vocabulary
// - reply cap (max_tokens): the hard cutoff per reply; a reply that hits
//   it is reported as truncated, never returned as an answer. Sized from
//   the five paid passes of 2026-10-16 (160 calls): every real reply
//   stayed under 3000 output tokens, and the six that did not ran to
//   whatever the cap was (16000, 64000, 128000) at full speed, one of them
//   before any rows came back - a sporadic thinking loop, about 4% of
//   calls, that no budget ends. The cap is set at five times the largest
//   real reply so a loop costs cents, and the turn loop asks again (up
//   to twice).
// - task budget: the beta `task-budgets` field, a soft budget the API
//   counts down in the model's context so it paces itself. The API
//   documents it as independent of the cap (it spans an agentic loop,
//   the cap is per request) with a minimum of 20000; it is advisory and
//   did not stop a loop. Sent only with thinking on.
// - effort: how deeply the model reasons per step; high on his order.
// - tools (his order of 2026-10-20): the harness's typed tools go on the
//   request as strict custom tools, so the model emits a `tool_use` block
//   instead of describing a call in prose; parallel tool use is off, so a
//   reply carries one call. The assistant turn that carried a call is
//   replayed from the provider's own content blocks (thinking included),
//   which the API requires when a tool result follows.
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

/** The reply cap: five times the largest real reply seen (2990 tokens). */
const DEFAULT_MAX_OUTPUT_TOKENS = 16000;
/** The task budget the model paces itself to (his order: 120000). */
const DEFAULT_TASK_BUDGET_TOKENS = 120000;
/** The smallest task budget the API accepts; smaller is a 400 (per
 * platform.claude.com/docs/en/build-with-claude/task-budgets, 2026-10-16). */
const MIN_TASK_BUDGET_TOKENS = 20000;
const EFFORT = 'high';
const TASK_BUDGETS_BETA = 'task-budgets-2026-03-13';

type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaTool = Anthropic.Beta.Messages.BetaTool;

function toContentBlocks(message: AdapterMessage): BetaContentBlockParam[] {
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

/** The blocks a request with thinking off may not carry: a thinking block
 * belongs to a request that thinks. */
const THINKING_BLOCK_TYPES: ReadonlySet<string> = new Set(['thinking', 'redacted_thinking']);

/** An assistant turn that carried a tool call, rebuilt for the request:
 * the provider's own blocks when the adapter has them (thinking blocks
 * left out once the request thinks no more), else the text and the call. */
function toAssistantToolBlocks(
  message: AdapterMessage,
  thinking: boolean,
): BetaContentBlockParam[] {
  if (Array.isArray(message.providerTurn)) {
    const blocks = message.providerTurn as BetaContentBlockParam[];
    return thinking ? blocks : blocks.filter((block) => !THINKING_BLOCK_TYPES.has(block.type));
  }
  const call = message.toolCall;
  if (call === undefined) return toContentBlocks(message);
  const text: BetaContentBlockParam[] =
    message.text === '' ? [] : [{ type: 'text', text: message.text }];
  return [...text, { type: 'tool_use', id: call.id, name: call.name, input: call.input }];
}

function toMessageParam(message: AdapterMessage, thinking: boolean): BetaMessageParam {
  if (message.toolResult !== undefined) {
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: message.toolResult.callId,
          content: message.toolResult.content,
          is_error: message.toolResult.isError,
        },
      ],
    };
  }
  if (
    message.role === 'assistant' &&
    (message.toolCall !== undefined || message.providerTurn !== undefined)
  ) {
    return { role: 'assistant', content: toAssistantToolBlocks(message, thinking) };
  }
  return { role: message.role, content: toContentBlocks(message) };
}

function toBetaTool(tool: ToolSpec): BetaTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
    strict: true,
  };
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

function textOf(response: Anthropic.Beta.Messages.BetaMessage): string {
  return response.content
    .filter((block): block is Anthropic.Beta.Messages.BetaTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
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
    if (this.taskBudgetTokens < MIN_TASK_BUDGET_TOKENS) {
      throw new LlmError(
        'api',
        `task budget ${String(this.taskBudgetTokens)} is under the API minimum ${String(MIN_TASK_BUDGET_TOKENS)}`,
      );
    }
    this.onUsage = options.onUsage ?? (() => undefined);
  }

  async complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    const response = await this.request(system, messages, undefined);
    const text = textOf(response);
    if (text === '') {
      throw new LlmError('malformed_response', 'model returned no text content');
    }
    return text;
  }

  async completeWithTools(
    system: string,
    messages: readonly AdapterMessage[],
    request: ToolRequest,
  ): Promise<Completion> {
    const response = await this.request(system, messages, request);
    const text = textOf(response);
    const message: AdapterMessage = { role: 'assistant', text, providerTurn: response.content };
    const toolUses = response.content.filter(
      (block): block is Anthropic.Beta.Messages.BetaToolUseBlock => block.type === 'tool_use',
    );
    if (toolUses.length > 1) {
      throw new LlmError(
        'malformed_response',
        `model returned ${String(toolUses.length)} tool calls in one reply; one was asked for`,
      );
    }
    const [toolUse] = toolUses;
    if (toolUse !== undefined) {
      const call = { id: toolUse.id, name: toolUse.name, input: toolUse.input };
      return { kind: 'tool_call', call, message: { ...message, toolCall: call } };
    }
    if (text === '') {
      throw new LlmError('malformed_response', 'model returned neither a tool call nor text');
    }
    return { kind: 'text', text, message };
  }

  /** One streamed request, with the tools and thinking the caller asked
   * for; the usage reported; a reply cut at the cap thrown as truncated. */
  private async request(
    system: string,
    messages: readonly AdapterMessage[],
    request: ToolRequest | undefined,
  ): Promise<Anthropic.Beta.Messages.BetaMessage> {
    const thinking = request?.thinking ?? true;
    let response: Anthropic.Beta.Messages.BetaMessage;
    try {
      response = await this.client.beta.messages
        .stream({
          model: this.model,
          max_tokens: this.maxOutputTokens,
          system,
          thinking: thinking ? { type: 'adaptive' } : { type: 'disabled' },
          ...(thinking
            ? {
                output_config: {
                  effort: EFFORT,
                  task_budget: { type: 'tokens', total: this.taskBudgetTokens },
                },
              }
            : {}),
          ...(request === undefined
            ? {}
            : {
                tools: request.tools.map(toBetaTool),
                tool_choice:
                  request.forcedTool === undefined
                    ? { type: 'auto', disable_parallel_tool_use: true }
                    : { type: 'tool', name: request.forcedTool, disable_parallel_tool_use: true },
              }),
          ...(thinking ? { betas: [TASK_BUDGETS_BETA] } : {}),
          messages: messages.map((message) => toMessageParam(message, thinking)),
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
        'truncated',
        `reply cut at the ${String(this.maxOutputTokens)}-token cap (a thinking runaway)`,
      );
    }
    return response;
  }
}
