export type TTSErrorCode =
  | 'tts/invalid_request'
  | 'tts/invalid_response'
  | 'tts/unsupported_model'
  | 'tts/unsupported_voice'
  | 'tts/voice_not_found'
  | 'tts/credentials'
  | 'tts/reference_audio_missing'
  | 'tts/network'
  | 'tts/provider_error'
  | 'tts/timeout'
  | 'tts/aborted'
  | 'tts/resource_exhausted';

export class TTSError extends Error {
  readonly name = 'TTSError';

  constructor(
    readonly code: TTSErrorCode,
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function isTTSError(error: unknown): error is TTSError {
  return error instanceof TTSError;
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof TTSError && error.code === 'tts/aborted') return true;
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'APIUserAbortError';
}

export function getTTSErrorCode(error: unknown, signal?: AbortSignal): TTSErrorCode {
  if (isAbortError(error, signal)) return 'tts/aborted';
  if (error instanceof TTSError) return error.code;
  return 'tts/network';
}

export function ttsErrorFromHttp(status: number, bodyText: string): TTSError {
  const excerpt = bodyText.trim().slice(0, 500);
  const message = `TTS API returned HTTP ${status}${excerpt ? `: ${excerpt}` : ''}`;
  if (status === 401 || status === 403) {
    return new TTSError('tts/credentials', message, status);
  }
  if ((status === 400 || status === 404 || status === 422) && isVoiceNotFoundMessage(excerpt)) {
    return new TTSError('tts/voice_not_found', message, status);
  }
  if (status === 404) {
    return new TTSError('tts/unsupported_model', message, status);
  }
  if (status === 413) {
    return new TTSError('tts/resource_exhausted', message, status);
  }
  if (status === 400 || status === 422) {
    return new TTSError('tts/invalid_request', message, status);
  }
  return new TTSError('tts/provider_error', message, status);
}

/** Classifies a protocol-level error message (such as DashScope WebSocket failure events) into a TTSError. */
export function ttsErrorFromProviderMessage(message: string): TTSError {
  const lower = message.toLowerCase();
  if (lower.includes('auth') || lower.includes('unauthorized') || lower.includes('invalid api key')) {
    return new TTSError('tts/credentials', message);
  }
  if (isVoiceNotFoundMessage(message)) {
    return new TTSError('tts/voice_not_found', message);
  }
  return new TTSError('tts/provider_error', message);
}

export function ttsErrorFromNetwork(error: unknown, signal?: AbortSignal): TTSError {
  if (isAbortError(error, signal)) {
    return new TTSError('tts/aborted', 'TTS request was aborted', undefined, { cause: error });
  }
  if (error instanceof TTSError) {
    return error;
  }
  return new TTSError(
    'tts/network',
    error instanceof Error ? error.message : 'TTS network request failed',
    undefined,
    { cause: error },
  );
}

export async function readHttpErrorBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

/**
 * Detects explicit provider errors indicating a cloud-registered voice ID no longer exists or is invalid,
 * allowing callers with persistent voice registration caches to re-enroll once without retrying unrelated 400s.
 */
function isVoiceNotFoundMessage(message: string): boolean {
  const lower = message.toLowerCase();
  if (!lower.includes('voice')) return false;
  return (
    lower.includes('not found')
    || lower.includes('not exist')
    || lower.includes('invalid voice')
    || lower.includes('unknown voice')
    || lower.includes('deleted')
    || lower.includes('expired')
  );
}
