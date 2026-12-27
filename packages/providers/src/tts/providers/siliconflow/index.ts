import { randomUUID } from 'node:crypto';
import { ProviderError } from '../../../errors.js';
import { resolveAuthSecret } from '../../../validation/index.js';
import type { TTSProvider } from '../../types.js';
import {
  isRemoteVoiceMissingMessage,
  readReferenceAudioFile,
  readVoiceErrorBody,
  voiceHttpError,
} from '../../voice-file.js';

function buildHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  apiKey: string | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'content-type') continue;
      result[key] = value;
    }
  }
  if (apiKey) {
    result['Authorization'] = `Bearer ${apiKey}`;
  }
  return result;
}

export const siliconflowTTSProvider: TTSProvider = {
  id: 'siliconflow',
  name: 'SiliconFlow',
  icon: 'siliconflow',
  isBuiltin: true,
  protocol: 'siliconflow',
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.siliconflow.cn/v1',
  models: [],

  async uploadVoice(modelId, audio, signal) {
    const apiKey = resolveAuthSecret(this.id, this.auth);
    const file = await readReferenceAudioFile(audio.audioPath);
    const form = new FormData();
    form.set(
      'file',
      new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }),
      file.filename,
    );
    form.set('model', modelId);
    form.set('customName', randomUUID());
    form.set('text', audio.promptText);

    const baseUrl = this.baseUrl.replace(/\/+$/u, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/uploads/audio/voice`, {
        method: 'POST',
        headers: buildHeaders(this.headers, apiKey),
        body: form,
        signal,
      });
    } catch (error) {
      throw new ProviderError(
        'provider/remote_fetch_failed',
        error instanceof Error ? error.message : 'SiliconFlow voice upload failed',
        { cause: error },
      );
    }

    if (!response.ok) {
      throw voiceHttpError('SiliconFlow voice upload', response.status, await readVoiceErrorBody(response));
    }

    let payload: { uri?: unknown };
    try {
      payload = await response.json() as { uri?: unknown };
    } catch (error) {
      throw new ProviderError('provider/remote_fetch_failed', 'SiliconFlow voice upload returned invalid JSON', {
        cause: error,
      });
    }
    if (typeof payload.uri !== 'string' || !payload.uri.trim()) {
      throw new ProviderError('provider/remote_fetch_failed', 'SiliconFlow voice upload response is missing uri');
    }
    return payload.uri;
  },

  async deleteVoice(_modelId, voiceId, signal) {
    const apiKey = resolveAuthSecret(this.id, this.auth);
    const baseUrl = this.baseUrl.replace(/\/+$/u, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/audio/voice/deletions`, {
        method: 'POST',
        headers: { ...buildHeaders(this.headers, apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify({ uri: voiceId }),
        signal,
      });
    } catch (error) {
      throw new ProviderError(
        'provider/remote_fetch_failed',
        error instanceof Error ? error.message : 'SiliconFlow voice deletion failed',
        { cause: error },
      );
    }

    if (!response.ok) {
      const body = await readVoiceErrorBody(response);
      if (response.status === 404 || isRemoteVoiceMissingMessage(body)) {
        return 'already_missing';
      }
      throw voiceHttpError('SiliconFlow voice deletion', response.status, body);
    }
    return 'deleted';
  },
};
