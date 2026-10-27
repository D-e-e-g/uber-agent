/** Provider-neutral LLM boundary (PRD b2): the pipeline talks to this
 * interface only - no provider SDK types may leak past src/llm/.
 *
 * Two ways to complete. `complete` is text in, text out (the screenshot
 * extraction). `completeWithTools` registers typed tools on the request
 * and returns either the one tool call the model made or its text (his
 * order of 2026-10-20, after a text-envelope protocol leaked the model's
 * native tool markup in 7 of 39 calls): the tool call is the format the
 * model was trained on, so the harness asks for it on the request instead
 * of describing it in prose.
 *
 * Vocabulary
 * - tool spec: a tool's name, description and JSON Schema input, registered
 *   on the request; the adapter marks it strict where the provider can
 *   validate the input at sampling time.
 * - tool call: the model's one typed action, with the provider's id, which
 *   the result must be matched to.
 * - tool result: what the harness sends back for a call, as text, flagged
 *   when the tool itself failed (a SQL error), so the model reads the
 *   failure as the tool's own refusal.
 * - provider turn: the provider's own record of the assistant turn that
 *   carried a tool call (thinking blocks, signatures and all), replayed
 *   verbatim by the adapter that made it. Opaque outside src/llm. */

export interface VisionImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64Data: string;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON Schema (draft 2020-12) of the input object. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface ToolResult {
  readonly callId: string;
  readonly content: string;
  readonly isError: boolean;
}

/** One conversation turn. Images are only meaningful on user turns; the
 * retry loop replays the model's own reply as an assistant turn. A turn
 * carries at most one of `toolCall` (assistant) and `toolResult` (user). */
export interface AdapterMessage {
  role: 'user' | 'assistant';
  text: string;
  images?: readonly VisionImage[];
  toolCall?: ToolCall;
  toolResult?: ToolResult;
  providerTurn?: unknown;
}

/** What a request with tools asks for beyond the messages. `cutNote` is
 * the changed request after cut replies (chatLoop's cap policy): the note
 * goes to the model as a second system block, and the provider drops its
 * task budget for that one request. Thinking and the tool choice are never
 * changed: Sonnet 5 rejects thinking disabled and a forced tool with a 400
 * (his OK of 2026-10-26, step 5). */
export interface ToolRequest {
  readonly tools: readonly ToolSpec[];
  readonly cutNote?: string;
}

/** What one model call returned besides the tool call or the text: the
 * provider's stop reason, the token counts, and the thinking text the API
 * sent back. Empty thinking means the API omitted it. Present when the
 * provider reports it, including on a reply cut at the cap. */
export interface ModelCallRecord {
  readonly stopReason: string | null;
  /** Refusal category and explanation when the provider sent stop_details.
   * Null when the reply was not a refusal. The fallback credit token is
   * never stored. */
  readonly stopDetails: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Thinking tokens when the provider breaks them out; null when it does not. */
  readonly thinkingTokens: number | null;
  readonly thinking: string;
}

/** The model's reply to a request with tools: the one tool call it made,
 * or its text when it made none. `message` is the assistant turn to
 * replay, provider record included. `record` is the stop reason, usage
 * and thinking, when the provider reported them. */
export type Completion =
  | {
      readonly kind: 'tool_call';
      readonly call: ToolCall;
      readonly message: AdapterMessage;
      readonly record?: ModelCallRecord;
    }
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly message: AdapterMessage;
      readonly record?: ModelCallRecord;
    };

/** `truncated`: the reply hit the provider's output cap (stop reason
 * max_tokens or length) - a runaway, asked for again by the turn loop
 * (chatLoop's cap policy). */
export type LlmErrorKind = 'auth' | 'rate_limit' | 'malformed_response' | 'truncated' | 'api';

/** Raised for every provider failure, tagged so callers can branch without
 * ever importing a provider's own error classes. */
export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  /** The call this error is about, when the provider returned one before
   * failing (a reply cut at the cap, a malformed reply). Null when the
   * request never completed. */
  readonly record: ModelCallRecord | null;

  constructor(
    kind: LlmErrorKind,
    message: string,
    record: ModelCallRecord | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'LlmError';
    this.kind = kind;
    this.record = record;
  }
}

/** An adapter for the text path alone (the extraction, a cache-only run):
 * a request with tools is refused, since that caller never makes one. */
export function textOnlyAdapter(complete: LlmAdapter['complete']): LlmAdapter {
  return {
    complete,
    completeWithTools: () => Promise.reject(new Error('this adapter serves the text path only')),
  };
}

export interface LlmAdapter {
  /** System prompt + turn list in, the model's raw text out. */
  complete(system: string, messages: readonly AdapterMessage[]): Promise<string>;
  /** The same, with tools registered on the request: the model's one tool
   * call, or its text when it called none. */
  completeWithTools(
    system: string,
    messages: readonly AdapterMessage[],
    request: ToolRequest,
  ): Promise<Completion>;
}
