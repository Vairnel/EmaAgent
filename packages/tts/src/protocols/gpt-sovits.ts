import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { wavEvents } from '../audio/wav.js';
import {
  readHttpErrorBody,
  TTSError,
  ttsErrorFromHttp,
  ttsErrorFromNetwork,
} from '../errors.js';
import type {
  TTS,
  TTSConfig,
  TTSEvent,
  TTSRequest,
} from '../types.js';

/**
 * Local GPT-SoVITS API v2 protocol.
 * GPT-SoVITS uses the model weights already loaded by the local server and ignores modelId on POST /tts.
 */
export function createGptSoVitsTTSProtocol(config: TTSConfig): TTS {
  const baseUrl = config.baseUrl.replace(/\/+$/u, '');
  const headers: Record<string, string> = {
    ...config.headers,
    'Content-Type': 'application/json',
  };
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  return {
    async prepareVoice(reference) {
      return reference;
    },
    speak(request) {
      return speakGptSoVits(baseUrl, headers, config.extraBody, request);
    },
  };
}

async function* speakGptSoVits(
  baseUrl: string,
  headers: Record<string, string>,
  extraBody: Readonly<Record<string, unknown>> | undefined,
  request: TTSRequest,
): AsyncGenerator<TTSEvent> {
  if (request.voice.kind !== 'reference') {
    throw new TTSError('tts/unsupported_voice', 'GPT-SoVITS requires a local reference voice');
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/tts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        // Default to automatic mixed-language detection and streaming mode; extraBody may tune sampling or streaming_mode (1/2/3).
        text_lang: 'auto',
        streaming_mode: true,
        speed_factor: 1,
        ...extraBody,
        text: request.text,
        ref_audio_path: request.voice.audioPath,
        prompt_text: request.voice.promptText,
        prompt_lang: request.voice.promptLanguage,
        // WAV carries the server's real sample rate and channel count so we never guess across GPT-SoVITS weights.
        media_type: 'wav',
        ...(request.speed !== undefined ? { speed_factor: request.speed } : {}),
      }),
      signal: request.signal,
    });
  } catch (error) {
    throw ttsErrorFromNetwork(error, request.signal);
  }

  if (!response.ok) {
    const body = await readHttpErrorBody(response);
    if (looksLikeMissingReference(body)) {
      throw new TTSError('tts/reference_audio_missing', body, response.status);
    }
    throw ttsErrorFromHttp(response.status, body);
  }
  if (!response.body) {
    throw new TTSError('tts/invalid_response', 'GPT-SoVITS response has no body', response.status);
  }

  const input = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
  try {
    yield* wavEvents(input, request.signal);
  } catch (error) {
    throw ttsErrorFromNetwork(error, request.signal);
  }
}

function looksLikeMissingReference(body: string): boolean {
  const lower = body.toLowerCase();
  return lower.includes('ref_audio_path') && (lower.includes('not exist') || lower.includes('not found'));
}
