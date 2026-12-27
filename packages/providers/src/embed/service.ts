import {
  createEmbed as createEmbedClient,
  type Embed,
  type EmbedProtocol,
} from '@ema-agent/embed';
import type { Database } from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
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
  private readonly providers = new Map<string, EmbedProviderRecord>();

  constructor(db: Database) {
    this.store = new EmbedProviderStore(db);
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

  create(data: CreateEmbedProviderOptions): EmbedProvider {
    assertValidProviderId(data.id);
    if (this.providers.has(data.id) || isBuiltinEmbedProvider(data.id)) {
      throw new ProviderError('provider/already_exists', `Embedding provider "${data.id}" already exists`);
    }

    const template = resolveEmbedProviderTemplate(data.id);
    const icon = normalizeOptionalText(data.icon);
    const headers = normalizeHeaders(data.headers);
    const extraBody = normalizeExtraBody(data.extraBody);

    const provider: EmbedProvider = {
      id: data.id,
      name: normalizeProviderName(data.name),
      ...(icon ? { icon } : {}),
      isBuiltin: false,
      auth: normalizeProviderAuth(data.auth),
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      protocol: normalizeEmbedProtocol(data.protocol),
      supportedProtocols: template.supportedProtocols,
      models: [],
    };

    this.store.createProvider(provider);
    this.providers.set(provider.id, { provider, models: new Map() });
    return provider;
  }

  update(providerId: string, data: UpdateEmbedProviderOptions): EmbedProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    let protocol = current.protocol;
    if (data.protocol !== undefined) {
      const supported = current.supportedProtocols.some((entry) => entry.type === data.protocol!.type);
      if (!supported) {
        throw new ProviderError(
          'provider/protocol_unsupported',
          `Embedding provider "${providerId}" does not support protocol "${data.protocol.type}"`,
        );
      }
      protocol = normalizeEmbedProtocol(data.protocol);
    }

    const name = data.name === undefined ? current.name : normalizeProviderName(data.name);
    const icon = data.icon === undefined ? current.icon : normalizeOptionalText(data.icon);
    const auth = data.auth === undefined ? current.auth : normalizeProviderAuth(data.auth);
    const headers = data.headers === undefined ? current.headers : normalizeHeaders(data.headers);
    const extraBody = data.extraBody === undefined ? current.extraBody : normalizeExtraBody(data.extraBody);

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
    return updated;
  }

  delete(providerId: string): void {
    const record = this.requireRecord(providerId);
    if (isBuiltinEmbedProvider(providerId)) {
      throw new ProviderError('provider/builtin_protected', `Built-in embedding provider "${providerId}" cannot be deleted`);
    }

    this.store.deleteProvider(providerId, record.provider.auth.type === 'oauth');
    this.providers.delete(providerId);
  }

  listModels(providerId: string): readonly EmbedModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, data: CreateEmbedModelOptions): EmbedModel {
    const record = this.requireRecord(providerId);
    const modelId = data.id.trim();
    if (!modelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }
    if (record.models.has(modelId)) {
      throw new ProviderError(
        'provider/already_exists',
        `Embedding model "${modelId}" already exists under provider "${providerId}"`,
      );
    }

    const dim = assertPositiveInteger(data.dim, 'dim');
    const name = normalizeOptionalText(data.name);

    const model: EmbedModel = {
      id: modelId,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: data.enabled ?? true,
      dim,
    };

    this.store.upsertModel(providerId, model);
    record.models.set(model.id, model);
    this.syncProviderModels(record);
    return model;
  }

  updateModel(providerId: string, modelId: string, data: UpdateEmbedModelOptions): EmbedModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = data.name === undefined ? existing.name : normalizeOptionalText(data.name);
    const dim = data.dim === undefined ? existing.dim : assertPositiveInteger(data.dim, 'dim');

    const updated: EmbedModel = {
      id: existing.id,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: data.enabled ?? existing.enabled,
      dim,
    };

    this.store.upsertModel(providerId, updated);
    record.models.set(updated.id, updated);
    this.syncProviderModels(record);
    return updated;
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): EmbedModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const updated: EmbedModel = { ...existing, enabled };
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
