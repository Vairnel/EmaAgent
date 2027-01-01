import {
  getLLMErrorCode,
  isAbortError,
  LLMIncompleteStreamError,
} from './errors.js';
import type {
  AssistantBlock,
  LLMComplete,
  LLMCompletion,
  LLMConfig,
  LLMProtocolType,
  LLMRequest,
  LLMStopReason,
  LLMStream,
  LLMStreamEvent,
} from './types.js';
import {
  hasLLMTokenUsage,
  type LLMCallStatus,
  type LLMTokenUsage,
} from './usage.js';
import { validateProtocolInput } from './validate-input.js';

export {
  createLLMResponseError,
  getLLMErrorCode,
  isAbortError,
  LLMContextWindowExceededError,
  LLMIncompleteStreamError,
  LLMInputUnsupportedError,
  LLMRequestTooLargeError,
  LLMResponseError,
  LLMToolArgumentsError,
  normalizeLLMError,
  rethrowIfAborted,
} from './errors.js';
export type { LLMErrorCode } from './errors.js';
export { isSameModelIdentity } from './types.js';
export type {
  AssistantBlock,
  ContentPart,
  LLMComplete,
  LLMCompletion,
  LLMConfig,
  LLMProtocol,
  LLMProtocolType,
  LLMRequest,
  LLMStopReason,
  LLMStream,
  LLMStreamEvent,
  LLMTool,
  LLMToolChoice,
  Message,
  ModelIdentity,
  SystemMessage,
  ThinkingMode,
  ThinkingReplay,
  ToolResultBlock,
  ToolResultContentPart,
  UserBlock,
} from './types.js';
export {
  estimateRequestTokens,
  estimateTextTokens,
} from './estimate.js';
export type { EstimateRequestTokensInput } from './estimate.js';

export {
  createLLMTokenUsage,
  hasLLMTokenUsage,
  mergeLLMTokenUsage,
} from './usage.js';
export type {
  LLMCallStatus,
  LLMTokenUsage,
  LLMUsageDetail,
} from './usage.js';

/** Abort any model stream if 5 consecutive minutes pass without receiving an event from the model API. */
export const STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * Creates a reusable streaming LLM handle bound to one LLMConfig.
 * The underlying SDK client is initialized lazily on first call and reused across requests.
 */
export function createLLMStream(config: LLMConfig): LLMStream {
  if (!config.modelId.trim()) {
    throw new TypeError('LLM modelId must not be empty');
  }
  const frozenConfig: LLMConfig = { ...config };
  // Shared init promise prevents concurrent first calls from constructing duplicate SDK clients.
  let protocolStreamPromise: Promise<LLMStream> | undefined;

  async function* executeStream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    const startedAt = Date.now();
    let finalUsage: LLMTokenUsage | undefined;
    let status: LLMCallStatus = 'completed';
    let errorCode: ReturnType<typeof getLLMErrorCode> | undefined;
    let finishedNormally = false;

    const idleAbort = new AbortController();
    const effectiveSignal = request.signal
      ? AbortSignal.any([request.signal, idleAbort.signal])
      : idleAbort.signal;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdleTimer = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleAbort.abort(
          new LLMIncompleteStreamError(
            frozenConfig.protocol.type,
            `stream timed out after ${STREAM_IDLE_TIMEOUT_MS}ms without receiving an event`,
          ),
        );
      }, STREAM_IDLE_TIMEOUT_MS);
    };

    let iterator: AsyncIterator<LLMStreamEvent> | undefined;
    let iteratorDone = false;

    try {
      request.signal?.throwIfAborted();
      protocolStreamPromise ??= loadProtocolStream(frozenConfig);
      const protocolStream = await protocolStreamPromise;
      request.signal?.throwIfAborted();

      const effectiveRequest: LLMRequest = { ...request, signal: effectiveSignal };
      iterator = protocolStream(effectiveRequest)[Symbol.asyncIterator]();

      while (true) {
        // Count idle time only while waiting on the model API, not while the caller processes a yielded event.
        armIdleTimer();
        const step = await iterator.next();
        clearTimeout(idleTimer);
        if (step.done) {
          iteratorDone = true;
          break;
        }
        const event = step.value;
        if (event.type === 'done' && hasLLMTokenUsage(event.usage)) {
          finalUsage = event.usage;
        }
        yield event;
      }
      finishedNormally = true;
    } catch (error) {
      clearTimeout(idleTimer);
      let finalError: unknown = error;
      // Distinguish internal idle-timeout abort from caller cancellation so status is 'failed', not 'cancelled'.
      if (idleAbort.signal.aborted && !request.signal?.aborted) {
        finalError = idleAbort.signal.reason instanceof LLMIncompleteStreamError
          ? idleAbort.signal.reason
          : new LLMIncompleteStreamError(
              frozenConfig.protocol.type,
              `stream timed out after ${STREAM_IDLE_TIMEOUT_MS}ms without receiving an event`,
            );
      }
      const aborted = isAbortError(finalError, request.signal);
      status = aborted ? 'cancelled' : 'failed';
      errorCode = getLLMErrorCode(finalError, request.signal);
      throw finalError;
    } finally {
      clearTimeout(idleTimer);
      if (iterator && !iteratorDone) {
        try {
          await iterator.return?.();
        } catch {
          // Ignore cleanup errors when closing an aborted or broken stream iterator.
        }
      }
      // Consumer broke out of for-await early without throwing.
      if (!finishedNormally && status === 'completed') {
        status = 'cancelled';
        errorCode = 'llm/aborted';
      }
      if (request.onUsage) {
        try {
          request.onUsage({
            providerId: frozenConfig.providerId,
            modelId: frozenConfig.modelId,
            protocol: frozenConfig.protocol.type,
            ...(frozenConfig.thinkingMode !== undefined ? { thinkingMode: frozenConfig.thinkingMode } : {}),
            status,
            ...(finalUsage ? { usage: finalUsage } : {}),
            startedAt,
            durationMs: Date.now() - startedAt,
            ...(errorCode ? { errorCode } : {}),
          });
        } catch {
          // Accounting callback failures must never turn a completed model response into a failed call.
        }
      }
    }
  }

  return (request: LLMRequest): AsyncIterable<LLMStreamEvent> => {
    validateProtocolInput(frozenConfig.protocol.type, request.messages);
    return executeStream(request);
  };
}

/**
 * Creates a completion handle that always runs over createLLMStream underneath and assembles
 * all events into a single LLMCompletion. Streaming underneath avoids SDK rejections on large
 * max_tokens or thinking requests (such as Anthropic's non-streaming timeout guard).
 */
export function createLLMCompletion(config: LLMConfig): LLMComplete {
  const streamLLM = createLLMStream(config);
  const protocolType = config.protocol.type;
  return async (request) => collectStreamToCompletion(streamLLM(request), protocolType, request.signal);
}

/** Dynamically imports only the active protocol SDK so startup does not load unused vendor SDKs. */
async function loadProtocolStream(config: LLMConfig): Promise<LLMStream> {
  switch (config.protocol.type) {
    case 'completions': {
      const { createCompletionsProtocol } = await import('./protocols/completions.js');
      return createCompletionsProtocol({ ...config, protocol: config.protocol });
    }
    case 'responses': {
      const { createResponsesProtocol } = await import('./protocols/responses.js');
      return createResponsesProtocol({ ...config, protocol: config.protocol });
    }
    case 'anthropic': {
      const { createAnthropicProtocol } = await import('./protocols/anthropic.js');
      return createAnthropicProtocol({ ...config, protocol: config.protocol });
    }
    case 'gemini': {
      const { createGeminiProtocol } = await import('./protocols/gemini.js');
      return createGeminiProtocol({ ...config, protocol: config.protocol });
    }
  }
}

/** Collects one stream into a complete LLMCompletion. */
async function collectStreamToCompletion(
  stream: AsyncIterable<LLMStreamEvent>,
  protocol: LLMProtocolType,
  signal?: AbortSignal,
): Promise<LLMCompletion> {
  const blocksByIndex = new Map<number, AssistantBlock>();
  const thinkingTextByIndex = new Map<number, string>();
  let usage: LLMTokenUsage = { inputTokens: 0, outputTokens: 0 };
  let stopReason: LLMStopReason | undefined;

  for await (const event of stream) {
    signal?.throwIfAborted();
    switch (event.type) {
      case 'text_delta': {
        const previous = blocksByIndex.get(event.blockIndex);
        const text = previous?.type === 'text' ? previous.text : '';
        blocksByIndex.set(event.blockIndex, { type: 'text', text: text + event.delta });
        break;
      }
      case 'thinking_delta': {
        const text = (thinkingTextByIndex.get(event.blockIndex) ?? '') + event.delta;
        thinkingTextByIndex.set(event.blockIndex, text);
        blocksByIndex.set(event.blockIndex, { type: 'thinking', text });
        break;
      }
      case 'thinking_completed': {
        const text = thinkingTextByIndex.get(event.blockIndex);
        // OpenAI Responses can emit an encrypted reasoning block with no visible summary text; preserve it when replay exists.
        if (text !== undefined || event.replay !== undefined) {
          blocksByIndex.set(event.blockIndex, {
            type: 'thinking',
            ...(text !== undefined ? { text } : {}),
            ...(event.replay !== undefined ? { replay: event.replay } : {}),
          });
        }
        thinkingTextByIndex.delete(event.blockIndex);
        break;
      }
      case 'tool_call_delta':
        // The protocol parses full arguments and emits tool_call_completed; avoid reparsing partial JSON here.
        break;
      case 'tool_call_completed':
        blocksByIndex.set(event.blockIndex, {
          type: 'tool_call',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        break;
      case 'done':
        stopReason = event.stopReason;
        usage = event.usage;
        break;
    }
  }

  signal?.throwIfAborted();
  if (!stopReason) {
    throw new LLMIncompleteStreamError(protocol);
  }
  const blocks = [...blocksByIndex]
    .sort(([left], [right]) => left - right)
    .map(([, block]) => block);
  return { blocks, stopReason, usage };
}
