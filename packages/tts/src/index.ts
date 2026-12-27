import { PCM_SAMPLE_BYTES } from './audio/pcm.js';
import { getTTSErrorCode, isAbortError, TTSError } from './errors.js';
import { createDashscopeTTSProtocol } from './protocols/dashscope/index.js';
import { createGptSoVitsTTSProtocol } from './protocols/gpt-sovits.js';
import { createSiliconFlowTTSProtocol } from './protocols/siliconflow.js';
import type {
  PCMAudioFormat,
  TTS,
  TTSConfig,
  TTSEvent,
  TTSRequest,
} from './types.js';
import type { TTSCallStatus } from './usage.js';

export { createPCMWavHeader, packPCMWav } from './audio/wav.js';
export { getTTSErrorCode, isAbortError, isTTSError, TTSError } from './errors.js';
export type { TTSErrorCode } from './errors.js';
export type {
  PCMAudioFormat,
  TTS,
  TTSConfig,
  TTSEvent,
  TTSLocalVoice,
  TTSProtocol,
  TTSProviderVoice,
  TTSRequest,
  TTSVoice,
  TTSVoiceSource,
} from './types.js';
export type { TTSCallStatus, TTSUsageDetail } from './usage.js';

/** Default timeout for a single synthesis call protecting callers that do not pass a tighter AbortSignal. */
export const TTS_SYNTHESIS_TIMEOUT_MS = 120_000;

/**
 * Creates a reusable stateless TTS function bound to one provider, protocol, and model.
 * Streams aligned PCM16LE audio events; cloud voice upload and deletion live in @ema-agent/providers.
 */
export function createTTS(config: TTSConfig): TTS {
  const modelId = config.modelId.trim();
  if (!modelId) {
    throw new TTSError('tts/invalid_request', 'TTS modelId must not be empty');
  }
  const baseUrl = config.baseUrl.trim().replace(/\/+$/u, '');
  if (!baseUrl) {
    throw new TTSError('tts/invalid_request', 'TTS baseUrl must not be empty');
  }

  const normalizedConfig: TTSConfig = { ...config, modelId, baseUrl };
  const speak = createProtocol(normalizedConfig);

  return (request: TTSRequest): AsyncIterable<TTSEvent> => {
    validateRequest(request);
    return streamSpeech(normalizedConfig, speak, request);
  };
}

function createProtocol(config: TTSConfig): TTS {
  switch (config.protocol) {
    case 'siliconflow':
      return createSiliconFlowTTSProtocol(config);
    case 'dashscope':
      return createDashscopeTTSProtocol(config);
    case 'gpt-sovits':
      return createGptSoVitsTTSProtocol(config);
  }
}

function validateRequest(request: TTSRequest): void {
  if (!request.text.trim()) {
    throw new TTSError('tts/invalid_request', 'TTS text must not be empty');
  }
  if (request.speed !== undefined && (!Number.isFinite(request.speed) || request.speed <= 0)) {
    throw new TTSError('tts/invalid_request', 'TTS speed must be a finite positive number');
  }
}

async function* streamSpeech(
  config: TTSConfig,
  speak: TTS,
  request: TTSRequest,
): AsyncGenerator<TTSEvent> {
  const startedAt = Date.now();
  const characterCount = request.text.length;
  let status: TTSCallStatus = 'completed';
  let errorCode: ReturnType<typeof getTTSErrorCode> | undefined;
  let format: PCMAudioFormat | undefined;
  let audioBytes = 0;
  let firstByteMs: number | undefined;
  let completed = false;

  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), TTS_SYNTHESIS_TIMEOUT_MS);
  const effectiveSignal = request.signal
    ? AbortSignal.any([request.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    request.signal?.throwIfAborted();
    for await (const event of speak({ ...request, signal: effectiveSignal })) {
      if (event.type === 'audio_started') {
        format = { sampleRate: event.sampleRate, channelCount: event.channelCount };
      } else {
        firstByteMs ??= Date.now() - startedAt;
        audioBytes += event.bytes.byteLength;
      }
      yield event;
    }
    completed = true;
  } catch (error) {
    let finalError: unknown = error;
    if (timeoutController.signal.aborted && !request.signal?.aborted) {
      finalError = new TTSError(
        'tts/timeout',
        `TTS synthesis timed out after ${TTS_SYNTHESIS_TIMEOUT_MS}ms`,
        undefined,
        { cause: error },
      );
    } else if (
      request.voice.kind === 'provider'
      && finalError instanceof TTSError
      && finalError.code === 'tts/voice_not_found'
    ) {
      // Include voice source ('auto' vs 'manual') and ID so callers and UI immediately know which binding failed.
      finalError = new TTSError(
        'tts/voice_not_found',
        `TTS ${request.voice.source} voice "${request.voice.id}" was not found: ${finalError.message}`,
        finalError.status,
        { cause: finalError },
      );
    }
    const aborted = isAbortError(finalError, request.signal);
    status = aborted ? 'cancelled' : 'failed';
    errorCode = getTTSErrorCode(finalError, request.signal);
    throw finalError;
  } finally {
    clearTimeout(timeoutId);
    // If a consumer stopped iterating early (for example break/return) without throwing, treat as cancelled.
    if (!completed && status === 'completed') {
      status = 'cancelled';
      errorCode = 'tts/aborted';
    }
    if (request.onUsage) {
      const audioDurationMs = format && audioBytes > 0
        ? Math.round((audioBytes / (format.sampleRate * format.channelCount * PCM_SAMPLE_BYTES)) * 1_000)
        : undefined;
      try {
        request.onUsage({
          providerId: config.providerId,
          modelId: config.modelId,
          protocol: config.protocol,
          status,
          characterCount,
          audioBytes,
          ...(audioDurationMs !== undefined ? { audioDurationMs } : {}),
          ...(firstByteMs !== undefined ? { firstByteMs } : {}),
          startedAt,
          durationMs: Date.now() - startedAt,
          ...(errorCode ? { errorCode } : {}),
        });
      } catch {
        // Accounting failures must never turn a completed synthesis into an error.
      }
    }
  }
}
