import type { TTSProtocol } from '@ema-agent/tts';
import type { BaseModel, BaseProvider, ProviderAuth } from '../types.js';

export interface TTSModel extends BaseModel {
  readonly source: 'manual';
}

/**
 * TTS provider configuration.
 * Only explicitly implemented cloning-capable built-in protocols exist ('siliconflow', 'dashscope', 'gpt-sovits');
 * users edit baseUrl, credentials, headers, extraBody, and models on these built-ins rather than creating arbitrary custom providers.
 */
export interface TTSProvider extends BaseProvider<TTSModel> {
  readonly isBuiltin: true;
  readonly protocol: TTSProtocol;
  readonly baseUrl: string;
  /** Optional protocol synthesis overrides merged onto the outgoing synthesis body or WebSocket parameters. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Partial update for an existing built-in TTS provider. Null clears optional fields; undefined leaves them unchanged. */
export interface UpdateTTSProvider {
  readonly name?: string;
  readonly icon?: string | null;
  readonly auth?: ProviderAuth;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>> | null;
  readonly extraBody?: Readonly<Record<string, unknown>> | null;
}

/** Fields required to manually add a TTS model under a provider. */
export interface CreateTTSModel {
  readonly id: string;
  readonly name?: string;
  /** Defaults to true when omitted. */
  readonly enabled?: boolean;
}

/** Partial update for an existing TTS model. */
export interface UpdateTTSModel {
  readonly name?: string | null;
  readonly enabled?: boolean;
}
