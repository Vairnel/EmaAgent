import { resolvePCMStreamSampleRate } from '../../audio/pcm.js';
import {
  readHttpErrorBody,
  TTSError,
  ttsErrorFromHttp,
  ttsErrorFromNetwork,
} from '../../errors.js';
import type {
  PCMAudioFormat,
  TTS,
  TTSConfig,
  TTSProviderVoice,
  TTSVoiceReference,
} from '../../types.js';
import { readReferenceAudioFile } from '../voice-file.js';
import { speakCosyVoice } from './cosy-voice.js';
import { speakQwenTTS } from './qwen-tts.js';

export type DashscopeTTSFamily = 'cosyvoice' | 'qwen-tts';

/** Shared connection and format options passed to DashScope voice registration and WebSocket speech streams. */
export interface DashscopeSessionOptions {
  readonly httpBaseUrl: string;
  readonly webSocketBaseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly family: DashscopeTTSFamily;
  readonly format: PCMAudioFormat;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

const DEFAULT_SAMPLE_RATE = 24_000;
// Short ASCII prefix for DashScope voice registration; character-to-voice mapping belongs to higher-level storage.
const DASHSCOPE_VOICE_PREFIX = 'emaagent';

export function createDashscopeTTSProtocol(config: TTSConfig): TTS {
  const modelId = config.modelId.trim();
  // CosyVoice and Qwen-TTS speak incompatible WebSocket protocols; select the family once at creation time.
  const family = resolveDashscopeFamily(modelId);
  const sampleRate = resolvePCMStreamSampleRate(config.extraBody, DEFAULT_SAMPLE_RATE);
  const session: DashscopeSessionOptions = {
    httpBaseUrl: toHttpBaseUrl(config.baseUrl),
    webSocketBaseUrl: toWebSocketBaseUrl(config.baseUrl),
    apiKey: config.apiKey ?? '',
    modelId,
    family,
    format: { sampleRate, channelCount: 1 },
    ...(config.headers ? { headers: config.headers } : {}),
    ...(config.extraBody ? { extraBody: config.extraBody } : {}),
  };

  return {
    prepareVoice(reference, signal) {
      return registerDashscopeVoice(session, reference, signal);
    },
    speak(request) {
      return family === 'cosyvoice'
        ? speakCosyVoice(session, request)
        : speakQwenTTS(session, request);
    },
  };
}

async function registerDashscopeVoice(
  options: DashscopeSessionOptions,
  reference: TTSVoiceReference,
  signal?: AbortSignal,
): Promise<TTSProviderVoice> {
  const file = await readReferenceAudioFile(reference.audioPath);
  const dataUri = `data:${file.mimeType};base64,${file.bytes.toString('base64')}`;

  const body = options.family === 'cosyvoice'
    ? {
        model: 'voice-enrollment',
        input: {
          action: 'create_voice',
          target_model: options.modelId,
          prefix: DASHSCOPE_VOICE_PREFIX,
          url: dataUri,
        },
      }
    : {
        model: 'qwen-voice-enrollment',
        input: {
          action: 'create',
          target_model: options.modelId,
          preferred_name: DASHSCOPE_VOICE_PREFIX,
          audio: { data: dataUri },
        },
      };

  let response: Response;
  try {
    response = await fetch(
      `${options.httpBaseUrl.replace(/\/+$/u, '')}/api/v1/services/audio/tts/customization`,
      {
        method: 'POST',
        headers: {
          ...options.headers,
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      },
    );
  } catch (error) {
    throw ttsErrorFromNetwork(error, signal);
  }

  if (!response.ok) {
    throw ttsErrorFromHttp(response.status, await readHttpErrorBody(response));
  }

  let payload: { output?: { voice_id?: unknown; voice?: unknown } };
  try {
    payload = await response.json() as typeof payload;
  } catch (error) {
    throw new TTSError('tts/invalid_response', 'DashScope voice registration returned invalid JSON', response.status, {
      cause: error,
    });
  }

  const rawVoiceId = payload.output?.voice_id ?? payload.output?.voice;
  if (typeof rawVoiceId !== 'string' || !rawVoiceId.trim()) {
    throw new TTSError('tts/invalid_response', 'DashScope voice registration response is missing voice id', response.status);
  }
  return { kind: 'provider', id: rawVoiceId };
}

function resolveDashscopeFamily(modelId: string): DashscopeTTSFamily {
  if (modelId.startsWith('cosyvoice')) return 'cosyvoice';
  if (modelId.startsWith('qwen') && modelId.includes('tts')) return 'qwen-tts';
  throw new TTSError('tts/unsupported_model', `DashScope does not recognize TTS model "${modelId}"`);
}

function toWebSocketBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) return trimmed;
  if (trimmed.startsWith('https://')) return `wss://${trimmed.slice('https://'.length)}`;
  if (trimmed.startsWith('http://')) return `ws://${trimmed.slice('http://'.length)}`;
  return 'wss://dashscope.aliyuncs.com';
}

function toHttpBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) return trimmed;
  if (trimmed.startsWith('wss://')) return `https://${trimmed.slice('wss://'.length)}`;
  if (trimmed.startsWith('ws://')) return `http://${trimmed.slice('ws://'.length)}`;
  return 'https://dashscope.aliyuncs.com';
}
