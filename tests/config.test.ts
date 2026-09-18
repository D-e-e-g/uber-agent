import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MODEL_ENV_KEY = 'UBER_AGENT_LLM_MODEL';

// config.ts reads process.env at module load, so each case resets the module
// registry and re-imports to observe the env it just arranged.
describe('config LLM_MODEL', () => {
  const savedModelEnv = process.env[MODEL_ENV_KEY];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (savedModelEnv === undefined) {
      delete process.env[MODEL_ENV_KEY];
    } else {
      process.env[MODEL_ENV_KEY] = savedModelEnv;
    }
  });

  it('defaults to grok-4.6 when UBER_AGENT_LLM_MODEL is unset', async () => {
    delete process.env[MODEL_ENV_KEY];

    const { LLM_MODEL } = await import('../src/config.js');

    expect(LLM_MODEL).toBe('grok-4.6');
  });

  it('falls back to the default when UBER_AGENT_LLM_MODEL is set but empty', async () => {
    process.env[MODEL_ENV_KEY] = '';

    const { LLM_MODEL } = await import('../src/config.js');

    expect(LLM_MODEL).toBe('grok-4.6');
  });

  it('uses UBER_AGENT_LLM_MODEL as an override when set', async () => {
    process.env[MODEL_ENV_KEY] = 'grok-4.5';

    const { LLM_MODEL } = await import('../src/config.js');

    expect(LLM_MODEL).toBe('grok-4.5');
  });
});

describe('config market', () => {
  it('places the market point inside New York City with its clock in America/New_York', async () => {
    const { MARKET_LATITUDE, MARKET_LONGITUDE, MARKET_TIMEZONE } = await import('../src/config.js');

    expect(MARKET_LATITUDE).toBeGreaterThan(40.5);
    expect(MARKET_LATITUDE).toBeLessThan(40.95);
    expect(MARKET_LONGITUDE).toBeGreaterThan(-74.3);
    expect(MARKET_LONGITUDE).toBeLessThan(-73.7);
    expect(MARKET_TIMEZONE).toBe('America/New_York');
  });
});
