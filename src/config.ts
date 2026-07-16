import os from 'node:os';
import path from 'node:path';

export const CAPTURE_ROOT = path.join(
  os.homedir(),
  'Library/Mobile Documents/com~apple~CloudDocs/UberCaptures',
);

// Extractor model (PRD b2: the model is config, never a code dependency).
// Decision 2026-07-03: claude-opus-4-8. Override per run via env when testing
// cheaper or newer models against the golden eval.
export const LLM_MODEL = process.env.UBER_AGENT_LLM_MODEL ?? 'claude-opus-4-8';
