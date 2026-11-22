import { boundedModelText, MAX_REPLY_ATTEMPTS } from '../agent/protocol.js';
import {
  LlmError,
  type AdapterMessage,
  type Completion,
  type LlmAdapter,
  type ModelCallRecord,
} from '../llm/adapter.js';
import { BRIEF_TOOL, BRIEF_TOOL_NAME, checkBrief, type Brief, type BriefCheck } from './brief.js';
import { BRIEF_SYSTEM_PROMPT, briefFeedbackOf } from './briefPrompt.js';
import { sheetTextOf, type FactSheet } from './factSheet.js';

// The writing loop (M6 PR 2): the fact sheet goes to the model once, with
// one tool and no query; a reply that fails a check is sent back with every
// reason, at most MAX_REPLY_ATTEMPTS tries (the chat's own limit). The
// loop never throws for the model's sake: three failed replies or a
// provider error come back as a named failure, so the caller can print the
// numbers report with the reason (his K1). A failure that is not the
// provider's (a bug) is thrown as it is.

/** A provider's message can quote what the model wrote (a tool name it
 * made up): it is carried as model text, control characters dropped and
 * cut. */
const MAX_PROVIDER_MESSAGE_CHARACTERS = 160;

export interface WriteBriefOptions {
  readonly adapter: LlmAdapter;
  readonly sheet: FactSheet;
  readonly maxAttempts?: number;
}

/** What every outcome carries for the record: why each failed reply was
 * sent back, and the calls the provider reported (tokens, stop reason). */
interface WriteRecord {
  readonly rejections: readonly (readonly string[])[];
  readonly calls: readonly ModelCallRecord[];
}

export type WriteOutcome =
  | ({ readonly kind: 'written'; readonly brief: Brief } & WriteRecord)
  | ({ readonly kind: 'failed'; readonly reason: string } & WriteRecord);

interface LoopState extends WriteRecord {
  readonly messages: readonly AdapterMessage[];
}

function judge(completion: Completion, sheet: FactSheet): BriefCheck {
  if (completion.kind === 'text') {
    return {
      ok: false,
      problems: [`the reply made no tool call: reply with one ${BRIEF_TOOL_NAME} call`],
    };
  }
  if (completion.call.name !== BRIEF_TOOL_NAME) {
    return {
      ok: false,
      problems: [`the reply called "${completion.call.name}": the only tool is ${BRIEF_TOOL_NAME}`],
    };
  }
  return checkBrief(completion.call.input, sheet);
}

/** The feedback as the turn after the model's: the tool's own refusal when
 * it made a call, plain text when it made none. */
function feedbackTurn(completion: Completion, problems: readonly string[]): AdapterMessage {
  const content = briefFeedbackOf(problems);
  if (completion.kind === 'text') return { role: 'user', text: content };
  return {
    role: 'user',
    text: '',
    toolResult: { callId: completion.call.id, content, isError: true },
  };
}

function recordsOf(record: ModelCallRecord | null | undefined): readonly ModelCallRecord[] {
  return record === null || record === undefined ? [] : [record];
}

/** Word one week's plain summary from its fact sheet. */
export async function writeBrief(options: WriteBriefOptions): Promise<WriteOutcome> {
  const { adapter, sheet } = options;
  const maxAttempts = options.maxAttempts ?? MAX_REPLY_ATTEMPTS;
  let state: LoopState = {
    messages: [{ role: 'user', text: sheetTextOf(sheet) }],
    rejections: [],
    calls: [],
  };
  while (state.rejections.length < maxAttempts) {
    let completion: Completion;
    try {
      completion = await adapter.completeWithTools(BRIEF_SYSTEM_PROMPT, state.messages, {
        tools: [BRIEF_TOOL],
      });
    } catch (error: unknown) {
      if (!(error instanceof LlmError)) throw error;
      return {
        kind: 'failed',
        reason: `the model step failed (${boundedModelText(error.message, MAX_PROVIDER_MESSAGE_CHARACTERS)})`,
        rejections: state.rejections,
        calls: [...state.calls, ...recordsOf(error.record)],
      };
    }
    const calls = [...state.calls, ...recordsOf(completion.record)];
    const check = judge(completion, sheet);
    if (check.ok) {
      return { kind: 'written', brief: check.brief, rejections: state.rejections, calls };
    }
    state = {
      messages: [...state.messages, completion.message, feedbackTurn(completion, check.problems)],
      rejections: [...state.rejections, check.problems],
      calls,
    };
  }
  return {
    kind: 'failed',
    reason: `the model wrote a summary that failed its checks ${String(state.rejections.length)} times`,
    rejections: state.rejections,
    calls: state.calls,
  };
}
