import { resolvePCMStreamSampleRate } from '../../audio/pcm.js';
import { TTSError } from '../../errors.js';
import type { PCMAudioFormat, TTS, TTSConfig } from '../../types.js';
import { speakCosyVoice } from './cosy-voice.js';
import { speakQwenTTS } from './qwen-tts.js';

export type DashscopeTTSFamily = 'cosyvoice' | 'qwen-tts';

/** Shared connection and format options passed to DashScope WebSocket speech streams. */
export interface DashscopeSessionOptions {
  readonly webSocketBaseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly family: DashscopeTTSFamily;
  readonly format: PCMAudioFormat;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

const DEFAULT_SAMPLE_RATE = 24_000;

export function createDashscopeTTSProtocol(config: TTSConfig): TTS {
  const modelId = config.modelId.trim();
  // CosyVoice and Qwen-TTS speak incompatible WebSocket protocols; select the family once at creation time.
  const family = resolveDashscopeFamily(modelId);
  const sampleRate = resolvePCMStreamSampleRate(config.extraBody, DEFAULT_SAMPLE_RATE);
  const session: DashscopeSessionOptions = {
    webSocketBaseUrl: toWebSocketBaseUrl(config.baseUrl),
    apiKey: config.apiKey ?? '',
    modelId,
    family,
    format: { sampleRate, channelCount: 1 },
    ...(config.headers ? { headers: config.headers } : {}),
    ...(config.extraBody ? { extraBody: config.extraBody } : {}),
  };

  return (request) =>
    family === 'cosyvoice'
      ? speakCosyVoice(session, request)
      : speakQwenTTS(session, request);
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
