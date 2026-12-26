export type STTErrorCode =
  | 'stt/invalid_request'
  | 'stt/credentials'
  | 'stt/http_error'
  | 'stt/invalid_response'
  | 'stt/timeout'
  | 'stt/aborted'
  | 'stt/network_error';

export class STTError extends Error {
  readonly name = 'STTError';

  constructor(
    readonly code: STTErrorCode,
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function isSTTError(error: unknown): error is STTError {
  return error instanceof STTError;
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'APIUserAbortError';
}

export function getSTTErrorCode(error: unknown, signal?: AbortSignal): STTErrorCode {
  if (isAbortError(error, signal)) return 'stt/aborted';
  if (error instanceof STTError) return error.code;
  return 'stt/network_error';
}
