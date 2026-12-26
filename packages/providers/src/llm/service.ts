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
import type { ProviderAuth, ProviderValidationResult } from '../types.js';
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
  resolveProviderSecret,
  validateLLMProvider,
  type RemoteModel,
} from './remote.js';
import { LLMProviderStore } from './store.js';
import type {
  CreateLLMModel,
  CreateLLMProvider,
  LLMModel,
  LLMProvider,
  UpdateLLMModel,
  UpdateLLMProvider,
} from './types.js';

const DEFAULT_CONTEXT_WINDOW = 128_000;
const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 120;
const MAX_BASE_URL_LENGTH = 2_048;

/** Single in-memory slot per provider combining the active LLMProvider snapshot and its fast model lookup map. */
interface LLMProviderRecord {
  provider: LLMProvider;
  /** All models currently visible under this provider (persisted manual/enabled-remote plus in-memory disabled remote). */
  models: Map<string, LLMModel>;
}

function assertValidProviderId(id: string): void {
  // Lowercase only so custom IDs such as "OpenAI" can never visually collide with built-in IDs such as "openai".
  if (!/^[a-z0-9][a-z0-9-_]{0,63}$/u.test(id) || id.length > MAX_ID_LENGTH) {
    throw new ProviderError(
      'provider/invalid_config',
      'Provider id must start with a lowercase letter or digit and contain at most 64 lowercase letters, digits, hyphens, or underscores',
    );
  }
}

function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
    throw new ProviderError('provider/invalid_config', 'Provider name must be non-empty and at most 120 characters');
  }
  return trimmed;
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertValidBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BASE_URL_LENGTH) {
    throw new ProviderError('provider/invalid_config', 'Provider baseUrl must be a non-empty HTTP(S) URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProviderError('provider/invalid_config', `Invalid provider baseUrl: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError('provider/invalid_config', 'Provider baseUrl must use http or https');
  }
  return trimmed;
}

function normalizeProtocol(protocol: LLMProtocol): LLMProtocol {
  const baseUrl = assertValidBaseUrl(protocol.baseUrl);
  if (protocol.type === 'anthropic' && protocol.apiVersion.trim().length === 0) {
    throw new ProviderError('provider/invalid_config', 'Anthropic protocol requires a non-empty apiVersion');
  }
  return { ...protocol, baseUrl };
}

function normalizeHeaders(
  headers: Readonly<Record<string, string>> | null | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!headers) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      throw new ProviderError('provider/invalid_config', 'Custom header name cannot be empty');
    }
    normalized[trimmedKey] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeExtraBody(
  extraBody: Readonly<Record<string, unknown>> | null | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!extraBody) return undefined;
  return Object.keys(extraBody).length > 0 ? { ...extraBody } : undefined;
}

function normalizeAuth(auth: ProviderAuth): ProviderAuth {
  switch (auth.type) {
    case 'none':
      return { type: 'none' };
    case 'api_key':
      return { type: 'api_key', apiKey: auth.apiKey.trim() };
    case 'oauth':
      return {
        type: 'oauth',
        accessToken: auth.accessToken.trim(),
        refreshToken: auth.refreshToken.trim(),
        expiresAt: auth.expiresAt,
        ...(auth.accountId?.trim() ? { accountId: auth.accountId.trim() } : {}),
      };
  }
}

function assertPositiveInteger(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ProviderError('provider/invalid_config', `${fieldName} must be a positive integer`);
  }
  return value;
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

/**
 * Manages LLM providers, protocol switches, models (persisted + in-memory remote discovery),
 * connectivity probes, and runtime LLMStream / LLMComplete creation.
 */
export class LLMProviderService {
  private readonly store: LLMProviderStore;
  /** Every active provider (code built-ins overlaid with SQLite edits plus custom providers), keyed by providerId. */
  private readonly providers = new Map<string, LLMProviderRecord>();

  constructor(
    db: Database,
    private readonly devModelsFilePath?: string,
  ) {
    this.store = new LLMProviderStore(db);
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

  create(data: CreateLLMProvider): LLMProvider {
    assertValidProviderId(data.id);
    if (this.providers.has(data.id) || isBuiltinLLMProvider(data.id)) {
      throw new ProviderError('provider/already_exists', `LLM provider "${data.id}" already exists`);
    }

    const template = resolveLLMProviderTemplate(data.id);
    const icon = normalizeOptionalString(data.icon);
    const devId = normalizeOptionalString(data.devId);
    const headers = normalizeHeaders(data.headers);
    const extraBody = normalizeExtraBody(data.extraBody);

    const provider: LLMProvider = {
      id: data.id,
      name: normalizeName(data.name),
      ...(icon ? { icon } : {}),
      ...(devId ? { devId } : {}),
      isBuiltin: false,
      auth: normalizeAuth(data.auth),
      ...(headers ? { headers } : {}),
      ...(extraBody ? { extraBody } : {}),
      protocol: normalizeProtocol(data.protocol),
      supportedProtocols: template.supportedProtocols,
      models: [],
      ...(template.buildThinkingBody ? { buildThinkingBody: template.buildThinkingBody } : {}),
    };

    this.store.createProvider(provider);
    this.providers.set(provider.id, { provider, models: new Map() });
    return provider;
  }

  update(providerId: string, data: UpdateLLMProvider): LLMProvider {
    const record = this.requireRecord(providerId);
    const current = record.provider;

    if (data.protocol && data.protocol.type !== current.protocol.type) {
      throw new ProviderError(
        'provider/invalid_config',
        `Cannot change protocol type from "${current.protocol.type}" to "${data.protocol.type}" via update(); call switchProtocol() instead`,
      );
    }

    const name = data.name === undefined ? current.name : normalizeName(data.name);
    const icon = data.icon === undefined ? current.icon : normalizeOptionalString(data.icon);
    const devId = data.devId === undefined ? current.devId : normalizeOptionalString(data.devId);
    const auth = data.auth === undefined ? current.auth : normalizeAuth(data.auth);
    const protocol = data.protocol === undefined ? current.protocol : normalizeProtocol(data.protocol);
    const headers = data.headers === undefined ? current.headers : normalizeHeaders(data.headers);
    const extraBody = data.extraBody === undefined ? current.extraBody : normalizeExtraBody(data.extraBody);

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
    return updated;
  }

  delete(providerId: string): void {
    this.requireRecord(providerId);
    if (isBuiltinLLMProvider(providerId)) {
      throw new ProviderError('provider/builtin_protected', `Built-in provider "${providerId}" cannot be deleted`);
    }

    this.store.deleteProvider(providerId);
    this.providers.delete(providerId);
  }

  listModels(providerId: string): readonly LLMModel[] {
    return this.requireRecord(providerId).provider.models;
  }

  createModel(providerId: string, data: CreateLLMModel): LLMModel {
    const record = this.requireRecord(providerId);
    const modelId = data.id.trim();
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

    const contextWindow = assertPositiveInteger(data.contextWindow, 'contextWindow');
    const maxOutput = data.maxOutput === undefined
      ? undefined
      : assertPositiveInteger(data.maxOutput, 'maxOutput');
    const name = normalizeOptionalString(data.name);

    const model: LLMModel = {
      id: modelId,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: data.enabled ?? true,
      contextWindow,
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      supportsTools: data.supportsTools ?? true,
      supportsImage: data.supportsImage ?? false,
      supportsAudio: data.supportsAudio ?? false,
      supportsVideo: data.supportsVideo ?? false,
      supportsThinking: data.supportsThinking ?? false,
      supportsTemperature: data.supportsTemperature ?? true,
    };

    this.store.upsertModel(providerId, model);
    record.models.set(model.id, model);
    this.syncProviderModels(record);
    return model;
  }

  /**
   * Edits a manual or discovered remote model and persists it as source: 'manual' in SQLite
   * so future remote model refreshes never overwrite user changes.
   */
  updateModel(providerId: string, modelId: string, data: UpdateLLMModel): LLMModel {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    const name = data.name === undefined ? existing.name : normalizeOptionalString(data.name);
    const contextWindow = data.contextWindow === undefined
      ? existing.contextWindow
      : assertPositiveInteger(data.contextWindow, 'contextWindow');
    const maxOutput = data.maxOutput === undefined
      ? existing.maxOutput
      : data.maxOutput === null
        ? undefined
        : assertPositiveInteger(data.maxOutput, 'maxOutput');

    const updated: LLMModel = {
      id: existing.id,
      ...(name ? { name } : {}),
      source: 'manual',
      enabled: data.enabled ?? existing.enabled,
      contextWindow,
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      supportsTools: data.supportsTools ?? existing.supportsTools,
      supportsImage: data.supportsImage ?? existing.supportsImage,
      supportsAudio: data.supportsAudio ?? existing.supportsAudio,
      supportsVideo: data.supportsVideo ?? existing.supportsVideo,
      supportsThinking: data.supportsThinking ?? existing.supportsThinking,
      supportsTemperature: data.supportsTemperature ?? existing.supportsTemperature,
    };

    this.store.upsertModel(providerId, updated);
    record.models.set(updated.id, updated);
    this.syncProviderModels(record);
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
      this.store.setModelEnabled(providerId, modelId, enabled);
      record.models.set(modelId, updated);
      this.syncProviderModels(record);
      return updated;
    }

    if (enabled) {
      const updated: LLMModel = { ...existing, source: 'remote', enabled: true };
      this.store.upsertModel(providerId, updated);
      record.models.set(modelId, updated);
      this.syncProviderModels(record);
      return updated;
    }

    const disabled: LLMModel = { ...existing, source: 'remote', enabled: false };
    this.store.deleteModel(providerId, modelId);
    record.models.set(modelId, disabled);
    this.syncProviderModels(record);
    return disabled;
  }

  deleteModel(providerId: string, modelId: string): void {
    const record = this.requireRecord(providerId);
    const existing = this.requireModel(record, modelId);

    if (existing.source === 'manual' || existing.enabled) {
      this.store.deleteModel(providerId, modelId);
    }
    record.models.delete(modelId);
    this.syncProviderModels(record);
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

      for (const [modelId, model] of record.models) {
        if (model.source !== 'remote') continue;
        const enriched = applyDevModel(model, devId);
        if (!enriched) continue;
        if (enriched.enabled) {
          this.store.upsertModel(record.provider.id, enriched);
        }
        record.models.set(modelId, enriched);
        changed = true;
      }

      if (changed) {
        this.syncProviderModels(record);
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
          this.store.upsertModel(providerId, refreshed);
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

    const secret = resolveProviderSecret(provider);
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
