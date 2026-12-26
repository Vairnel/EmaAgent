import { getSTTErrorCode, isAbortError, STTError } from './errors.js';
import type { STT, STTConfig, STTRequest, STTResult, STTSegment } from './types.js';
import type { STTCallStatus, STTTokenUsage } from './usage.js';

export { getSTTErrorCode, isAbortError, isSTTError, STTError } from './errors.js';
export type { STTErrorCode } from './errors.js';
export type {
  STT,
  STTConfig,
  STTRequest,
  STTResult,
  STTSegment,
} from './types.js';
export type { STTCallStatus, STTTokenUsage, STTUsageDetail } from './usage.js';

/** Default per-request timeout protecting callers that do not supply a tighter AbortSignal. */
export const STT_REQUEST_TIMEOUT_MS = 60_000;

interface RawTranscriptionResponse {
  text?: unknown;
  duration?: unknown;
  segments?: Array<{ start?: unknown; end?: unknown; text?: unknown }>;
  usage?: {
    type?: unknown;
    seconds?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
    total_tokens?: unknown;
    input_token_details?: {
      audio_tokens?: unknown;
      text_tokens?: unknown;
    };
  };
}

/**
 * Creates a reusable STT handle speaking the OpenAI-compatible POST ${baseUrl}/audio/transcriptions format
 * (used by OpenAI, SiliconFlow, Groq, Fireworks, Together, whisper.cpp, faster-whisper-server, and Speaches).
 */
export function createSTT(config: STTConfig): STT {
  const modelId = config.modelId.trim();
  if (!modelId) {
    throw new STTError('stt/invalid_request', 'STT modelId must not be empty');
  }
  const baseUrl = config.baseUrl.trim().replace(/\/+$/u, '');
  if (!baseUrl) {
    throw new STTError('stt/invalid_request', 'STT baseUrl must not be empty');
  }

  const headers: Record<string, string> = {};
  if (config.headers) {
    for (const [key, value] of Object.entries(config.headers)) {
      // Never forward a manual Content-Type on multipart uploads; fetch must generate the boundary header.
      if (key.toLowerCase() === 'content-type') continue;
      headers[key] = value;
    }
  }
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }
  const extraBody = config.extraBody ? { ...config.extraBody } : undefined;

  return async (request) => {
    validateRequest(request);

    const startedAt = Date.now();
    const audioBytes = request.audio.byteLength;
    let status: STTCallStatus = 'completed';
    let errorCode: ReturnType<typeof getSTTErrorCode> | undefined;
    let audioSeconds: number | undefined;
    let finalUsage: STTTokenUsage | undefined;

    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), STT_REQUEST_TIMEOUT_MS);
    const effectiveSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      request.signal?.throwIfAborted();
      const form = buildTranscriptionForm(modelId, request, extraBody);
      const result = await sendTranscriptionRequest(
        `${baseUrl}/audio/transcriptions`,
        headers,
        form,
        effectiveSignal,
      );
      audioSeconds = result.durationSeconds;
      finalUsage = result.usage;
      return result;
    } catch (error) {
      let finalError: unknown = error;
      if (timeoutController.signal.aborted && !request.signal?.aborted) {
        finalError = new STTError(
          'stt/timeout',
          `STT request timed out after ${STT_REQUEST_TIMEOUT_MS}ms`,
          undefined,
          { cause: error },
        );
      }
      const aborted = isAbortError(finalError, request.signal);
      status = aborted ? 'cancelled' : 'failed';
      errorCode = getSTTErrorCode(finalError, request.signal);
      throw finalError;
    } finally {
      clearTimeout(timeoutId);
      if (request.onUsage) {
        try {
          request.onUsage({
            providerId: config.providerId,
            modelId,
            status,
            audioBytes,
            ...(audioSeconds !== undefined ? { audioSeconds } : {}),
            ...(finalUsage ? { usage: finalUsage } : {}),
            startedAt,
            durationMs: Date.now() - startedAt,
            ...(errorCode ? { errorCode } : {}),
          });
        } catch {
          // Accounting failures must never turn a completed transcription into an error.
        }
      }
    }
  };
}

function validateRequest(request: STTRequest): void {
  if (request.audio.byteLength === 0) {
    throw new STTError('stt/invalid_request', 'STT audio must not be empty');
  }
  if (!request.mimeType.trim()) {
    throw new STTError('stt/invalid_request', 'STT mimeType must not be empty');
  }
}

function buildTranscriptionForm(
  modelId: string,
  request: STTRequest,
  extraBody: Readonly<Record<string, unknown>> | undefined,
): FormData {
  const form = new FormData();
  const cleanMimeType = normalizeMimeType(request.mimeType);
  const resolvedFilename = request.filename?.trim() || inferFilename(cleanMimeType);

  form.append(
    'file',
    new Blob([toArrayBuffer(request.audio)], { type: cleanMimeType }),
    resolvedFilename,
  );
  form.append('model', modelId);

  // Do not force response_format=verbose_json or timestamp_granularities:
  // OpenAI gpt-4o-transcribe and SiliconFlow Qwen3-ASR reject verbose_json with HTTP 400.
  const language = request.language?.trim();
  if (language) {
    form.append('language', language);
  }
  const prompt = request.prompt?.trim();
  if (prompt) {
    form.append('prompt', prompt);
  }

  if (extraBody) {
    for (const [key, value] of Object.entries(extraBody)) {
      if (key === 'file' || key === 'model' || value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item === undefined || item === null) continue;
          form.append(key, stringifyFormValue(item));
        }
        continue;
      }
      form.append(key, stringifyFormValue(value));
    }
  }

  return form;
}

async function sendTranscriptionRequest(
  url: string,
  headers: Record<string, string>,
  form: FormData,
  signal: AbortSignal,
): Promise<STTResult> {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: form,
    signal,
  });

  if (!response.ok) {
    const excerpt = (await response.text().catch(() => '')).trim().slice(0, 500);
    const code = response.status === 401 || response.status === 403
      ? 'stt/credentials'
      : 'stt/http_error';
    throw new STTError(
      code,
      `STT API returned HTTP ${response.status}${excerpt ? `: ${excerpt}` : ''}`,
      response.status,
    );
  }

  let body: RawTranscriptionResponse;
  try {
    body = await response.json() as RawTranscriptionResponse;
  } catch (error) {
    throw new STTError(
      'stt/invalid_response',
      'STT API returned invalid JSON',
      response.status,
      { cause: error },
    );
  }

  if (!body || typeof body !== 'object' || typeof body.text !== 'string') {
    throw new STTError('stt/invalid_response', 'STT API response is missing text');
  }

  const segments = parseSegments(body.segments);
  const { usage, durationSeconds } = parseUsageAndDuration(body, segments);

  return {
    text: body.text,
    ...(segments ? { segments } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(usage ? { usage } : {}),
  };
}

function parseSegments(rawSegments: RawTranscriptionResponse['segments']): STTSegment[] | undefined {
  if (rawSegments === undefined) return undefined;
  if (!Array.isArray(rawSegments)) {
    throw new STTError('stt/invalid_response', 'STT API segments must be an array');
  }

  return rawSegments.map((segment) => {
    if (
      !segment
      || typeof segment.start !== 'number'
      || typeof segment.end !== 'number'
      || typeof segment.text !== 'string'
      || !Number.isFinite(segment.start)
      || !Number.isFinite(segment.end)
      || segment.start < 0
      || segment.end < segment.start
    ) {
      throw new STTError('stt/invalid_response', 'STT API returned malformed segment');
    }
    return {
      startMs: Math.round(segment.start * 1_000),
      endMs: Math.round(segment.end * 1_000),
      text: segment.text,
    };
  });
}

function parseUsageAndDuration(
  body: RawTranscriptionResponse,
  segments: readonly STTSegment[] | undefined,
): { usage?: STTTokenUsage; durationSeconds?: number } {
  let usage: STTTokenUsage | undefined;
  let usageDurationSeconds: number | undefined;

  if (body.usage && typeof body.usage === 'object') {
    if (body.usage.type === 'tokens') {
      const inputTokens = body.usage.input_tokens;
      const outputTokens = body.usage.output_tokens;
      if (isNonNegativeInt(inputTokens) && isNonNegativeInt(outputTokens)) {
        const totalTokens = isNonNegativeInt(body.usage.total_tokens) ? body.usage.total_tokens : undefined;
        const audioInputTokens = isNonNegativeInt(body.usage.input_token_details?.audio_tokens)
          ? body.usage.input_token_details.audio_tokens
          : undefined;
        const textInputTokens = isNonNegativeInt(body.usage.input_token_details?.text_tokens)
          ? body.usage.input_token_details.text_tokens
          : undefined;
        usage = {
          inputTokens,
          outputTokens,
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(audioInputTokens !== undefined ? { audioInputTokens } : {}),
          ...(textInputTokens !== undefined ? { textInputTokens } : {}),
        };
      }
    } else if (body.usage.type === 'duration' && isNonNegativeFinite(body.usage.seconds)) {
      usageDurationSeconds = body.usage.seconds;
    }
  }

  const topLevelDuration = isNonNegativeFinite(body.duration) ? body.duration : undefined;
  const lastSegmentEndMs = segments?.reduce((max, item) => Math.max(max, item.endMs), 0) ?? 0;
  const segmentDuration = lastSegmentEndMs > 0 ? lastSegmentEndMs / 1_000 : undefined;

  const durationSeconds = usageDurationSeconds ?? topLevelDuration ?? segmentDuration;
  return {
    ...(usage ? { usage } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  };
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeMimeType(rawMimeType: string): string {
  // Strip optional parameters such as ";codecs=opus" from browser MediaRecorder MIME strings.
  const base = rawMimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return base || 'application/octet-stream';
}

function inferFilename(mimeType: string): string {
  if (mimeType.includes('wav')) return 'audio.wav';
  if (mimeType.includes('webm')) return 'audio.webm';
  if (mimeType.includes('mp3') || mimeType.includes('mpeg')) return 'audio.mp3';
  if (mimeType.includes('ogg')) return 'audio.ogg';
  if (mimeType.includes('flac')) return 'audio.flac';
  if (mimeType.includes('m4a') || mimeType.includes('mp4')) return 'audio.m4a';
  return 'audio.bin';
}

function stringifyFormValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function toArrayBuffer(audio: Uint8Array): ArrayBuffer {
  if (
    audio.buffer instanceof ArrayBuffer
    && audio.byteOffset === 0
    && audio.byteLength === audio.buffer.byteLength
  ) {
    return audio.buffer;
  }
  return audio.slice().buffer;
}
