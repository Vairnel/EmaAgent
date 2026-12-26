export type EmbedErrorCode =
  | 'embed/invalid_request'
  | 'embed/http_error'
  | 'embed/invalid_response'
  | 'embed/timeout'
  | 'embed/aborted'
  | 'embed/network_error';

export class EmbedError extends Error {
  readonly name = 'EmbedError';

  constructor(
    readonly code: EmbedErrorCode,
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

export function getEmbedErrorCode(error: unknown, signal?: AbortSignal): EmbedErrorCode {
  if (isAbortError(error, signal)) return 'embed/aborted';
  if (error instanceof EmbedError) return error.code;
  return 'embed/network_error';
}
