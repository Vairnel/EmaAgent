import {
  createTTS as createTTSClient,
  type TTS,
  type TTSVoice,
} from '@ema-agent/tts';
import type { Database } from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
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
import { TTSProviderStore } from './store.js';
import type {
  CreateTTSModel,
  TTSModel,
  TTSProvider,
  UpdateTTSModel,
  UpdateTTSProvider,
} from './types.js';

const VALIDATE_TIMEOUT_MS = 30_000;
const DEFAULT_VALIDATE_TEXT = '你好.';

interface TTSProviderRecord {
  provider: TTSProvider;
  models: Map<string, TTSModel>;
}

function sortedModels(models: ReadonlyMap<string, TTSModel>): readonly TTSModel[] {
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Manages the enumerated built-in TTS providers (siliconflow, dashscope, gpt-sovits), manually configured
 * models, live validation against a caller-provided character voice, and stateless TTS handle creation.
 */
export class TTSProviderService {
  private readonly store: TTSProviderStore;
  private readonly providers = new Map<string, TTSProviderRecord>();

  constructor(db: Database) {
    this.store = new TTSProviderStore(db);
  }

  /** Hydrates built-in TTS defaults overlaid with SQLite edits and persisted models without writing untouched built-ins. */
  init(): void {
    const { savedProviders, savedModelsByProvider } = this.store.loadAll();
    this.providers.clear();

    for (const builtin of BUILTIN_TTS_PROVIDERS) {
      const effective = savedProviders.get(builtin.id) ?? builtin;
      const models = new Map(savedModelsByProvider.get(builtin.id));
      this.providers.set(builtin.id, {
        provider: { ...effective, models: sortedModels(models) },
        models,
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

  update(providerId: string, data: UpdateTTSProvider): TTSProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    const name = data.name === undefined ? current.name : normalizeProviderName(data.name);
    const icon = data.icon === undefined ? current.icon : normalizeOptionalText(data.icon);
    const auth = data.auth === undefined ? current.auth : normalizeProviderAuth(data.auth);
    const baseUrl = data.baseUrl === undefined ? current.baseUrl : assertValidBaseUrl(data.baseUrl);
    const headers = data.headers === undefined ? current.headers : normalizeHeaders(data.headers);
    const extraBody = data.extraBody === undefined ? current.extraBody : normalizeExtraBody(data.extraBody);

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
    };

    this.store.updateProvider(updated);
    record.provider = updated;
    return updated;
  }

  listModels(providerId: string): readonly TTSModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, data: CreateTTSModel): TTSModel {
    const record = this.requireRecord(providerId);
    const modelId = data.id.trim();
    if (!modelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }
    if (record.models.has(modelId)) {
      throw new ProviderError(
        'provider/already_exists',
        `TTS model "${modelId}" already exists under provider "${providerId}"`,
      );
    }

    const name = normalizeOptionalText(data.name);
    const model: TTSModel = {
      id: modelId,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: data.enabled ?? true,
    };

    this.store.upsertModel(providerId, model);
    record.models.set(model.id, model);
    this.syncProviderModels(record);
    return model;
  }

  updateModel(providerId: string, modelId: string, data: UpdateTTSModel): TTSModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = data.name === undefined ? existing.name : normalizeOptionalText(data.name);
    const updated: TTSModel = {
      id: existing.id,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: data.enabled ?? existing.enabled,
    };

    this.store.upsertModel(providerId, updated);
    record.models.set(updated.id, updated);
    this.syncProviderModels(record);
    return updated;
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): TTSModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const updated: TTSModel = { ...existing, enabled };
    this.store.setModelEnabled(providerId, modelId, enabled);
    record.models.set(modelId, updated);
    this.syncProviderModels(record);
    return updated;
  }

  deleteModel(providerId: string, modelId: string): void {
    const record = this.requireRecord(providerId);
    this.requireModel(record, modelId);

    this.store.deleteModel(providerId, modelId);
    record.models.delete(modelId);
    this.syncProviderModels(record);
  }

  /**
   * Validates a TTS provider and manually entered modelId end to end using a caller-supplied voice
   * (typically resolved from the active character's primary voice sample or VoiceRegistrationCache).
   * When voice.kind === 'provider', synthesis runs directly without re-enrolling a duplicate cloud voice slot.
   */
  async validate(
    providerId: string,
    modelId: string,
    voice: TTSVoice,
    text = DEFAULT_VALIDATE_TEXT,
  ): Promise<ProviderValidationResult> {
    this.requireRecord(providerId);
    const startedAt = Date.now();
    const signal = AbortSignal.timeout(VALIDATE_TIMEOUT_MS);
    try {
      const tts = this.createTTS(providerId, modelId);
      const effectiveVoice = voice.kind === 'reference'
        ? await tts.prepareVoice(voice, signal)
        : voice;
      const probeText = text.trim() || DEFAULT_VALIDATE_TEXT;
      for await (const _event of tts.speak({ text: probeText, voice: effectiveVoice, signal })) {
        // Drain the full validated PCM stream to confirm audio frames arrive cleanly.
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

  /** Builds a reusable stateless TTS handle. Does not require modelId to be saved in tts_models. */
  createTTS(providerId: string, modelId: string): TTS {
    const provider = this.get(providerId);
    const normalizedModelId = modelId.trim();
    if (!normalizedModelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }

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
