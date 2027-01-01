import {
  createTTS as createTTSClient,
  isTTSError,
  type TTS,
  type TTSLocalVoice,
  type TTSVoice,
} from '@ema-agent/tts';
import type { Database } from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
import type { ProviderEvent, ProviderServiceOptions } from '../events.js';
import type { ProviderValidationResult } from '../types.js';
import {
  assertValidBaseUrl,
  normalizeExtraBody,
  normalizeHeaders,
  normalizeOptionalText,
  normalizeProviderAuth,
  normalizeProviderName,
  resolveAuthSecret,
} from '../validation/index.js';
import { BUILTIN_TTS_PROVIDERS } from './providers/index.js';
import { TTSProviderStore, ttsVoiceKey } from './store.js';
import type {
  CreateTTSModelOptions,
  DeleteTTSVoiceOptions,
  PrepareTTSVoiceOptions,
  TTSCloudVoice,
  TTSModel,
  TTSProvider,
  UpdateTTSModelOptions,
  UpdateTTSProviderOptions,
} from './types.js';

const VALIDATE_TIMEOUT_MS = 30_000;
const VOICE_UPLOAD_TIMEOUT_MS = 60_000;
const VOICE_DELETE_TIMEOUT_MS = 30_000;
const DEFAULT_VALIDATE_TEXT = '你好.';

interface TTSProviderRecord {
  provider: TTSProvider;
  models: Map<string, TTSModel>;
  /** Persisted cloud voices under this provider, keyed by ttsVoiceKey(characterName, modelId). */
  voices: Map<string, TTSCloudVoice>;
}

function sortedModels(models: ReadonlyMap<string, TTSModel>): readonly TTSModel[] {
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function runWithTimeout<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  label: string,
  operation: (effectiveSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs);
  const effectiveSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    signal?.throwIfAborted();
    return await operation(effectiveSignal);
  } catch (error) {
    if (timeoutController.signal.aborted && !signal?.aborted) {
      throw new ProviderError('provider/remote_fetch_failed', `${label} timed out after ${timeoutMs}ms`, {
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

function requireNonEmptyField(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ProviderError('provider/invalid_config', `${label} cannot be empty`);
  }
  return trimmed;
}

/** Awaits a shared promise while allowing an individual caller to abort its own wait without cancelling siblings. */
function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('TTS voice registration was aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new Error('TTS voice registration was aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Manages the enumerated built-in TTS providers, manually configured
 * models, 1-to-1 persisted cloud voice bindings per (character, provider, model), live validation,
 * and stateless TTS synthesis creation.
 */
export class TTSProviderService {
  private readonly store: TTSProviderStore;
  private readonly emit: (event: ProviderEvent) => void;
  private readonly providers = new Map<string, TTSProviderRecord>();
  /**
   * Single-flight map of active cloud voice uploads keyed by (providerId, characterName, modelId).
   * Entries are removed in finally once upload finishes or fails.
   */
  private readonly pendingVoiceUploads = new Map<string, Promise<TTSCloudVoice>>();

  constructor(db: Database, options: ProviderServiceOptions = {}) {
    this.store = new TTSProviderStore(db);
    this.emit = (event) => {
      try {
        options.emit?.(event);
      } catch {
        // Event sink failures must never roll back or fail already-committed provider changes.
      }
    };
  }

  /** Hydrates built-in TTS defaults overlaid with SQLite edits, models, and voices without writing untouched built-ins. */
  init(): void {
    const { savedProviders, savedModelsByProvider, savedVoicesByProvider } = this.store.loadAll();
    this.providers.clear();

    for (const builtin of BUILTIN_TTS_PROVIDERS) {
      const effective = savedProviders.get(builtin.id) ?? builtin;
      const models = new Map(savedModelsByProvider.get(builtin.id));
      const voices = new Map(savedVoicesByProvider.get(builtin.id));
      this.providers.set(builtin.id, {
        provider: { ...effective, models: sortedModels(models) },
        models,
        voices,
      });
    }
  }

  list(): TTSProvider[] {
    return [...this.providers.values()]
      .map((record) => record.provider)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  get(providerId: string): TTSProvider {
    return this.requireRecord(providerId).provider;
  }

  /**
   * Updates provider configuration without deleting persisted tts_voices rows.
   * Rotating an API key within the same account keeps existing cloud voices valid; if an account or
   * region change causes tts/voice_not_found, auto voices re-upload once while manual voices report the error.
   */
  update(providerId: string, options: UpdateTTSProviderOptions): TTSProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    const name = options.name === undefined ? current.name : normalizeProviderName(options.name);
    const icon = options.icon === undefined ? current.icon : normalizeOptionalText(options.icon);
    const auth = options.auth === undefined ? current.auth : normalizeProviderAuth(options.auth);
    const baseUrl = options.baseUrl === undefined ? current.baseUrl : assertValidBaseUrl(options.baseUrl);
    const headers = options.headers === undefined ? current.headers : normalizeHeaders(options.headers);
    const extraBody = options.extraBody === undefined ? current.extraBody : normalizeExtraBody(options.extraBody);

    const updated: TTSProvider = {
      id: current.id,
      name,
      ...(icon ? { icon } : {}),
      isBuiltin: true,
      protocol: current.protocol,
      auth,
      baseUrl,
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      models: current.models,
      ...(current.uploadVoice ? { uploadVoice: current.uploadVoice } : {}),
      ...(current.deleteVoice ? { deleteVoice: current.deleteVoice } : {}),
    };

    this.store.updateProvider(updated);
    record.provider = updated;
    this.emit({ type: 'provider_upserted', modality: 'tts', provider: updated });
    return updated;
  }

  listModels(providerId: string): readonly TTSModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, options: CreateTTSModelOptions): TTSModel {
    const record = this.requireRecord(providerId);
    const modelId = requireNonEmptyField(options.id, 'Model id');
    if (record.models.has(modelId)) {
      throw new ProviderError(
        'provider/already_exists',
        `TTS model "${modelId}" already exists under provider "${providerId}"`,
      );
    }

    const name = normalizeOptionalText(options.name);
    const model: TTSModel = {
      id: modelId,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: options.enabled ?? true,
    };

    this.store.upsertModel(providerId, model);
    record.models.set(model.id, model);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_upserted',
      modality: 'tts',
      providerId,
      model,
    });
    return model;
  }

  updateModel(providerId: string, modelId: string, options: UpdateTTSModelOptions): TTSModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = options.name === undefined ? existing.name : normalizeOptionalText(options.name);
    const updated: TTSModel = {
      id: existing.id,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: options.enabled ?? existing.enabled,
    };

    const unbound = this.store.upsertModel(providerId, updated);
    record.models.set(updated.id, updated);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_upserted',
      modality: 'tts',
      providerId,
      model: updated,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return updated;
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): TTSModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const updated: TTSModel = { ...existing, enabled };
    const unbound = this.store.setModelEnabled(providerId, modelId, enabled);
    record.models.set(modelId, updated);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_enabled_changed',
      modality: 'tts',
      providerId,
      modelId,
      enabled,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return updated;
  }

  /**
   * Deletes a manually configured TTS model without removing persisted tts_voices rows, because cloud
   * voice IDs remain active remotely and re-adding the same model restores the saved voice immediately.
   */
  deleteModel(providerId: string, modelId: string): void {
    const record = this.requireRecord(providerId);
    this.requireModel(record, modelId);

    const unbound = this.store.deleteModel(providerId, modelId);
    record.models.delete(modelId);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_deleted',
      modality: 'tts',
      providerId,
      modelId,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  /** Lists all persisted cloud voice bindings (manual and auto) for one character across all TTS providers. */
  listVoices(characterName: string): TTSCloudVoice[] {
    const normalizedCharacter = characterName.trim();
    if (!normalizedCharacter) return [];

    const matches: TTSCloudVoice[] = [];
    for (const record of this.providers.values()) {
      for (const voice of record.voices.values()) {
        if (voice.characterName === normalizedCharacter) {
          matches.push(voice);
        }
      }
    }
    return matches.sort(
      (a, b) => a.providerId.localeCompare(b.providerId) || a.modelId.localeCompare(b.modelId),
    );
  }

  /** Saves or overwrites a user-supplied cloud voice ID for one (character, provider, model). */
  setManualVoice(
    characterName: string,
    providerId: string,
    modelId: string,
    voiceId: string,
  ): TTSCloudVoice {
    const record = this.requireRecord(providerId);
    const normalizedCharacter = requireNonEmptyField(characterName, 'Character name');
    const normalizedModelId = requireNonEmptyField(modelId, 'Model id');
    const normalizedVoiceId = requireNonEmptyField(voiceId, 'Voice id');

    const saved: TTSCloudVoice = {
      characterName: normalizedCharacter,
      providerId: record.provider.id,
      modelId: normalizedModelId,
      source: 'manual',
      voiceId: normalizedVoiceId,
    };

    this.store.upsertVoice(saved);
    record.voices.set(ttsVoiceKey(normalizedCharacter, normalizedModelId), saved);
    this.emit({ type: 'tts_voice_upserted', voice: saved });
    return saved;
  }

  /**
   * Removes one persisted cloud voice binding. When deleteRemote is true, calls provider.deleteVoice() first:
   * 'already_missing' still proceeds with local cleanup, while unsupported_operation or remote errors abort before touching SQLite.
   */
  async deleteVoice(options: DeleteTTSVoiceOptions): Promise<{
    /** True when a matching row existed in tts_voices and was removed locally; false when nothing matched. */
    readonly deletedLocal: boolean;
    /** 'deleted' = removed remotely, 'already_missing' = remote 404/not-found, 'skipped' = remote deletion not attempted. */
    readonly remoteStatus: 'deleted' | 'already_missing' | 'skipped';
  }> {
    const record = this.requireRecord(options.providerId);
    const characterName = requireNonEmptyField(options.characterName, 'Character name');
    const modelId = requireNonEmptyField(options.modelId, 'Model id');
    const key = ttsVoiceKey(characterName, modelId);

    const existing = record.voices.get(key);
    if (!existing) {
      return { deletedLocal: false, remoteStatus: 'skipped' };
    }

    let remoteStatus: 'deleted' | 'already_missing' | 'skipped' = 'skipped';
    if (options.deleteRemote) {
      if (!record.provider.deleteVoice) {
        throw new ProviderError(
          'provider/unsupported_operation',
          `TTS provider "${record.provider.id}" does not support deleting cloud voices`,
        );
      }
      remoteStatus = await runWithTimeout(
        VOICE_DELETE_TIMEOUT_MS,
        options.signal,
        'TTS voice deletion',
        (effectiveSignal) => record.provider.deleteVoice!(modelId, existing.voiceId, effectiveSignal),
      );
    }

    this.store.deleteVoice(characterName, record.provider.id, modelId);
    record.voices.delete(key);
    this.emit({
      type: 'tts_voice_deleted',
      characterName,
      providerId: record.provider.id,
      modelId,
    });
    return { deletedLocal: true, remoteStatus };
  }

  /** Removes all persisted cloud voice bindings (both manual and auto) when a character is deleted. */
  deleteVoicesByCharacter(characterName: string): number {
    const normalizedCharacter = characterName.trim();
    if (!normalizedCharacter) return 0;

    const deleted = this.store.deleteVoicesByCharacter(normalizedCharacter);
    for (const record of this.providers.values()) {
      for (const [key, voice] of record.voices.entries()) {
        if (voice.characterName === normalizedCharacter) {
          record.voices.delete(key);
        }
      }
    }
    if (deleted > 0) {
      this.emit({
        type: 'tts_voices_cleared',
        characterName: normalizedCharacter,
      });
    }
    return deleted;
  }

  /**
   * Removes one cached auto-registered voice binding after a tts/voice_not_found failure so the next
   * prepareVoice() re-uploads the local audio. Never removes manual bindings.
   */
  invalidateAutoVoice(characterName: string, providerId: string, modelId: string): boolean {
    const record = this.requireRecord(providerId);
    const normalizedCharacter = characterName.trim();
    const normalizedModelId = modelId.trim();
    if (!normalizedCharacter || !normalizedModelId) return false;

    const key = ttsVoiceKey(normalizedCharacter, normalizedModelId);
    const existing = record.voices.get(key);
    if (!existing || existing.source !== 'auto') return false;

    this.store.deleteVoice(normalizedCharacter, record.provider.id, normalizedModelId);
    record.voices.delete(key);
    this.emit({
      type: 'tts_voice_deleted',
      characterName: normalizedCharacter,
      providerId: record.provider.id,
      modelId: normalizedModelId,
    });
    return true;
  }

  /** Prepares a ready-to-speak TTSVoice for a character under one provider and model. */
  async prepareVoice(options: PrepareTTSVoiceOptions): Promise<TTSVoice> {
    const record = this.requireRecord(options.providerId);
    const characterName = requireNonEmptyField(options.characterName, 'Character name');
    const modelId = requireNonEmptyField(options.modelId, 'Model id');

    // 1. Local protocols without uploadVoice (GPT-SoVITS) assemble TTSLocalVoice directly without touching SQLite.
    if (!record.provider.uploadVoice) {
      if (!options.audio) {
        throw new ProviderError(
          'provider/invalid_config',
          `Character "${characterName}" requires local reference audio for ${record.provider.id}/${modelId}`,
        );
      }
      return {
        kind: 'local',
        audioPath: options.audio.audioPath,
        promptText: options.audio.promptText,
        promptLanguage: options.audio.promptLanguage,
      };
    }

    // 2. Cloud protocols reuse the character's persisted cloud voice ID (manual or auto) even if local audio was deleted.
    const voiceKey = ttsVoiceKey(characterName, modelId);
    const existing = record.voices.get(voiceKey);
    if (existing) {
      return { kind: 'provider', id: existing.voiceId, source: existing.source };
    }

    // 3. No saved cloud voice yet: single-flight upload the local reference audio once and persist as 'auto'.
    const audio = options.audio;
    if (!audio) {
      throw new ProviderError(
        'provider/invalid_config',
        `Character "${characterName}" has no saved cloud voice or local reference audio for ${record.provider.id}/${modelId}`,
      );
    }

    const uploadKey = JSON.stringify([record.provider.id, characterName, modelId]);
    let uploadPromise = this.pendingVoiceUploads.get(uploadKey);
    if (!uploadPromise) {
      // Do not bind one caller's abort signal to the shared upload; each caller cancels only its own wait.
      uploadPromise = runWithTimeout(
        VOICE_UPLOAD_TIMEOUT_MS,
        undefined,
        'TTS voice upload',
        (effectiveSignal) => record.provider.uploadVoice!(modelId, audio, effectiveSignal),
      )
        .then((voiceId) => {
          const saved: TTSCloudVoice = {
            characterName,
            providerId: record.provider.id,
            modelId,
            source: 'auto',
            voiceId,
          };
          this.store.upsertVoice(saved);
          record.voices.set(voiceKey, saved);
          this.emit({ type: 'tts_voice_upserted', voice: saved });
          return saved;
        })
        .finally(() => {
          this.pendingVoiceUploads.delete(uploadKey);
        });
      this.pendingVoiceUploads.set(uploadKey, uploadPromise);
    }

    const uploaded = await awaitWithSignal(uploadPromise, options.signal);
    return { kind: 'provider', id: uploaded.voiceId, source: 'auto' };
  }

  /**
   * Explicitly re-uploads a local reference audio clip to obtain a fresh cloud voice ID.
   * Ordering: upload and persist the new ID first so a network error never destroys a working old ID,
   * then best-effort delete the replaced remote ID when the provider supports remote deletion.
   */
  async refreshVoice(
    options: PrepareTTSVoiceOptions & { readonly audio: Omit<TTSLocalVoice, 'kind'> },
  ): Promise<TTSVoice> {
    const record = this.requireRecord(options.providerId);
    const characterName = requireNonEmptyField(options.characterName, 'Character name');
    const modelId = requireNonEmptyField(options.modelId, 'Model id');

    if (!record.provider.uploadVoice) {
      return {
        kind: 'local',
        audioPath: options.audio.audioPath,
        promptText: options.audio.promptText,
        promptLanguage: options.audio.promptLanguage,
      };
    }

    const voiceKey = ttsVoiceKey(characterName, modelId);
    const previous = record.voices.get(voiceKey);
    const previousVoiceId = previous?.source === 'auto' ? previous.voiceId : undefined;

    const voiceId = await runWithTimeout(
      VOICE_UPLOAD_TIMEOUT_MS,
      options.signal,
      'TTS voice upload',
      (effectiveSignal) => record.provider.uploadVoice!(modelId, options.audio, effectiveSignal),
    );

    const saved: TTSCloudVoice = {
      characterName,
      providerId: record.provider.id,
      modelId,
      source: 'auto',
      voiceId,
    };
    this.store.upsertVoice(saved);
    record.voices.set(voiceKey, saved);
    this.emit({ type: 'tts_voice_upserted', voice: saved });

    if (previousVoiceId && previousVoiceId !== voiceId && record.provider.deleteVoice) {
      try {
        await runWithTimeout(
          VOICE_DELETE_TIMEOUT_MS,
          options.signal,
          'TTS voice deletion',
          (effectiveSignal) => record.provider.deleteVoice!(modelId, previousVoiceId, effectiveSignal),
        );
      } catch {
        // Best-effort remote quota cleanup; failure or unsupported_operation must never fail the newly saved voice.
      }
    }

    return { kind: 'provider', id: saved.voiceId, source: 'auto' };
  }

  /**
   * Validates a TTS provider and modelId end to end.
   * When passed a character target, reuses persisted tts_voices and auto-retries once if an
   * auto-registered cloud voice returns tts/voice_not_found before any audio arrives.
   */
  async validate(
    providerId: string,
    modelId: string,
    target:
      | TTSVoice
      | {
          readonly characterName: string;
          readonly audio?: Omit<TTSLocalVoice, 'kind'>;
        },
    text = DEFAULT_VALIDATE_TEXT,
  ): Promise<ProviderValidationResult> {
    const record = this.requireRecord(providerId);
    const startedAt = Date.now();
    const signal = AbortSignal.timeout(VALIDATE_TIMEOUT_MS);
    const probeText = text.trim() || DEFAULT_VALIDATE_TEXT;

    try {
      const tts = this.createTTS(providerId, modelId);
      if ('characterName' in target) {
        let voice = await this.prepareVoice({
          characterName: target.characterName,
          providerId,
          modelId,
          ...(target.audio ? { audio: target.audio } : {}),
          signal,
        });
        let receivedAudioChunk = false;
        try {
          for await (const event of tts({ text: probeText, voice, signal })) {
            if (event.type === 'audio_chunk') receivedAudioChunk = true;
          }
        } catch (error) {
          if (
            !receivedAudioChunk
            && voice.kind === 'provider'
            && voice.source === 'auto'
            && target.audio
            && isTTSError(error)
            && error.code === 'tts/voice_not_found'
          ) {
            this.invalidateAutoVoice(target.characterName, providerId, modelId);
            voice = await this.prepareVoice({
              characterName: target.characterName,
              providerId,
              modelId,
              audio: target.audio,
              signal,
            });
            for await (const _event of tts({ text: probeText, voice, signal })) {
              // Drain retried synthesis stream.
            }
          } else {
            throw error;
          }
        }
      } else {
        let effectiveVoice: TTSVoice = target;
        if (target.kind === 'local' && record.provider.uploadVoice) {
          const uploadedId = await record.provider.uploadVoice(
            requireNonEmptyField(modelId, 'Model id'),
            target,
            signal,
          );
          effectiveVoice = { kind: 'provider', id: uploadedId, source: 'auto' };
        }
        for await (const _event of tts({ text: probeText, voice: effectiveVoice, signal })) {
          // Drain the full PCM stream to confirm audio frames arrive cleanly.
        }
      }
      return { ok: true, latencyMs: Date.now() - startedAt };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Builds a reusable stateless TTS synthesis function. Does not require modelId to be saved in tts_models. */
  createTTS(providerId: string, modelId: string): TTS {
    const provider = this.get(providerId);
    const normalizedModelId = requireNonEmptyField(modelId, 'Model id');
    const secret = resolveAuthSecret(provider.id, provider.auth);

    return createTTSClient({
      providerId: provider.id,
      modelId: normalizedModelId,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      ...(secret !== undefined ? { apiKey: secret } : {}),
      ...(provider.headers ? { headers: provider.headers } : {}),
      ...(provider.extraBody ? { extraBody: provider.extraBody } : {}),
    });
  }

  private requireRecord(providerId: string): TTSProviderRecord {
    const record = this.providers.get(providerId);
    if (!record) {
      throw new ProviderError('provider/not_found', `TTS provider "${providerId}" was not found`);
    }
    return record;
  }

  private requireModel(record: TTSProviderRecord, modelId: string): TTSModel {
    const model = record.models.get(modelId);
    if (!model) {
      throw new ProviderError(
        'provider/model_not_found',
        `TTS model "${modelId}" was not found under provider "${record.provider.id}"`,
      );
    }
    return model;
  }

  private syncProviderModels(record: TTSProviderRecord): void {
    record.provider = {
      ...record.provider,
      models: sortedModels(record.models),
    };
  }
}
