import { createSTT as createSTTClient, type STT } from '@ema-agent/stt';
import type { Database } from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
import type { ProviderEvent, ProviderServiceOptions } from '../events.js';
import type { ProviderValidationResult } from '../types.js';
import {
  assertValidBaseUrl,
  assertValidProviderId,
  normalizeExtraBody,
  normalizeHeaders,
  normalizeOptionalText,
  normalizeProviderAuth,
  normalizeProviderName,
  resolveAuthSecret,
} from '../validation/index.js';
import {
  BUILTIN_STT_PROVIDERS,
  isBuiltinSTTProvider,
} from './providers/index.js';
import { STTProviderStore } from './store.js';
import type {
  CreateSTTModelOptions,
  CreateSTTProviderOptions,
  STTModel,
  STTProvider,
  UpdateSTTModelOptions,
  UpdateSTTProviderOptions,
} from './types.js';

const VALIDATE_TIMEOUT_MS = 10_000;
const PROBE_SAMPLE_RATE = 16_000;
const PROBE_DURATION_SAMPLES = 8_000; // 0.5 seconds at 16 kHz mono 16-bit PCM.

/** Builds a valid 0.5-second silent 16 kHz mono PCM16LE WAV used by STT connectivity probes. */
function createValidationProbeWav(): Uint8Array {
  const channels = 1;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = PROBE_SAMPLE_RATE * blockAlign;
  const pcmBytes = PROBE_DURATION_SAMPLES * blockAlign;
  const wav = Buffer.alloc(44 + pcmBytes);

  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcmBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM linear format
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(PROBE_SAMPLE_RATE, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcmBytes, 40);
  return new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength);
}

const VALIDATION_PROBE_WAV = createValidationProbeWav();

interface STTProviderRecord {
  provider: STTProvider;
  models: Map<string, STTModel>;
}

function sortedModels(models: ReadonlyMap<string, STTModel>): readonly STTModel[] {
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Manages STT providers, manually configured models, live WAV probe validation, and STT handle creation. */
export class STTProviderService {
  private readonly store: STTProviderStore;
  private readonly emit: (event: ProviderEvent) => void;
  private readonly providers = new Map<string, STTProviderRecord>();

  constructor(db: Database, options: ProviderServiceOptions = {}) {
    this.store = new STTProviderStore(db);
    this.emit = (event) => {
      try {
        options.emit?.(event);
      } catch {
        // Event sink failures must never roll back or fail already-committed provider changes.
      }
    };
  }

  /** Hydrates built-in defaults overlaid with SQLite edits and persisted models without writing untouched built-ins. */
  init(): void {
    const { savedProviders, savedModelsByProvider } = this.store.loadAll();
    this.providers.clear();

    for (const builtin of BUILTIN_STT_PROVIDERS) {
      const effective = savedProviders.get(builtin.id) ?? builtin;
      const models = new Map(savedModelsByProvider.get(builtin.id));
      this.providers.set(builtin.id, {
        provider: { ...effective, models: sortedModels(models) },
        models,
      });
    }

    for (const [providerId, customProvider] of savedProviders) {
      if (this.providers.has(providerId)) continue;
      const models = new Map(savedModelsByProvider.get(providerId));
      this.providers.set(providerId, {
        provider: { ...customProvider, models: sortedModels(models) },
        models,
      });
    }
  }

  list(): STTProvider[] {
    return [...this.providers.values()]
      .map((record) => record.provider)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  get(providerId: string): STTProvider {
    return this.requireRecord(providerId).provider;
  }

  create(options: CreateSTTProviderOptions): STTProvider {
    assertValidProviderId(options.id);
    if (this.providers.has(options.id) || isBuiltinSTTProvider(options.id)) {
      throw new ProviderError('provider/already_exists', `STT provider "${options.id}" already exists`);
    }

    const icon = normalizeOptionalText(options.icon);
    const headers = normalizeHeaders(options.headers);
    const extraBody = normalizeExtraBody(options.extraBody);

    const provider: STTProvider = {
      id: options.id,
      name: normalizeProviderName(options.name),
      ...(icon ? { icon } : {}),
      isBuiltin: false,
      auth: normalizeProviderAuth(options.auth),
      baseUrl: assertValidBaseUrl(options.baseUrl),
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      models: [],
    };

    this.store.createProvider(provider);
    this.providers.set(provider.id, { provider, models: new Map() });
    this.emit({ type: 'provider_upserted', modality: 'stt', provider });
    return provider;
  }

  update(providerId: string, options: UpdateSTTProviderOptions): STTProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    const name = options.name === undefined ? current.name : normalizeProviderName(options.name);
    const icon = options.icon === undefined ? current.icon : normalizeOptionalText(options.icon);
    const auth = options.auth === undefined ? current.auth : normalizeProviderAuth(options.auth);
    const baseUrl = options.baseUrl === undefined ? current.baseUrl : assertValidBaseUrl(options.baseUrl);
    const headers = options.headers === undefined ? current.headers : normalizeHeaders(options.headers);
    const extraBody = options.extraBody === undefined ? current.extraBody : normalizeExtraBody(options.extraBody);

    const updated: STTProvider = {
      id: current.id,
      name,
      ...(icon ? { icon } : {}),
      isBuiltin: current.isBuiltin,
      auth,
      baseUrl,
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      models: current.models,
    };

    this.store.updateProvider(updated);
    record.provider = updated;
    this.emit({ type: 'provider_upserted', modality: 'stt', provider: updated });
    return updated;
  }

  delete(providerId: string): void {
    this.requireRecord(providerId);
    if (isBuiltinSTTProvider(providerId)) {
      throw new ProviderError('provider/builtin_protected', `Built-in provider "${providerId}" cannot be deleted`);
    }

    const unbound = this.store.deleteProvider(providerId);
    this.providers.delete(providerId);
    this.emit({ type: 'provider_deleted', modality: 'stt', providerId });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  listModels(providerId: string): readonly STTModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, options: CreateSTTModelOptions): STTModel {
    const record = this.requireRecord(providerId);
    const modelId = options.id.trim();
    if (!modelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }
    if (record.models.has(modelId)) {
      throw new ProviderError(
        'provider/already_exists',
        `STT model "${modelId}" already exists under provider "${providerId}"`,
      );
    }

    const name = normalizeOptionalText(options.name);
    const model: STTModel = {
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
      modality: 'stt',
      providerId,
      model,
    });
    return model;
  }

  updateModel(providerId: string, modelId: string, options: UpdateSTTModelOptions): STTModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = options.name === undefined ? existing.name : normalizeOptionalText(options.name);
    const updated: STTModel = {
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
      modality: 'stt',
      providerId,
      model: updated,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return updated;
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): STTModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const updated: STTModel = { ...existing, enabled };
    const unbound = this.store.setModelEnabled(providerId, modelId, enabled);
    record.models.set(modelId, updated);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_enabled_changed',
      modality: 'stt',
      providerId,
      modelId,
      enabled,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return updated;
  }

  deleteModel(providerId: string, modelId: string): void {
    const record = this.requireRecord(providerId);
    this.requireModel(record, modelId);

    const unbound = this.store.deleteModel(providerId, modelId);
    record.models.delete(modelId);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_deleted',
      modality: 'stt',
      providerId,
      modelId,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  /**
   * Sends a minimal 0.5-second 16 kHz mono WAV clip to POST /audio/transcriptions with a 10-second timeout
   * to verify the provider URL, credentials, and manually configured modelId end to end.
   */
  async validate(providerId: string, modelId: string): Promise<ProviderValidationResult> {
    this.requireRecord(providerId);
    const startedAt = Date.now();
    try {
      const stt = this.createSTT(providerId, modelId);
      await stt({
        audio: VALIDATION_PROBE_WAV,
        mimeType: 'audio/wav',
        filename: 'probe.wav',
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
      return { ok: true, latencyMs: Date.now() - startedAt };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Builds a reusable STT handle. Does not require modelId to be saved in stt_models. */
  createSTT(providerId: string, modelId: string): STT {
    const provider = this.get(providerId);
    const normalizedModelId = modelId.trim();
    if (!normalizedModelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }

    const secret = resolveAuthSecret(provider.id, provider.auth);
    return createSTTClient({
      providerId: provider.id,
      modelId: normalizedModelId,
      baseUrl: provider.baseUrl,
      ...(secret !== undefined ? { apiKey: secret } : {}),
      ...(provider.headers ? { headers: provider.headers } : {}),
      ...(provider.extraBody ? { extraBody: provider.extraBody } : {}),
    });
  }

  private requireRecord(providerId: string): STTProviderRecord {
    const record = this.providers.get(providerId);
    if (!record) {
      throw new ProviderError('provider/not_found', `STT provider "${providerId}" was not found`);
    }
    return record;
  }

  private requireModel(record: STTProviderRecord, modelId: string): STTModel {
    const model = record.models.get(modelId);
    if (!model) {
      throw new ProviderError(
        'provider/model_not_found',
        `STT model "${modelId}" was not found under provider "${record.provider.id}"`,
      );
    }
    return model;
  }

  private syncProviderModels(record: STTProviderRecord): void {
    record.provider = {
      ...record.provider,
      models: sortedModels(record.models),
    };
  }
}
