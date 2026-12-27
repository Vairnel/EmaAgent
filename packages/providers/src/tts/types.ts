import type { TTSLocalVoice, TTSProtocol, TTSVoiceSource } from '@ema-agent/tts';
import type { BaseModel, BaseProvider, ProviderAuth } from '../types.js';

export interface TTSModel extends BaseModel {
  readonly source: 'manual';
}

/**
 * Built-in TTS provider configuration.
 * Only explicitly implemented cloning-capable built-in protocols exist ('siliconflow', 'dashscope', 'gpt-sovits');
 * users edit baseUrl, credentials, headers, extraBody, and models on these built-ins rather than creating arbitrary custom providers.
 */
export interface TTSProvider extends BaseProvider<TTSModel> {
  readonly isBuiltin: true;
  readonly protocol: TTSProtocol;
  readonly baseUrl: string;
  /** Optional protocol synthesis overrides merged onto the outgoing synthesis body or WebSocket parameters. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /**
   * Backend-only hook uploading a local reference audio clip and returning a cloud voice ID.
   * Omitted on local protocols (GPT-SoVITS) and ignored automatically by JSON.stringify() for frontend clients.
   */
  uploadVoice?(
    modelId: string,
    audio: Omit<TTSLocalVoice, 'kind'>,
    signal?: AbortSignal,
  ): Promise<string>;
  /**
   * Backend-only hook deleting a cloud voice ID remotely; returns 'already_missing' on remote 404/not-found.
   * Omitted when unsupported and ignored automatically by JSON.stringify() for frontend clients.
   */
  deleteVoice?(
    modelId: string,
    voiceId: string,
    signal?: AbortSignal,
  ): Promise<'deleted' | 'already_missing'>;
}

/** Partial update for an existing built-in TTS provider. Null clears optional fields; undefined leaves them unchanged. */
export interface UpdateTTSProviderOptions {
  readonly name?: string;
  readonly icon?: string | null;
  readonly auth?: ProviderAuth;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>> | null;
  readonly extraBody?: Readonly<Record<string, unknown>> | null;
}

/** Fields required to manually add a TTS model under a provider. */
export interface CreateTTSModelOptions {
  readonly id: string;
  readonly name?: string;
  /** Defaults to true when omitted. */
  readonly enabled?: boolean;
}

/** Partial update for an existing TTS model. */
export interface UpdateTTSModelOptions {
  readonly name?: string | null;
  readonly enabled?: boolean;
}

/**
 * Persisted cloud TTS voice binding for one character under a provider and model.
 * At most one row exists per (characterName, providerId, modelId); local GPT-SoVITS voices are never stored here.
 */
export interface TTSCloudVoice {
  readonly characterName: string;
  readonly providerId: string;
  readonly modelId: string;
  /** 'manual' = user-entered cloud voice ID; 'auto' = uploaded from local reference audio. */
  readonly source: TTSVoiceSource;
  /** Cloud voice identifier passed to TTS synthesis and remote deletion. */
  readonly voiceId: string;
}

/** Options for TTSProviderService.prepareVoice() to obtain a ready-to-speak TTSVoice. */
export interface PrepareTTSVoiceOptions {
  readonly characterName: string;
  readonly providerId: string;
  readonly modelId: string;
  /** Local reference audio used by local protocols or initial cloud upload when no saved cloud voice exists. */
  readonly audio?: Omit<TTSLocalVoice, 'kind'>;
  readonly signal?: AbortSignal;
}

/** Options for removing one persisted cloud voice binding, optionally deleting the remote cloud voice first. */
export interface DeleteTTSVoiceOptions {
  readonly characterName: string;
  readonly providerId: string;
  readonly modelId: string;
  /** Defaults to false (local removal only). Set true to call provider.deleteVoice() remotely before removing locally. */
  readonly deleteRemote?: boolean;
  readonly signal?: AbortSignal;
}
