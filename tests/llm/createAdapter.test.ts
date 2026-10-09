import { describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '../../src/llm/anthropic.js';
import { createAdapter } from '../../src/llm/createAdapter.js';
import { GrokAdapter } from '../../src/llm/grok.js';

// Not a credential: any non-empty string satisfies the factory.
const PLACEHOLDER_KEY = 'placeholder';

describe('createAdapter', () => {
  it('builds a GrokAdapter for grok-prefixed models from XAI_API_KEY', () => {
    expect(createAdapter('grok-4.5', { XAI_API_KEY: PLACEHOLDER_KEY })).toBeInstanceOf(GrokAdapter);
  });

  it('builds an AnthropicAdapter for claude-prefixed models from ANTHROPIC_API_KEY', () => {
    expect(createAdapter('claude-opus-4-8', { ANTHROPIC_API_KEY: PLACEHOLDER_KEY })).toBeInstanceOf(
      AnthropicAdapter,
    );
  });

  it('refuses a grok model without XAI_API_KEY, naming the variable', () => {
    expect(() => createAdapter('grok-4.5', {})).toThrow(/XAI_API_KEY/);
  });

  it('refuses a claude model without ANTHROPIC_API_KEY, naming the variable', () => {
    expect(() => createAdapter('claude-opus-4-8', {})).toThrow(/ANTHROPIC_API_KEY/);
  });

  it('refuses an unknown model id, naming the id and the accepted prefixes', () => {
    // Arrange: both keys present, so only the id itself can cause the refusal.
    const bothKeys = { XAI_API_KEY: PLACEHOLDER_KEY, ANTHROPIC_API_KEY: PLACEHOLDER_KEY };

    // Act
    const build = () => createAdapter('gork-4.6', bothKeys);

    // Assert
    expect(build).toThrow(/"gork-4\.6"/);
    expect(build).toThrow(/grok-\*/);
    expect(build).toThrow(/claude-\*/);
  });
});
