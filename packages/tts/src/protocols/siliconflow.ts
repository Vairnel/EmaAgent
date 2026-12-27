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

const DEFAULT_SAMPLE_RATE = 24_000;

export function createSiliconFlowTTSProtocol(config: TTSConfig): TTS {
  const baseUrl = config.baseUrl.replace(/\/+$/u, '');
  const modelId = config.modelId.trim();
  const sampleRate = resolvePCMStreamSampleRate(config.extraBody, DEFAULT_SAMPLE_RATE);
  const format: PCMAudioFormat = { sampleRate, channelCount: 1 };

  const headers: Record<string, string> = {};
  if (config.headers) {
    for (const [key, value] of Object.entries(config.headers)) {
      if (key.toLowerCase() === 'content-type') continue;
      headers[key] = value;
    }
  }
  headers['Content-Type'] = 'application/json';
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  return (request) => speakSiliconFlow(baseUrl, headers, modelId, format, config.extraBody, request);
}

async function* speakSiliconFlow(
  baseUrl: string,
  headers: Record<string, string>,
  modelId: string,
  format: PCMAudioFormat,
  extraBody: Readonly<Record<string, unknown>> | undefined,
  request: TTSRequest,
): AsyncGenerator<TTSEvent> {
  if (request.voice.kind !== 'provider') {
    throw new TTSError('tts/unsupported_voice', 'SiliconFlow TTS requires a cloud provider voice');
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers,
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
