import {
  createEmbed as createEmbedClient,
  type Embed,
  type EmbedProtocol,
} from '@ema-agent/embed';
import type { Database } from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
import type { ProviderEvent, ProviderServiceOptions } from '../events.js';
import {
  assertPositiveInteger,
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
  BUILTIN_EMBED_PROVIDERS,
  isBuiltinEmbedProvider,
  resolveEmbedProviderTemplate,
} from './providers/index.js';
import { EmbedProviderStore } from './store.js';
import type {
  CreateEmbedModelOptions,
  CreateEmbedProviderOptions,
  EmbedModel,
  EmbedProvider,
  EmbedValidationResult,
  UpdateEmbedModelOptions,
  UpdateEmbedProviderOptions,
} from './types.js';

const VALIDATE_TIMEOUT_MS = 10_000;

interface EmbedProviderRecord {
  provider: EmbedProvider;
  models: Map<string, EmbedModel>;
}

function normalizeEmbedProtocol(protocol: EmbedProtocol): EmbedProtocol {
  const baseUrl = assertValidBaseUrl(protocol.baseUrl);
  return { ...protocol, baseUrl };
}

function sortedModels(models: ReadonlyMap<string, EmbedModel>): readonly EmbedModel[] {
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Manages embedding providers, manually configured models, live ping validation, and Embed handle creation. */
export class EmbedProviderService {
  private readonly store: EmbedProviderStore;
  private readonly emit: (event: ProviderEvent) => void;
  private readonly providers = new Map<string, EmbedProviderRecord>();

  constructor(db: Database, options: ProviderServiceOptions = {}) {
    this.store = new EmbedProviderStore(db);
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

    for (const builtin of BUILTIN_EMBED_PROVIDERS) {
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

  list(): EmbedProvider[] {
    return [...this.providers.values()]
      .map((record) => record.provider)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  get(providerId: string): EmbedProvider {
    return this.requireRecord(providerId).provider;
  }

  create(options: CreateEmbedProviderOptions): EmbedProvider {
    assertValidProviderId(options.id);
    if (this.providers.has(options.id) || isBuiltinEmbedProvider(options.id)) {
      throw new ProviderError('provider/already_exists', `Embedding provider "${options.id}" already exists`);
    }

    const template = resolveEmbedProviderTemplate(options.id);
    const icon = normalizeOptionalText(options.icon);
    const headers = normalizeHeaders(options.headers);
    const extraBody = normalizeExtraBody(options.extraBody);

    const provider: EmbedProvider = {
      id: options.id,
      name: normalizeProviderName(options.name),
      ...(icon ? { icon } : {}),
      isBuiltin: false,
      auth: normalizeProviderAuth(options.auth),
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      protocol: normalizeEmbedProtocol(options.protocol),
      supportedProtocols: template.supportedProtocols,
      models: [],
    };

    this.store.createProvider(provider);
    this.providers.set(provider.id, { provider, models: new Map() });
    this.emit({ type: 'provider_upserted', modality: 'embed', provider });
    return provider;
  }

  update(providerId: string, options: UpdateEmbedProviderOptions): EmbedProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    let protocol = current.protocol;
    if (options.protocol !== undefined) {
      const supported = current.supportedProtocols.some((entry) => entry.type === options.protocol!.type);
      if (!supported) {
        throw new ProviderError(
          'provider/protocol_unsupported',
          `Embedding provider "${providerId}" does not support protocol "${options.protocol.type}"`,
        );
      }
      protocol = normalizeEmbedProtocol(options.protocol);
    }

    const name = options.name === undefined ? current.name : normalizeProviderName(options.name);
    const icon = options.icon === undefined ? current.icon : normalizeOptionalText(options.icon);
    const auth = options.auth === undefined ? current.auth : normalizeProviderAuth(options.auth);
    const headers = options.headers === undefined ? current.headers : normalizeHeaders(options.headers);
    const extraBody = options.extraBody === undefined ? current.extraBody : normalizeExtraBody(options.extraBody);

    const updated: EmbedProvider = {
      id: current.id,
      name,
      ...(icon ? { icon } : {}),
      isBuiltin: current.isBuiltin,
      auth,
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      protocol,
      supportedProtocols: current.supportedProtocols,
      models: current.models,
    };

    this.store.saveProvider(updated, current.auth.type);
    record.provider = updated;
    this.emit({ type: 'provider_upserted', modality: 'embed', provider: updated });
    return updated;
  }

  delete(providerId: string): void {
    const record = this.requireRecord(providerId);
    if (isBuiltinEmbedProvider(providerId)) {
      throw new ProviderError('provider/builtin_protected', `Built-in embedding provider "${providerId}" cannot be deleted`);
    }

    const unbound = this.store.deleteProvider(providerId, record.provider.auth.type === 'oauth');
    this.providers.delete(providerId);
    this.emit({ type: 'provider_deleted', modality: 'embed', providerId });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  listModels(providerId: string): readonly EmbedModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, options: CreateEmbedModelOptions): EmbedModel {
    const record = this.requireRecord(providerId);
    const modelId = options.id.trim();
    if (!modelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }
    if (record.models.has(modelId)) {
      throw new ProviderError(
        'provider/already_exists',
        `Embedding model "${modelId}" already exists under provider "${providerId}"`,
      );
    }

    const dim = assertPositiveInteger(options.dim, 'dim');
    const name = normalizeOptionalText(options.name);

    const model: EmbedModel = {
      id: modelId,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: options.enabled ?? true,
      dim,
    };

    this.store.upsertModel(providerId, model);
    record.models.set(model.id, model);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_upserted',
      modality: 'embed',
      providerId,
      model,
    });
    return model;
  }

  updateModel(providerId: string, modelId: string, options: UpdateEmbedModelOptions): EmbedModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = options.name === undefined ? existing.name : normalizeOptionalText(options.name);
    const dim = options.dim === undefined ? existing.dim : assertPositiveInteger(options.dim, 'dim');

    const updated: EmbedModel = {
      id: existing.id,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: options.enabled ?? existing.enabled,
      dim,
    };

    const unbound = this.store.upsertModel(providerId, updated);
    record.models.set(updated.id, updated);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_upserted',
      modality: 'embed',
      providerId,
      model: updated,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return updated;
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): EmbedModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const updated: EmbedModel = { ...existing, enabled };
    const unbound = this.store.setModelEnabled(providerId, modelId, enabled);
    record.models.set(modelId, updated);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_enabled_changed',
      modality: 'embed',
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
      modality: 'embed',
      providerId,
      modelId,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  /**
   * Sends a minimal single-text embedding request ('ping') with a 10-second timeout.
   * When modelId is saved under this provider, also checks that the returned vector dimension matches model.dim.
   */
  async validate(providerId: string, modelId: string): Promise<EmbedValidationResult> {
    const record = this.requireRecord(providerId);
    const startedAt = Date.now();
    try {
      const embed = this.createEmbed(providerId, modelId);
      const result = await embed({
        texts: ['ping'],
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - startedAt;
      const savedModel = record.models.get(modelId.trim());
      if (savedModel && result.dim !== savedModel.dim) {
        return {
          ok: false,
          latencyMs,
          actualDim: result.dim,
          error: `Embedding model "${savedModel.id}" returned dimension ${result.dim}, expected configured dim ${savedModel.dim}`,
        };
      }
      return { ok: true, latencyMs, actualDim: result.dim };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Builds a reusable Embed handle. Does not require modelId to be saved in embed_models. */
  createEmbed(providerId: string, modelId: string): Embed {
    const provider = this.get(providerId);
    const normalizedModelId = modelId.trim();
    if (!normalizedModelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }

    const secret = resolveAuthSecret(provider.id, provider.auth);
    return createEmbedClient({
      providerId: provider.id,
      modelId: normalizedModelId,
      protocol: provider.protocol,
      ...(secret !== undefined ? { apiKey: secret } : {}),
      ...(provider.headers ? { headers: provider.headers } : {}),
      ...(provider.extraBody ? { extraBody: provider.extraBody } : {}),
    });
  }

  private requireRecord(providerId: string): EmbedProviderRecord {
    const record = this.providers.get(providerId);
    if (!record) {
      throw new ProviderError('provider/not_found', `Embedding provider "${providerId}" was not found`);
    }
    return record;
  }

  private requireModel(record: EmbedProviderRecord, modelId: string): EmbedModel {
    const model = record.models.get(modelId);
    if (!model) {
      throw new ProviderError(
        'provider/model_not_found',
        `Embedding model "${modelId}" was not found under provider "${record.provider.id}"`,
      );
    }
    return model;
  }

  private syncProviderModels(record: EmbedProviderRecord): void {
    record.provider = {
      ...record.provider,
      models: sortedModels(record.models),
    };
  }
}
