export type RerankErrorCode =
  | 'rerank/invalid_request'
  | 'rerank/http_error'
  | 'rerank/invalid_response'
  | 'rerank/timeout'
  | 'rerank/aborted'
  | 'rerank/network_error';

export class RerankError extends Error {
  readonly name = 'RerankError';

  constructor(
    readonly code: RerankErrorCode,
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'APIUserAbortError';
}

export function getRerankErrorCode(error: unknown, signal?: AbortSignal): RerankErrorCode {
  if (isAbortError(error, signal)) return 'rerank/aborted';
  if (error instanceof RerankError) return error.code;
  return 'rerank/network_error';
}
