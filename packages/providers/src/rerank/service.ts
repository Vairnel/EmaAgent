import { createRerank as createRerankClient, type Rerank } from '@ema-agent/rerank';
import type { Database } from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
import type { ProviderEvent, ProviderServiceOptions } from '../events.js';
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
import type { ProviderValidationResult } from '../types.js';
import {
  BUILTIN_RERANK_PROVIDERS,
  isBuiltinRerankProvider,
} from './providers/index.js';
import { RerankProviderStore } from './store.js';
import type {
  CreateRerankModelOptions,
  CreateRerankProviderOptions,
  RerankModel,
  RerankProvider,
  UpdateRerankModelOptions,
  UpdateRerankProviderOptions,
} from './types.js';

const VALIDATE_TIMEOUT_MS = 10_000;

interface RerankProviderRecord {
  provider: RerankProvider;
  models: Map<string, RerankModel>;
}

function sortedModels(models: ReadonlyMap<string, RerankModel>): readonly RerankModel[] {
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Manages rerank providers, manually configured models, live ping validation, and Rerank handle creation. */
export class RerankProviderService {
  private readonly store: RerankProviderStore;
  private readonly emit: (event: ProviderEvent) => void;
  private readonly providers = new Map<string, RerankProviderRecord>();

  constructor(db: Database, options: ProviderServiceOptions = {}) {
    this.store = new RerankProviderStore(db);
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

    for (const builtin of BUILTIN_RERANK_PROVIDERS) {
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

  list(): RerankProvider[] {
    return [...this.providers.values()]
      .map((record) => record.provider)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  get(providerId: string): RerankProvider {
    return this.requireRecord(providerId).provider;
  }

  create(options: CreateRerankProviderOptions): RerankProvider {
    assertValidProviderId(options.id);
    if (this.providers.has(options.id) || isBuiltinRerankProvider(options.id)) {
      throw new ProviderError('provider/already_exists', `Rerank provider "${options.id}" already exists`);
    }

    const icon = normalizeOptionalText(options.icon);
    const headers = normalizeHeaders(options.headers);
    const extraBody = normalizeExtraBody(options.extraBody);

    const provider: RerankProvider = {
      id: options.id,
      name: normalizeProviderName(options.name),
      ...(icon ? { icon } : {}),
      isBuiltin: false,
      auth: normalizeProviderAuth(options.auth),
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      baseUrl: assertValidBaseUrl(options.baseUrl),
      models: [],
    };

    this.store.createProvider(provider);
    this.providers.set(provider.id, { provider, models: new Map() });
    this.emit({ type: 'provider_upserted', modality: 'rerank', provider });
    return provider;
  }

  update(providerId: string, options: UpdateRerankProviderOptions): RerankProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    const name = options.name === undefined ? current.name : normalizeProviderName(options.name);
    const icon = options.icon === undefined ? current.icon : normalizeOptionalText(options.icon);
    const auth = options.auth === undefined ? current.auth : normalizeProviderAuth(options.auth);
    const baseUrl = options.baseUrl === undefined ? current.baseUrl : assertValidBaseUrl(options.baseUrl);
    const headers = options.headers === undefined ? current.headers : normalizeHeaders(options.headers);
    const extraBody = options.extraBody === undefined ? current.extraBody : normalizeExtraBody(options.extraBody);

    const updated: RerankProvider = {
      id: current.id,
      name,
      ...(icon ? { icon } : {}),
      isBuiltin: current.isBuiltin,
      auth,
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      baseUrl,
      models: current.models,
    };

    this.store.saveProvider(updated, current.auth.type);
    record.provider = updated;
    this.emit({ type: 'provider_upserted', modality: 'rerank', provider: updated });
    return updated;
  }

  delete(providerId: string): void {
    const record = this.requireRecord(providerId);
    if (isBuiltinRerankProvider(providerId)) {
      throw new ProviderError('provider/builtin_protected', `Built-in rerank provider "${providerId}" cannot be deleted`);
    }

    const unbound = this.store.deleteProvider(providerId, record.provider.auth.type === 'oauth');
    this.providers.delete(providerId);
    this.emit({ type: 'provider_deleted', modality: 'rerank', providerId });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  listModels(providerId: string): readonly RerankModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, options: CreateRerankModelOptions): RerankModel {
    const record = this.requireRecord(providerId);
    const modelId = options.id.trim();
    if (!modelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }
    if (record.models.has(modelId)) {
      throw new ProviderError(
        'provider/already_exists',
        `Rerank model "${modelId}" already exists under provider "${providerId}"`,
      );
    }

    const name = normalizeOptionalText(options.name);
    const model: RerankModel = {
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
      modality: 'rerank',
      providerId,
      model,
    });
    return model;
  }

  updateModel(providerId: string, modelId: string, options: UpdateRerankModelOptions): RerankModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = options.name === undefined ? existing.name : normalizeOptionalText(options.name);
    const updated: RerankModel = {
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
      modality: 'rerank',
      providerId,
      model: updated,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return updated;
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): RerankModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const updated: RerankModel = { ...existing, enabled };
    const unbound = this.store.setModelEnabled(providerId, modelId, enabled);
    record.models.set(modelId, updated);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_enabled_changed',
      modality: 'rerank',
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
      modality: 'rerank',
      providerId,
      modelId,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  /** Sends a minimal rerank request ('ping' against two tiny strings) with a 10-second timeout. */
  async validate(providerId: string, modelId: string): Promise<ProviderValidationResult> {
    this.requireRecord(providerId);
    const startedAt = Date.now();
    try {
      const rerank = this.createRerank(providerId, modelId);
      await rerank({
        query: 'ping',
        documents: ['a', 'b'],
        topK: 1,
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

  /** Builds a reusable Rerank handle. Does not require modelId to be saved in rerank_models. */
  createRerank(providerId: string, modelId: string): Rerank {
    const provider = this.get(providerId);
    const normalizedModelId = modelId.trim();
    if (!normalizedModelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }

    const secret = resolveAuthSecret(provider.id, provider.auth);
    return createRerankClient({
      providerId: provider.id,
      modelId: normalizedModelId,
      baseUrl: provider.baseUrl,
      ...(secret !== undefined ? { apiKey: secret } : {}),
      ...(provider.headers ? { headers: provider.headers } : {}),
      ...(provider.extraBody ? { extraBody: provider.extraBody } : {}),
    });
  }

  private requireRecord(providerId: string): RerankProviderRecord {
    const record = this.providers.get(providerId);
    if (!record) {
      throw new ProviderError('provider/not_found', `Rerank provider "${providerId}" was not found`);
    }
    return record;
  }

  private requireModel(record: RerankProviderRecord, modelId: string): RerankModel {
    const model = record.models.get(modelId);
    if (!model) {
      throw new ProviderError(
        'provider/model_not_found',
        `Rerank model "${modelId}" was not found under provider "${record.provider.id}"`,
      );
    }
    return model;
  }

  private syncProviderModels(record: RerankProviderRecord): void {
    record.provider = {
      ...record.provider,
      models: sortedModels(record.models),
    };
  }
}
