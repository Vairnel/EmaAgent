import {
  createLLMCompletion,
  createLLMStream,
  type LLMComplete,
  type LLMConfig,
  type LLMProtocol,
  type LLMProtocolType,
  type LLMStream,
  type ThinkingMode,
} from '@ema-agent/llm';
import type { Database } from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
import type { ProviderEvent, ProviderServiceOptions } from '../events.js';
import type { ProviderValidationResult } from '../types.js';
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
  fetchDevModels,
  findDevModel,
  loadDevModelsFromFile,
} from './models-dev.js';
import {
  BUILTIN_LLM_PROVIDERS,
  isBuiltinLLMProvider,
  resolveLLMProviderTemplate,
} from './providers/index.js';
import {
  fetchRemoteModels as fetchRemoteModelsFromApi,
  validateLLMProvider,
  type RemoteModel,
} from './remote.js';
import { LLMProviderStore } from './store.js';
import type {
  CreateLLMModelOptions,
  CreateLLMProviderOptions,
  LLMModel,
  LLMProvider,
  UpdateLLMModelOptions,
  UpdateLLMProviderOptions,
} from './types.js';

const DEFAULT_CONTEXT_WINDOW = 128_000;

/** Single in-memory slot per provider combining the active LLMProvider snapshot and its fast model lookup map. */
interface LLMProviderRecord {
  provider: LLMProvider;
  /** All models currently visible under this provider (persisted manual/enabled-remote plus in-memory disabled remote). */
  models: Map<string, LLMModel>;
}

function normalizeProtocol(protocol: LLMProtocol): LLMProtocol {
  const baseUrl = assertValidBaseUrl(protocol.baseUrl);
  if (protocol.type === 'anthropic' && protocol.apiVersion.trim().length === 0) {
    throw new ProviderError('provider/invalid_config', 'Anthropic protocol requires a non-empty apiVersion');
  }
  return { ...protocol, baseUrl };
}

function applyDevModel(model: LLMModel, devId: string): LLMModel | undefined {
  const devModel = findDevModel(devId, model.id);
  if (!devModel) return undefined;
  return {
    ...model,
    ...(devModel.name !== undefined ? { name: devModel.name } : {}),
    ...(devModel.contextWindow !== undefined ? { contextWindow: devModel.contextWindow } : {}),
    ...(devModel.maxOutput !== undefined ? { maxOutput: devModel.maxOutput } : {}),
    ...(devModel.supportsTools !== undefined ? { supportsTools: devModel.supportsTools } : {}),
    ...(devModel.supportsImage !== undefined ? { supportsImage: devModel.supportsImage } : {}),
    ...(devModel.supportsAudio !== undefined ? { supportsAudio: devModel.supportsAudio } : {}),
    ...(devModel.supportsVideo !== undefined ? { supportsVideo: devModel.supportsVideo } : {}),
    ...(devModel.supportsThinking !== undefined ? { supportsThinking: devModel.supportsThinking } : {}),
    ...(devModel.supportsTemperature !== undefined ? { supportsTemperature: devModel.supportsTemperature } : {}),
  };
}

function buildRemoteModel(
  devId: string | undefined,
  remote: RemoteModel,
  enabled: boolean,
): LLMModel {
  const devModel = findDevModel(devId, remote.id);
  const name = devModel?.name ?? remote.name;
  const maxOutput = devModel?.maxOutput ?? remote.maxOutput;
  return {
    id: remote.id,
    ...(name !== undefined ? { name } : {}),
    source: 'remote',
    enabled,
    contextWindow: devModel?.contextWindow ?? remote.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    supportsTools: devModel?.supportsTools ?? true,
    supportsImage: devModel?.supportsImage ?? false,
    supportsAudio: devModel?.supportsAudio ?? false,
    supportsVideo: devModel?.supportsVideo ?? false,
    supportsThinking: devModel?.supportsThinking ?? false,
    supportsTemperature: devModel?.supportsTemperature ?? true,
  };
}

function sortedModels(models: ReadonlyMap<string, LLMModel>): readonly LLMModel[] {
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export interface LLMProviderServiceOptions extends ProviderServiceOptions {
  /** Optional path to the cached models.dev JSON snapshot loaded on init() and updated by fetchDevModels(). */
  readonly devModelsFilePath?: string;
}

/**
 * Manages LLM providers, protocol switches, models (persisted + in-memory remote discovery),
 * connectivity probes, and runtime LLMStream / LLMComplete creation.
 */
export class LLMProviderService {
  private readonly store: LLMProviderStore;
  private readonly devModelsFilePath?: string;
  private readonly emit: (event: ProviderEvent) => void;
  /** Every active provider (code built-ins overlaid with SQLite edits plus custom providers), keyed by providerId. */
  private readonly providers = new Map<string, LLMProviderRecord>();

  constructor(db: Database, options: LLMProviderServiceOptions = {}) {
    this.store = new LLMProviderStore(db);
    this.devModelsFilePath = options.devModelsFilePath;
    this.emit = (event) => {
      try {
        options.emit?.(event);
      } catch {
        // Event sink failures must never roll back or fail already-committed provider changes.
      }
    };
  }

  /**
   * Loads the local models.dev cache (if configured), starts from built-in code defaults without writing
   * untouched built-ins to SQLite, overlays saved SQLite rows, and attaches persisted models.
   */
  init(): void {
    if (this.devModelsFilePath) {
      loadDevModelsFromFile(this.devModelsFilePath);
    }

    const { savedProviders, savedModelsByProvider } = this.store.loadAll();
    this.providers.clear();

    for (const builtin of BUILTIN_LLM_PROVIDERS) {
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

  list(): LLMProvider[] {
    return [...this.providers.values()]
      .map((record) => record.provider)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  get(providerId: string): LLMProvider {
    return this.requireRecord(providerId).provider;
  }

  create(options: CreateLLMProviderOptions): LLMProvider {
    assertValidProviderId(options.id);
    if (this.providers.has(options.id) || isBuiltinLLMProvider(options.id)) {
      throw new ProviderError('provider/already_exists', `LLM provider "${options.id}" already exists`);
    }

    const template = resolveLLMProviderTemplate(options.id);
    const icon = normalizeOptionalText(options.icon);
    const devId = normalizeOptionalText(options.devId);
    const headers = normalizeHeaders(options.headers);
    const extraBody = normalizeExtraBody(options.extraBody);

    const provider: LLMProvider = {
      id: options.id,
      name: normalizeProviderName(options.name),
      ...(icon ? { icon } : {}),
      ...(devId ? { devId } : {}),
      isBuiltin: false,
      auth: normalizeProviderAuth(options.auth),
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      protocol: normalizeProtocol(options.protocol),
      supportedProtocols: template.supportedProtocols,
      models: [],
      ...(template.buildThinkingBody ? { buildThinkingBody: template.buildThinkingBody } : {}),
    };

    this.store.createProvider(provider);
    this.providers.set(provider.id, { provider, models: new Map() });
    this.emit({ type: 'provider_upserted', modality: 'llm', provider });
    return provider;
  }

  update(providerId: string, options: UpdateLLMProviderOptions): LLMProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    if (options.protocol && options.protocol.type !== current.protocol.type) {
      throw new ProviderError(
        'provider/invalid_config',
        `Cannot change protocol type from "${current.protocol.type}" to "${options.protocol.type}" via update(); call switchProtocol() instead`,
      );
    }

    const name = options.name === undefined ? current.name : normalizeProviderName(options.name);
    const icon = options.icon === undefined ? current.icon : normalizeOptionalText(options.icon);
    const devId = options.devId === undefined ? current.devId : normalizeOptionalText(options.devId);
    const auth = options.auth === undefined ? current.auth : normalizeProviderAuth(options.auth);
    const protocol = options.protocol === undefined ? current.protocol : normalizeProtocol(options.protocol);
    const headers = options.headers === undefined ? current.headers : normalizeHeaders(options.headers);
    const extraBody = options.extraBody === undefined ? current.extraBody : normalizeExtraBody(options.extraBody);

    const updated: LLMProvider = {
      id: current.id,
      name,
      ...(icon ? { icon } : {}),
      ...(devId ? { devId } : {}),
      isBuiltin: current.isBuiltin,
      auth,
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      protocol,
      supportedProtocols: current.supportedProtocols,
      models: current.models,
      ...(current.buildThinkingBody ? { buildThinkingBody: current.buildThinkingBody } : {}),
    };

    this.store.updateProvider(updated);
    record.provider = updated;
    this.emit({ type: 'provider_upserted', modality: 'llm', provider: updated });
    return updated;
  }

  /**
   * Switches a provider's active protocol, preserving user-edited URLs and protocol options on both
   * the old and target protocols. Returns the updated provider ready to render in settings.
   */
  switchProtocol(providerId: string, targetProtocolType: LLMProtocolType): LLMProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;
    const defaultTarget = current.supportedProtocols.find((entry) => entry.type === targetProtocolType);
    if (!defaultTarget) {
      throw new ProviderError(
        'provider/protocol_unsupported',
        `Provider "${providerId}" does not support protocol "${targetProtocolType}"`,
      );
    }
    if (current.protocol.type === targetProtocolType) {
      return current;
    }

    const activatedProtocol = this.store.switchProtocol(current, targetProtocolType, defaultTarget);
    const updated: LLMProvider = {
      ...current,
      protocol: activatedProtocol,
    };
    record.provider = updated;
    this.emit({ type: 'provider_upserted', modality: 'llm', provider: updated });
    return updated;
  }

  delete(providerId: string): void {
    this.requireRecord(providerId);
    if (isBuiltinLLMProvider(providerId)) {
      throw new ProviderError('provider/builtin_protected', `Built-in provider "${providerId}" cannot be deleted`);
    }

    const unbound = this.store.deleteProvider(providerId);
    this.providers.delete(providerId);
    this.emit({ type: 'provider_deleted', modality: 'llm', providerId });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  listModels(providerId: string): readonly LLMModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, options: CreateLLMModelOptions): LLMModel {
    const record = this.requireRecord(providerId);
    const modelId = options.id.trim();
    if (!modelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }
    // Reject any ID already visible in memory (both persisted models and discovered remote models).
    if (record.models.has(modelId)) {
      throw new ProviderError(
        'provider/already_exists',
        `Model "${modelId}" already exists under provider "${providerId}"`,
      );
    }

    const contextWindow = assertPositiveInteger(options.contextWindow, 'contextWindow');
    const maxOutput = options.maxOutput === undefined
      ? undefined
      : assertPositiveInteger(options.maxOutput, 'maxOutput');
    const name = normalizeOptionalText(options.name);

    const model: LLMModel = {
      id: modelId,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: options.enabled ?? true,
      contextWindow,
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      supportsTools: options.supportsTools ?? true,
      supportsImage: options.supportsImage ?? false,
      supportsAudio: options.supportsAudio ?? false,
      supportsVideo: options.supportsVideo ?? false,
      supportsThinking: options.supportsThinking ?? false,
      supportsTemperature: options.supportsTemperature ?? true,
    };

    this.store.upsertModel(providerId, model);
    record.models.set(model.id, model);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_upserted',
      modality: 'llm',
      providerId,
      model,
    });
    return model;
  }

  /**
   * Edits a manual or discovered remote model and persists it as source: 'manual' in SQLite
   * so future remote model refreshes never overwrite user changes.
   */
  updateModel(providerId: string, modelId: string, options: UpdateLLMModelOptions): LLMModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = options.name === undefined ? existing.name : normalizeOptionalText(options.name);
    const contextWindow = options.contextWindow === undefined
      ? existing.contextWindow
      : assertPositiveInteger(options.contextWindow, 'contextWindow');
    const maxOutput = options.maxOutput === undefined
      ? existing.maxOutput
      : options.maxOutput === null
        ? undefined
        : assertPositiveInteger(options.maxOutput, 'maxOutput');

    const updated: LLMModel = {
      id: existing.id,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: options.enabled ?? existing.enabled,
      contextWindow,
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      supportsTools: options.supportsTools ?? existing.supportsTools,
      supportsImage: options.supportsImage ?? existing.supportsImage,
      supportsAudio: options.supportsAudio ?? existing.supportsAudio,
      supportsVideo: options.supportsVideo ?? existing.supportsVideo,
      supportsThinking: options.supportsThinking ?? existing.supportsThinking,
      supportsTemperature: options.supportsTemperature ?? existing.supportsTemperature,
    };

    const unbound = this.store.upsertModel(providerId, updated);
    record.models.set(updated.id, updated);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_upserted',
      modality: 'llm',
      providerId,
      model: updated,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return updated;
  }

  /**
   * Toggles a model's enabled state under Scheme A persistence:
   * - 'manual' models stay in SQLite whether enabled or disabled so hand-entered fields are never lost.
   * - 'remote' models are persisted to SQLite when enabled and deleted from SQLite when disabled
   *   (remaining in memory as enabled: false until the next session).
   */
  setModelEnabled(providerId: string, modelId: string, enabled: boolean): LLMModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    if (existing.source === 'manual') {
      const updated: LLMModel = { ...existing, enabled };
      const unbound = this.store.setModelEnabled(providerId, modelId, enabled);
      record.models.set(modelId, updated);
      this.syncProviderModels(record);
      this.emit({
        type: 'provider_model_enabled_changed',
        modality: 'llm',
        providerId,
        modelId,
        enabled,
      });
      for (const module of unbound) {
        this.emit({ type: 'model_binding_deleted', module });
      }
      return updated;
    }

    if (enabled) {
      const updated: LLMModel = { ...existing, source: 'remote', enabled: true };
      const unbound = this.store.upsertModel(providerId, updated);
      record.models.set(modelId, updated);
      this.syncProviderModels(record);
      this.emit({
        type: 'provider_model_enabled_changed',
        modality: 'llm',
        providerId,
        modelId,
        enabled: true,
      });
      for (const module of unbound) {
        this.emit({ type: 'model_binding_deleted', module });
      }
      return updated;
    }

    const disabled: LLMModel = { ...existing, source: 'remote', enabled: false };
    const unbound = this.store.deleteModel(providerId, modelId);
    record.models.set(modelId, disabled);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_enabled_changed',
      modality: 'llm',
      providerId,
      modelId,
      enabled: false,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return disabled;
  }

  deleteModel(providerId: string, modelId: string): void {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const unbound =
      existing.source === 'manual' || existing.enabled
        ? this.store.deleteModel(providerId, modelId)
        : [];
    record.models.delete(modelId);
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_model_deleted',
      modality: 'llm',
      providerId,
      modelId,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
  }

  /**
   * Refreshes the shared models.dev JSON cache (single-flight deduplicated on the backend)
   * and re-enriches remote models (updating SQLite rows only for enabled remote models),
   * never overwriting user-edited 'manual' models.
   */
  async fetchDevModels(): Promise<void> {
    await fetchDevModels(this.devModelsFilePath);

    for (const record of this.providers.values()) {
      const devId = record.provider.devId;
      if (!devId) continue;
      let changed = false;
      const unbound = new Set<'memory-llm' | 'narrative-llm' | 'vision'>();

      for (const [modelId, model] of record.models) {
        if (model.source !== 'remote') continue;
        const enriched = applyDevModel(model, devId);
        if (!enriched) continue;
        if (enriched.enabled) {
          for (const module of this.store.upsertModel(record.provider.id, enriched)) {
            unbound.add(module as 'memory-llm' | 'narrative-llm' | 'vision');
          }
        }
        record.models.set(modelId, enriched);
        changed = true;
      }

      if (changed) {
        this.syncProviderModels(record);
        this.emit({
          type: 'provider_models_replaced',
          modality: 'llm',
          providerId: record.provider.id,
          models: record.provider.models,
        });
        for (const module of unbound) {
          this.emit({ type: 'model_binding_deleted', module });
        }
      }
    }
  }

  /**
   * Fetches live models from the provider API and enriches them with devModelsCache.
   * Manual models are never overwritten; enabled remote models keep enabled: true and refresh metadata;
   * disabled remote models stay in memory only without writing to SQLite.
   */
  async fetchRemoteModels(providerId: string): Promise<readonly LLMModel[]> {
    const record = this.requireRecord(providerId);
    const remoteList = await fetchRemoteModelsFromApi(record.provider);
    const remoteById = new Map(remoteList.map((item) => [item.id, item]));

    const nextModels = new Map<string, LLMModel>();
    const unbound = new Set<'memory-llm' | 'narrative-llm' | 'vision'>();

    // 1. Preserve manual models untouched and refresh enabled remote models.
    for (const [modelId, existing] of record.models) {
      if (existing.source === 'manual') {
        nextModels.set(modelId, existing);
        continue;
      }
      if (existing.enabled) {
        const latestRemote = remoteById.get(modelId);
        if (latestRemote) {
          const refreshed = buildRemoteModel(record.provider.devId, latestRemote, true);
          for (const module of this.store.upsertModel(providerId, refreshed)) {
            unbound.add(module as 'memory-llm' | 'narrative-llm' | 'vision');
          }
          nextModels.set(modelId, refreshed);
        } else {
          nextModels.set(modelId, existing);
        }
      }
    }

    // 2. Add newly discovered remote models as disabled in-memory entries (not persisted to SQLite).
    for (const remote of remoteList) {
      if (nextModels.has(remote.id)) continue;
      nextModels.set(remote.id, buildRemoteModel(record.provider.devId, remote, false));
    }

    record.models = nextModels;
    this.syncProviderModels(record);
    this.emit({
      type: 'provider_models_replaced',
      modality: 'llm',
      providerId,
      models: record.provider.models,
    });
    for (const module of unbound) {
      this.emit({ type: 'model_binding_deleted', module });
    }
    return record.provider.models;
  }

  /** Runs a lightweight 10-second read-only connectivity probe (zero model token spend). */
  async validate(providerId: string): Promise<ProviderValidationResult> {
    const provider = this.get(providerId);
    return validateLLMProvider(provider);
  }

  /**
   * Builds a reusable streaming LLM handle.
   * Does not require modelId to be saved in llm_models so callers can invoke ad-hoc or newly listed model IDs directly.
   */
  createStream(providerId: string, modelId: string, thinkingMode?: ThinkingMode): LLMStream {
    return createLLMStream(this.buildLLMConfig(providerId, modelId, thinkingMode));
  }

  /** Builds a reusable full-completion LLM handle (always streams underneath via @ema-agent/llm). */
  createCompletion(providerId: string, modelId: string, thinkingMode?: ThinkingMode): LLMComplete {
    return createLLMCompletion(this.buildLLMConfig(providerId, modelId, thinkingMode));
  }

  private buildLLMConfig(
    providerId: string,
    modelId: string,
    thinkingMode?: ThinkingMode,
  ): LLMConfig {
    const provider = this.get(providerId);
    const normalizedModelId = modelId.trim();
    if (!normalizedModelId) {
      throw new ProviderError('provider/invalid_config', 'Model id cannot be empty');
    }

    const secret = resolveAuthSecret(provider.id, provider.auth);
    const effectiveThinkingMode: ThinkingMode = thinkingMode ?? 'auto';
    const vendorThinkingBody = provider.protocol.type === 'completions'
      ? provider.buildThinkingBody?.('completions', effectiveThinkingMode)
      : undefined;

    // User extraBody is spread last so explicit user overrides win over vendor-mapped thinking fields.
    const mergedExtraBody = vendorThinkingBody || provider.extraBody
      ? { ...vendorThinkingBody, ...provider.extraBody }
      : undefined;

    return {
      providerId: provider.id,
      modelId: normalizedModelId,
      protocol: provider.protocol,
      ...(thinkingMode !== undefined ? { thinkingMode } : {}),
      ...(secret !== undefined ? { apiKey: secret } : {}),
      ...(provider.headers ? { headers: provider.headers } : {}),
      ...(mergedExtraBody ? { extraBody: mergedExtraBody } : {}),
    };
  }

  private requireRecord(providerId: string): LLMProviderRecord {
    const record = this.providers.get(providerId);
    if (!record) {
      throw new ProviderError('provider/not_found', `LLM provider "${providerId}" was not found`);
    }
    return record;
  }

  private requireModel(record: LLMProviderRecord, modelId: string): LLMModel {
    const model = record.models.get(modelId);
    if (!model) {
      throw new ProviderError(
        'provider/model_not_found',
        `Model "${modelId}" was not found under provider "${record.provider.id}"`,
      );
    }
    return model;
  }

  private syncProviderModels(record: LLMProviderRecord): void {
    record.provider = {
      ...record.provider,
      models: sortedModels(record.models),
    };
  }
}
