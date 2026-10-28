import type { AdapterMessage, Completion, LlmAdapter, ToolRequest } from '../../src/llm/adapter.js';
import type { AnswerEnvelope, Trust } from '../../src/agent/protocol.js';

/** One scripted tool call: what the model "calls" on that turn. */
export interface ScriptedToolCall {
  readonly tool: string;
  readonly input: unknown;
}

/** A scripted reply: text (a reply with no tool call), a tool call, or an
 * Error the call rejects with. */
export type ScriptedReply = string | ScriptedToolCall | Error;

export function queryCall(sql: string): ScriptedToolCall {
  return { tool: 'query', input: { sql } };
}

/** The answer tool's input is the envelope without its action tag, and
 * without the trust word a checked fixture carries: the model never sends
 * one, the harness computes it. */
export function answerCall(
  envelope: AnswerEnvelope & { readonly trust?: Trust },
): ScriptedToolCall {
  const { action: _action, trust: _trust, ...input } = envelope;
  return { tool: 'answer', input };
}

export interface ScriptedCall {
  readonly system: string;
  readonly messages: readonly AdapterMessage[];
  /** The tools and options of a completeWithTools call; absent on complete. */
  readonly request?: ToolRequest;
}

/** Adapter double: replays a script of replies in call order and records
 * every call (the request included); an Error entry rejects that call;
 * running out of replies rejects with a plain Error (a harness-kind
 * failure, never a model one). */
export class ScriptedAdapter implements LlmAdapter {
  readonly calls: ScriptedCall[] = [];

  constructor(private readonly responses: readonly ScriptedReply[]) {}

  private next(
    system: string,
    messages: readonly AdapterMessage[],
    request?: ToolRequest,
  ): ScriptedReply {
    this.calls.push({
      system,
      messages: [...messages],
      ...(request === undefined ? {} : { request }),
    });
    const reply = this.responses[this.calls.length - 1];
    if (reply === undefined) throw new Error('scripted adapter ran out of replies');
    return reply;
  }

  complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    let reply: ScriptedReply;
    try {
      reply = this.next(system, messages);
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    if (reply instanceof Error) return Promise.reject(reply);
    if (typeof reply === 'string') return Promise.resolve(reply);
    return Promise.reject(new Error('a scripted tool call on the text path'));
  }

  completeWithTools(
    system: string,
    messages: readonly AdapterMessage[],
    request: ToolRequest,
  ): Promise<Completion> {
    let reply: ScriptedReply;
    try {
      reply = this.next(system, messages, request);
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    if (reply instanceof Error) return Promise.reject(reply);
    if (typeof reply === 'string') {
      return Promise.resolve({
        kind: 'text',
        text: reply,
        message: { role: 'assistant', text: reply },
      });
    }
    const call = { id: `call-${String(this.calls.length)}`, name: reply.tool, input: reply.input };
    return Promise.resolve({
      kind: 'tool_call',
      call,
      message: { role: 'assistant', text: '', toolCall: call },
    });
  }
}
