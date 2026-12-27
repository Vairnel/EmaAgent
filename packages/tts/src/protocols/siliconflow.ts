import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pcmEvents, resolvePCMStreamSampleRate } from '../audio/pcm.js';
import {
  readHttpErrorBody,
  TTSError,
  ttsErrorFromHttp,
  ttsErrorFromNetwork,
} from '../errors.js';
import type {
  PCMAudioFormat,
  TTS,
  TTSConfig,
  TTSEvent,
  TTSRequest,
} from '../types.js';
import { readReferenceAudioFile } from './voice-file.js';

const DEFAULT_SAMPLE_RATE = 24_000;

export function createSiliconFlowTTSProtocol(config: TTSConfig): TTS {
  const baseUrl = config.baseUrl.replace(/\/+$/u, '');
  const modelId = config.modelId.trim();
  const sampleRate = resolvePCMStreamSampleRate(config.extraBody, DEFAULT_SAMPLE_RATE);
  const format: PCMAudioFormat = { sampleRate, channelCount: 1 };

  const baseHeaders: Record<string, string> = {};
  if (config.headers) {
    for (const [key, value] of Object.entries(config.headers)) {
      if (key.toLowerCase() === 'content-type') continue;
      baseHeaders[key] = value;
    }
  }
  if (config.apiKey) {
    baseHeaders['Authorization'] = `Bearer ${config.apiKey}`;
  }

  return {
    async prepareVoice(reference, signal) {
      const file = await readReferenceAudioFile(reference.audioPath);
      const form = new FormData();
      form.set(
        'file',
        new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }),
        file.filename,
      );
      form.set('model', modelId);
      form.set('customName', reference.registrationName?.trim() || randomUUID());
      form.set('text', reference.promptText);

      let response: Response;
      try {
        response = await fetch(`${baseUrl}/uploads/audio/voice`, {
          method: 'POST',
          headers: baseHeaders,
          body: form,
          signal,
        });
      } catch (error) {
        throw ttsErrorFromNetwork(error, signal);
      }

      if (!response.ok) {
        throw ttsErrorFromHttp(response.status, await readHttpErrorBody(response));
      }

      let payload: { uri?: unknown };
      try {
        payload = await response.json() as { uri?: unknown };
      } catch (error) {
        throw new TTSError('tts/invalid_response', 'SiliconFlow voice upload returned invalid JSON', response.status, {
          cause: error,
        });
      }
      if (typeof payload.uri !== 'string' || !payload.uri.trim()) {
        throw new TTSError('tts/invalid_response', 'SiliconFlow voice upload response is missing uri', response.status);
      }
      return { kind: 'provider', id: payload.uri };
    },

    speak(request) {
      return speakSiliconFlow(baseUrl, baseHeaders, modelId, format, config.extraBody, request);
    },
  };
}

async function* speakSiliconFlow(
  baseUrl: string,
  baseHeaders: Record<string, string>,
  modelId: string,
  format: PCMAudioFormat,
  extraBody: Readonly<Record<string, unknown>> | undefined,
  request: TTSRequest,
): AsyncGenerator<TTSEvent> {
  if (request.voice.kind !== 'provider') {
    throw new TTSError('tts/unsupported_voice', 'SiliconFlow TTS requires a registered provider voice');
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...extraBody,
        // Lock response_format to raw PCM and keep sample_rate aligned with the declared PCMAudioFormat.
        model: modelId,
        voice: request.voice.id,
        input: request.text,
        response_format: 'pcm',
        sample_rate: format.sampleRate,
        stream: true,
        ...(request.speed !== undefined ? { speed: request.speed } : {}),
      }),
      signal: request.signal,
    });
  } catch (error) {
    throw ttsErrorFromNetwork(error, request.signal);
  }

  if (!response.ok) {
    throw ttsErrorFromHttp(response.status, await readHttpErrorBody(response));
  }
  if (!response.body) {
    throw new TTSError('tts/invalid_response', 'SiliconFlow TTS response has no body', response.status);
  }

  const input = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
  try {
    yield* pcmEvents(input, format);
  } catch (error) {
    throw ttsErrorFromNetwork(error, request.signal);
  } finally {
    input.destroy();
  }
}
