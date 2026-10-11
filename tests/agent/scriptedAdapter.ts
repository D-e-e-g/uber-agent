import type { AdapterMessage, LlmAdapter } from '../../src/llm/adapter.js';

/** Adapter double: replays a script of replies in call order and records
 * every call; an Error entry rejects that call; running out of replies
 * rejects with a plain Error (a harness-kind failure, never a model one). */
export class ScriptedAdapter implements LlmAdapter {
  readonly calls: { system: string; messages: readonly AdapterMessage[] }[] = [];

  constructor(private readonly responses: readonly (string | Error)[]) {}

  complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    this.calls.push({ system, messages: [...messages] });
    const reply = this.responses[this.calls.length - 1];
    if (reply === undefined) {
      return Promise.reject(new Error('scripted adapter ran out of replies'));
    }
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  }
}
