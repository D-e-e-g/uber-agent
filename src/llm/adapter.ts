/** Provider-neutral vision-LLM boundary (PRD b2): the pipeline talks to this
 * interface only — no provider SDK types may leak past src/llm/. */

export interface VisionImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64Data: string;
}

/** One conversation turn. Images are only meaningful on user turns; the
 * retry loop replays the model's own reply as an assistant turn. */
export interface AdapterMessage {
  role: 'user' | 'assistant';
  text: string;
  images?: readonly VisionImage[];
}

export type LlmErrorKind = 'auth' | 'rate_limit' | 'malformed_response' | 'api';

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

export interface VisionAdapter {
  /** System prompt + turn list in, the model's raw text out. */
  complete(system: string, messages: readonly AdapterMessage[]): Promise<string>;
}
