import type { LLMProtocol, LLMProtocolType } from '@ema-agent/llm';
import {
  LLMModelsRepo,
  LLMProvidersRepo,
  ProviderOAuthCredentialsRepo,
  type Database,
  type LLMModelRow,
  type LLMProviderRow,
  type LLMProviderSharedFields,
  type NewLLMModelRow,
  type NewLLMProviderRow,
  type ProviderOAuthCredentialRow,
} from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
import type { ProviderAuth } from '../types.js';
import { isBuiltinLLMProvider, resolveLLMProviderTemplate } from './providers/index.js';
import type { LLMModel, LLMProvider } from './types.js';

/** Stored overrides and persisted models loaded from SQLite (untouched built-in providers are not stored in SQLite). */
export interface StoredLLMProviders {
  readonly savedProviders: ReadonlyMap<string, LLMProvider>;
  readonly savedModelsByProvider: ReadonlyMap<string, Map<string, LLMModel>>;
}

function serializeOptionalJson(value: Readonly<Record<string, unknown>> | undefined): string | null {
  if (!value || Object.keys(value).length === 0) return null;
  return JSON.stringify(value);
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore corrupted optional JSON fields rather than crashing provider hydration.
  }
  return undefined;
}

function parseStringRecord(raw: string | null): Record<string, string> | undefined {
  const parsed = parseJsonRecord(raw);
  if (!parsed) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Encodes only the protocol-specific options into protocol_params_json (type and baseUrl live in dedicated SQL columns). */
function serializeProtocolOptions(protocol: LLMProtocol): string {
  switch (protocol.type) {
    case 'completions':
      return JSON.stringify({
        maxTokensField: protocol.maxTokensField,
        includeStreamUsage: protocol.includeStreamUsage,
      });
    case 'responses':
      return JSON.stringify({
        store: protocol.store,
        reasoningSummary: protocol.reasoningSummary,
        webSearch: protocol.webSearch,
      });
    case 'anthropic':
      return JSON.stringify({
        promptCaching: protocol.promptCaching,
        apiVersion: protocol.apiVersion,
      });
    case 'gemini':
      return JSON.stringify({
        apiVersion: protocol.apiVersion,
      });
  }
}

function deserializeProtocol(row: LLMProviderRow, template: LLMProvider): LLMProtocol {
  const stored = parseJsonRecord(row.protocolParamsJson) ?? {};
  const fallback = template.supportedProtocols.find((entry) => entry.type === row.protocol);

  switch (row.protocol) {
    case 'completions': {
      const defaults = fallback?.type === 'completions' ? fallback : undefined;
      const maxTokensField = stored['maxTokensField'] === 'max_completion_tokens'
        ? 'max_completion_tokens'
        : stored['maxTokensField'] === 'max_tokens'
          ? 'max_tokens'
          : (defaults?.maxTokensField ?? 'max_tokens');
      const includeStreamUsage = typeof stored['includeStreamUsage'] === 'boolean'
        ? stored['includeStreamUsage']
        : (defaults?.includeStreamUsage ?? true);
      return {
        type: 'completions',
        baseUrl: row.baseUrl,
        maxTokensField,
        includeStreamUsage,
      };
    }

    case 'responses': {
      const defaults = fallback?.type === 'responses' ? fallback : undefined;
      const rawSummary = stored['reasoningSummary'];
      const reasoningSummary = rawSummary === 'auto' || rawSummary === 'detailed' || rawSummary === 'none'
        ? rawSummary
        : (defaults?.reasoningSummary ?? 'auto');
      return {
        type: 'responses',
        baseUrl: row.baseUrl,
        store: typeof stored['store'] === 'boolean' ? stored['store'] : (defaults?.store ?? false),
        reasoningSummary,
        webSearch: typeof stored['webSearch'] === 'boolean' ? stored['webSearch'] : (defaults?.webSearch ?? false),
      };
    }

    case 'anthropic': {
      const defaults = fallback?.type === 'anthropic' ? fallback : undefined;
      return {
        type: 'anthropic',
        baseUrl: row.baseUrl,
        promptCaching: typeof stored['promptCaching'] === 'boolean'
          ? stored['promptCaching']
          : (defaults?.promptCaching ?? true),
        apiVersion: typeof stored['apiVersion'] === 'string' && stored['apiVersion'].length > 0
          ? stored['apiVersion']
          : (defaults?.apiVersion ?? '2026-10-21'),
      };
    }

    case 'gemini': {
      const defaults = fallback?.type === 'gemini' ? fallback : undefined;
      const apiVersion = stored['apiVersion'] === 'v1'
        ? 'v1'
        : stored['apiVersion'] === 'v1beta'
          ? 'v1beta'
          : (defaults?.apiVersion ?? 'v1beta');
      return {
        type: 'gemini',
        baseUrl: row.baseUrl,
        apiVersion,
      };
    }
  }
}

function deserializeAuth(
  row: LLMProviderRow,
  oauthRow: ProviderOAuthCredentialRow | undefined,
): ProviderAuth {
  switch (row.authType) {
    case 'none':
      return { type: 'none' };
    case 'api_key':
      return { type: 'api_key', apiKey: row.apiKey ?? '' };
    case 'oauth':
      return {
        type: 'oauth',
        accessToken: oauthRow?.accessToken ?? '',
        refreshToken: oauthRow?.refreshToken ?? '',
        expiresAt: oauthRow?.expiresAt ?? 0,
        ...(oauthRow?.accountId ? { accountId: oauthRow.accountId } : {}),
      };
  }
}

function toLLMModel(row: LLMModelRow): LLMModel {
  return {
    id: row.id,
    ...(row.name !== null ? { name: row.name } : {}),
    source: row.source,
    enabled: row.enabled,
    contextWindow: row.contextWindow,
    ...(row.maxOutput !== null ? { maxOutput: row.maxOutput } : {}),
    supportsTools: row.supportsTools,
    supportsImage: row.supportsImage,
    supportsAudio: row.supportsAudio,
    supportsVideo: row.supportsVideo,
    supportsThinking: row.supportsThinking,
    supportsTemperature: row.supportsTemperature,
  };
}

function toNewModelRow(providerId: string, model: LLMModel): NewLLMModelRow {
  return {
    providerId,
    id: model.id,
    name: model.name ?? null,
    source: model.source,
    enabled: model.enabled,
    contextWindow: model.contextWindow,
    maxOutput: model.maxOutput ?? null,
    supportsTools: model.supportsTools,
    supportsImage: model.supportsImage,
    supportsAudio: model.supportsAudio,
    supportsVideo: model.supportsVideo,
    supportsThinking: model.supportsThinking,
    supportsTemperature: model.supportsTemperature,
  };
}

function toSharedFields(provider: LLMProvider): LLMProviderSharedFields {
  return {
    name: provider.name,
    icon: provider.icon ?? null,
    devId: provider.devId ?? null,
    authType: provider.auth.type,
    apiKey: provider.auth.type === 'api_key' ? provider.auth.apiKey : null,
    headersJson: serializeOptionalJson(provider.headers),
    extraBodyJson: serializeOptionalJson(provider.extraBody),
  };
}

function toNewProviderRow(provider: LLMProvider, protocol: LLMProtocol, isActive: boolean): NewLLMProviderRow {
  return {
    providerId: provider.id,
    protocol: protocol.type,
    isActive,
    ...toSharedFields(provider),
    baseUrl: protocol.baseUrl,
    protocolParamsJson: serializeProtocolOptions(protocol),
  };
}

/**
 * Persistence coordinator for LLM providers and models.
 * Contains zero SQL: every query and multi-table transaction goes through @ema-agent/storage repositories.
 * Built-in providers are persisted lazily on first edit or protocol switch rather than pre-seeded on startup.
 */
export class LLMProviderStore {
  private readonly providersRepo: LLMProvidersRepo;
  private readonly modelsRepo: LLMModelsRepo;
  private readonly oauthRepo: ProviderOAuthCredentialsRepo;

  constructor(private readonly db: Database) {
    this.providersRepo = new LLMProvidersRepo(db);
    this.modelsRepo = new LLMModelsRepo(db);
    this.oauthRepo = new ProviderOAuthCredentialsRepo(db);
  }

  /** Loads all active saved providers (edited built-ins + custom providers) along with persisted models and OAuth rows. */
  loadAll(): StoredLLMProviders {
    const activeRows = this.providersRepo.listActive();
    const modelRows = this.modelsRepo.listAll();
    const oauthByProvider = new Map(
      this.oauthRepo.listAll().map((row) => [row.providerId, row]),
    );

    const savedModelsByProvider = new Map<string, Map<string, LLMModel>>();
    for (const row of modelRows) {
      let modelMap = savedModelsByProvider.get(row.providerId);
      if (!modelMap) {
        modelMap = new Map<string, LLMModel>();
        savedModelsByProvider.set(row.providerId, modelMap);
      }
      modelMap.set(row.id, toLLMModel(row));
    }

    const savedProviders = new Map<string, LLMProvider>();
    for (const row of activeRows) {
      const template = resolveLLMProviderTemplate(row.providerId);
      const headers = parseStringRecord(row.headersJson);
      const extraBody = parseJsonRecord(row.extraBodyJson);

      savedProviders.set(row.providerId, {
        id: row.providerId,
        name: row.name,
        ...(row.icon !== null ? { icon: row.icon } : {}),
        ...(row.devId !== null ? { devId: row.devId } : {}),
        isBuiltin: isBuiltinLLMProvider(row.providerId),
        auth: deserializeAuth(row, oauthByProvider.get(row.providerId)),
        ...(headers ? { headers } : {}),
        ...(extraBody ? { extraBody } : {}),
        protocol: deserializeProtocol(row, template),
        supportedProtocols: template.supportedProtocols,
        models: [],
        ...(template.buildThinkingBody ? { buildThinkingBody: template.buildThinkingBody } : {}),
      });
    }

    return { savedProviders, savedModelsByProvider };
  }

  createProvider(provider: LLMProvider): void {
    this.db.transaction(() => {
      if (this.providersRepo.getActive(provider.id)) {
        throw new ProviderError('provider/already_exists', `LLM provider "${provider.id}" already exists`);
      }
      this.providersRepo.upsert(toNewProviderRow(provider, provider.protocol, true));
      this.syncOAuthCredential(provider.id, provider.auth);
    });
  }

  /**
   * Saves edits to a provider.
   * For a built-in provider edited for the first time (no row in SQLite yet), inserts its active row on demand;
   * otherwise updates shared fields across all saved protocol rows and updates the active protocol row.
   */
  updateProvider(provider: LLMProvider): void {
    this.db.transaction(() => {
      const changed = this.providersRepo.updateSharedFields(provider.id, toSharedFields(provider));
      if (changed === 0) {
        this.providersRepo.upsert(toNewProviderRow(provider, provider.protocol, true));
      } else {
        this.providersRepo.updateProtocolFields(provider.id, provider.protocol.type, {
          baseUrl: provider.protocol.baseUrl,
          protocolParamsJson: serializeProtocolOptions(provider.protocol),
        });
      }
      this.syncOAuthCredential(provider.id, provider.auth);
    });
  }

  /**
   * Switches the active protocol row for providerId inside one transaction.
   * Reuses any previously saved row for targetProtocolType (preserving custom baseUrl/options),
   * or inserts a new row seeded from defaultTargetProtocol on first switch.
   */
  switchProtocol(
    provider: LLMProvider,
    targetProtocolType: LLMProtocolType,
    defaultTargetProtocol: LLMProtocol,
  ): LLMProtocol {
    const template = resolveLLMProviderTemplate(provider.id);
    return this.db.transaction(() => {
      const existing = this.providersRepo.getByProtocol(provider.id, targetProtocolType);
      if (existing) {
        this.providersRepo.setActiveProtocol(provider.id, targetProtocolType);
        return deserializeProtocol(existing, template);
      }

      // Clear the old active flag before inserting the new active row to honor idx_llm_providers_one_active.
      this.providersRepo.deactivateAll(provider.id);
      this.providersRepo.upsert(toNewProviderRow(provider, defaultTargetProtocol, true));
      return defaultTargetProtocol;
    });
  }

  /** Explicitly deletes dependent rows across tables in one transaction (SQL foreign keys are disabled). */
  deleteProvider(providerId: string): void {
    this.db.transaction(() => {
      this.modelsRepo.deleteByProvider(providerId);
      this.oauthRepo.delete(providerId);
      this.providersRepo.deleteByProvider(providerId);
    });
  }

  upsertModel(providerId: string, model: LLMModel): void {
    this.modelsRepo.upsert(toNewModelRow(providerId, model));
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): void {
    this.modelsRepo.setEnabled(providerId, modelId, enabled);
  }

  deleteModel(providerId: string, modelId: string): void {
    this.modelsRepo.delete(providerId, modelId);
  }

  private syncOAuthCredential(providerId: string, auth: ProviderAuth): void {
    if (auth.type === 'oauth') {
      this.oauthRepo.upsert({
        providerId,
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        expiresAt: auth.expiresAt,
        accountId: auth.accountId ?? null,
      });
      return;
    }
    this.oauthRepo.delete(providerId);
  }
}
