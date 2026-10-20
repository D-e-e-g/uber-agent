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

/** What a request with tools asks for beyond the messages. `forcedTool`
 * makes the model call that tool and nothing else; `thinking` false turns
 * the model's reasoning off for this one request (the changed request
 * after a cut reply, chatLoop). */
export interface ToolRequest {
  readonly tools: readonly ToolSpec[];
  readonly forcedTool?: string;
  readonly thinking?: boolean;
}

/** The model's reply to a request with tools: the one tool call it made,
 * or its text when it made none. `message` is the assistant turn to
 * replay, provider record included. */
export type Completion =
  | { readonly kind: 'tool_call'; readonly call: ToolCall; readonly message: AdapterMessage }
  | { readonly kind: 'text'; readonly text: string; readonly message: AdapterMessage };

/** `truncated`: the reply hit the provider's output cap (stop reason
 * max_tokens or length) - a runaway, asked for again by the turn loop
 * (chatLoop's cap policy). */
export type LlmErrorKind = 'auth' | 'rate_limit' | 'malformed_response' | 'truncated' | 'api';

/** Raised for every provider failure, tagged so callers can branch without
 * ever importing a provider's own error classes. */
export class LlmError extends Error {
  readonly kind: LlmErrorKind;

  constructor(kind: LlmErrorKind, message: string) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind;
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
