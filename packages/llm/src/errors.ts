import type { LLMProtocolType } from './types.js';

export type LLMErrorCode =
  | 'llm/context_window_exceeded'
  | 'llm/request_too_large'
  | 'llm/input_unsupported'
  | 'llm/response_failed'
  | 'llm/tool_arguments_invalid_json'
  | 'llm/incomplete_stream'
  | 'llm/aborted'
  | 'llm/server_error';

/** Thrown before sending a request when a message block cannot be encoded by the active protocol. */
export class LLMInputUnsupportedError extends Error {
  readonly code = 'llm/input_unsupported' as const;

  constructor(
    readonly protocol: LLMProtocolType,
    readonly messageIndex: number,
    readonly blockIndex: number,
    readonly contentType: string,
    /** Safe summary of the offending part (text snippet, URL, filename, or MIME + size; never raw base64). */
    readonly inputPreview: string,
    detail: string,
  ) {
    super(
      `${protocol} cannot encode ${contentType} at messages[${messageIndex}][${blockIndex}] (${inputPreview}): ${detail}`,
    );
    this.name = 'LLMInputUnsupportedError';
  }
}

/**
 * Thrown on HTTP 413 payload-too-large failures.
 * Kept separate from LLMContextWindowExceededError so callers do not trigger context compaction for oversized media payloads.
 */
export class LLMRequestTooLargeError extends Error {
  readonly code = 'llm/request_too_large' as const;

  constructor(
    message = 'Model API rejected the request because the payload is too large (HTTP 413). Reduce attached media count or size.',
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'LLMRequestTooLargeError';
  }
}

/** Thrown when the model API rejects a request because its total input exceeds the model context window. */
export class LLMContextWindowExceededError extends Error {
  readonly code = 'llm/context_window_exceeded' as const;

  constructor(message = 'Model context window exceeded', cause?: unknown) {
    super(message, { cause });
    this.name = 'LLMContextWindowExceededError';
  }
}

/** Thrown when a model API explicitly reports failure inside an HTTP response or SSE event stream. */
export class LLMResponseError extends Error {
  readonly code = 'llm/response_failed' as const;

  constructor(
    message: string,
    readonly protocol: LLMProtocolType,
    /** Original error code string returned by the model API (for example 'rate_limit_exceeded'), when provided. */
    readonly rawErrorCode: string | undefined,
    readonly status: number,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'LLMResponseError';
  }
}

/** Thrown when streamed tool call arguments are not valid JSON, preventing malformed tool execution. */
export class LLMToolArgumentsError extends Error {
  readonly code = 'llm/tool_arguments_invalid_json' as const;

  constructor(
    readonly protocol: LLMProtocolType,
    readonly toolCallId: string,
    readonly toolName: string,
    cause?: unknown,
  ) {
    super(`${protocol} returned invalid JSON arguments for tool "${toolName}" (call "${toolCallId}")`, { cause });
    this.name = 'LLMToolArgumentsError';
  }
}

/** Thrown when a stream closes or idles out without delivering an explicit terminal event. */
export class LLMIncompleteStreamError extends Error {
  readonly code = 'llm/incomplete_stream' as const;

  constructor(
    readonly protocol: LLMProtocolType,
    detail = 'stream ended without an explicit terminal event',
  ) {
    super(`${protocol} ${detail}`);
    this.name = 'LLMIncompleteStreamError';
  }
}

/** Maps raw SDK or provider exceptions to typed LLM errors while preserving already-classified errors. */
export function normalizeLLMError(error: unknown): Error {
  if (error instanceof LLMContextWindowExceededError) return error;
  if (isContextWindowExceeded(error)) {
    return new LLMContextWindowExceededError(readErrorMessage(error), error);
  }
  if (error instanceof LLMRequestTooLargeError) return error;
  if (readErrorStatus(error) === 413) {
    return new LLMRequestTooLargeError(undefined, error);
  }
  if (
    error instanceof LLMInputUnsupportedError
    || error instanceof LLMResponseError
    || error instanceof LLMToolArgumentsError
    || error instanceof LLMIncompleteStreamError
  ) {
    return error;
  }
  return error instanceof Error
    ? error
    : new Error(readErrorMessage(error), { cause: error });
}

export function createLLMResponseError(
  protocol: LLMProtocolType,
  message: string,
  rawErrorCode?: string | null,
  cause?: unknown,
): Error {
  const normalizedCode = rawErrorCode || undefined;
  return normalizeLLMError(
    new LLMResponseError(
      message,
      protocol,
      normalizedCode,
      statusForRawErrorCode(normalizedCode),
      cause,
    ),
  );
}

/** Maps any LLM failure to a stable business error code for usage records and turn errors. */
export function getLLMErrorCode(error: unknown, signal?: AbortSignal): LLMErrorCode {
  if (isAbortError(error, signal)) return 'llm/aborted';
  if (error instanceof LLMContextWindowExceededError) return error.code;
  if (error instanceof LLMRequestTooLargeError) return error.code;
  if (error instanceof LLMInputUnsupportedError) return error.code;
  if (error instanceof LLMResponseError) return error.code;
  if (error instanceof LLMToolArgumentsError) return error.code;
  if (error instanceof LLMIncompleteStreamError) return error.code;
  return 'llm/server_error';
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const record = asRecord(error);
  if (!record) return false;
  return record.name === 'AbortError'
    || record.name === 'APIUserAbortError'
    || record.code === 'ABORT_ERR';
}

/** Used inside catch blocks to rethrow cancellation errors before normalizeLLMError classifies them as provider errors. */
export function rethrowIfAborted(error: unknown, signal?: AbortSignal): void {
  if (!isAbortError(error, signal)) return;
  if (signal?.aborted) {
    signal.throwIfAborted();
  }
  if (error instanceof Error) throw error;
  const abortError = new Error(String(error));
  abortError.name = 'AbortError';
  throw abortError;
}

function isContextWindowExceeded(error: unknown): boolean {
  const status = readErrorStatus(error);
  const code = readErrorCode(error)?.toLowerCase();
  const message = readErrorMessage(error).toLowerCase();

  if (code && (
    code.includes('context_length')
    || code.includes('context_window')
    || code === 'prompt_too_long'
  )) {
    return true;
  }

  if (status !== 400 && status !== 413) return false;
  // HTTP 413 with a generic payload-size error is NOT a token context-window overflow;
  // only treat 400/413 as context overflow when the message explicitly indicates token/prompt/context limits.
  return message.includes('maximum context length')
    || message.includes('context_length_exceeded')
    || message.includes('context window')
    || message.includes('prompt is too long')
    || message.includes('prompt_too_long')
    || message.includes('exceeds the limit');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function readErrorStatus(error: unknown): number {
  const record = asRecord(error);
  if (!record) return 0;
  if (typeof record.status === 'number' && Number.isFinite(record.status)) return record.status;
  if (typeof record.statusCode === 'number' && Number.isFinite(record.statusCode)) return record.statusCode;
  return 0;
}

function readErrorCode(error: unknown): string | undefined {
  const record = asRecord(error);
  if (!record) return undefined;
  for (const candidate of [record.rawErrorCode, record.code, asRecord(record.error)?.code]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  const record = asRecord(error);
  if (record) {
    if (typeof record.message === 'string' && record.message.length > 0) return record.message;
    const nestedError = asRecord(record.error);
    if (typeof nestedError?.message === 'string' && nestedError.message.length > 0) {
      return nestedError.message;
    }
  }
  return String(error);
}

function statusForRawErrorCode(rawErrorCode: string | undefined): number {
  if (!rawErrorCode) return 500;
  if (rawErrorCode === 'rate_limit_exceeded') return 429;
  if (rawErrorCode === 'server_error' || rawErrorCode === 'vector_store_timeout') return 503;
  if (
    rawErrorCode.startsWith('invalid_')
    || rawErrorCode.startsWith('unsupported_')
    || rawErrorCode === 'prompt_too_long'
    || rawErrorCode.includes('context_length')
    || rawErrorCode.includes('context_window')
  ) {
    return 400;
  }
  return 500;
}
