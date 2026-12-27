import { ProviderError } from '../../../errors.js';
import { resolveAuthSecret } from '../../../validation/index.js';
import type { TTSProvider } from '../../types.js';
import {
  isRemoteVoiceMissingMessage,
  readReferenceAudioFile,
  readVoiceErrorBody,
  voiceHttpError,
} from '../../voice-file.js';

// Short ASCII prefix for DashScope voice registration; character-to-voice mapping belongs to tts_voices.
const DASHSCOPE_VOICE_PREFIX = 'emaagent';

function resolveDashscopeFamily(modelId: string): 'cosyvoice' | 'qwen-tts' {
  if (modelId.startsWith('cosyvoice')) return 'cosyvoice';
  if (modelId.startsWith('qwen') && modelId.includes('tts')) return 'qwen-tts';
  throw new ProviderError('provider/invalid_config', `DashScope does not recognize TTS model "${modelId}"`);
}

function toHttpBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) return trimmed;
  if (trimmed.startsWith('wss://')) return `https://${trimmed.slice('wss://'.length)}`;
  if (trimmed.startsWith('ws://')) return `http://${trimmed.slice('ws://'.length)}`;
  return 'https://dashscope.aliyuncs.com';
}

export const dashscopeTTSProvider: TTSProvider = {
  id: 'dashscope',
  name: 'DashScope (Alibaba Cloud)',
  icon: 'dashscope',
  isBuiltin: true,
  protocol: 'dashscope',
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://dashscope.aliyuncs.com',
  models: [],

  async uploadVoice(modelId, audio, signal) {
    const family = resolveDashscopeFamily(modelId);
    const apiKey = resolveAuthSecret(this.id, this.auth);
    const file = await readReferenceAudioFile(audio.audioPath);
    const dataUri = `data:${file.mimeType};base64,${file.bytes.toString('base64')}`;

    const body = family === 'cosyvoice'
      ? {
          model: 'voice-enrollment',
          input: {
            action: 'create_voice',
            target_model: modelId,
            prefix: DASHSCOPE_VOICE_PREFIX,
            url: dataUri,
          },
        }
      : {
          model: 'qwen-voice-enrollment',
          input: {
            action: 'create',
            target_model: modelId,
            preferred_name: DASHSCOPE_VOICE_PREFIX,
            audio: { data: dataUri },
          },
        };

    const httpBaseUrl = toHttpBaseUrl(this.baseUrl);
    let response: Response;
    try {
      response = await fetch(`${httpBaseUrl}/api/v1/services/audio/tts/customization`, {
        method: 'POST',
        headers: {
          ...this.headers,
          Authorization: `Bearer ${apiKey ?? ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw new ProviderError(
        'provider/remote_fetch_failed',
        error instanceof Error ? error.message : 'DashScope voice registration failed',
        { cause: error },
      );
    }

    if (!response.ok) {
      throw voiceHttpError('DashScope voice registration', response.status, await readVoiceErrorBody(response));
    }

    let payload: { output?: { voice_id?: unknown; voice?: unknown } };
    try {
      payload = await response.json() as typeof payload;
    } catch (error) {
      throw new ProviderError('provider/remote_fetch_failed', 'DashScope voice registration returned invalid JSON', {
        cause: error,
      });
    }

    const rawVoiceId = payload.output?.voice_id ?? payload.output?.voice;
    if (typeof rawVoiceId !== 'string' || !rawVoiceId.trim()) {
      throw new ProviderError('provider/remote_fetch_failed', 'DashScope voice registration response is missing voice id');
    }
    return rawVoiceId;
  },

  async deleteVoice(modelId, voiceId, signal) {
    const family = resolveDashscopeFamily(modelId);
    if (family === 'cosyvoice') {
      throw new ProviderError(
        'provider/unsupported_operation',
        'DashScope CosyVoice does not support deleting cloud voices',
      );
    }

    const apiKey = resolveAuthSecret(this.id, this.auth);
    const httpBaseUrl = toHttpBaseUrl(this.baseUrl);
    let response: Response;
    try {
      response = await fetch(`${httpBaseUrl}/api/v1/services/audio/tts/customization`, {
        method: 'POST',
        headers: {
          ...this.headers,
          Authorization: `Bearer ${apiKey ?? ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'qwen-voice-enrollment',
          input: {
            action: 'delete',
            voice: voiceId,
          },
        }),
        signal,
      });
    } catch (error) {
      throw new ProviderError(
        'provider/remote_fetch_failed',
        error instanceof Error ? error.message : 'DashScope voice deletion failed',
        { cause: error },
      );
    }

    if (!response.ok) {
      const body = await readVoiceErrorBody(response);
      if (response.status === 404 || isRemoteVoiceMissingMessage(body)) {
        return 'already_missing';
      }
      throw voiceHttpError('DashScope voice deletion', response.status, body);
    }
    return 'deleted';
  },
};
