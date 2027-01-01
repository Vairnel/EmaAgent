import type { EmbedProtocol } from '@ema-agent/embed';
import {
  EmbedModelsRepo,
  EmbedProvidersRepo,
  ModelBindingsRepo,
  ProviderOAuthCredentialsRepo,
  type Database,
  type EmbedModelRow,
  type EmbedProviderRow,
  type ModelBindingModuleColumn,
  type NewEmbedModelRow,
  type NewEmbedProviderRow,
} from '@ema-agent/storage';
import { ProviderError } from '../errors.js';
import {
  deserializeProviderAuth,
  parseJsonRecord,
  parseStringRecord,
  serializeOptionalJson,
} from '../serialization.js';
import type { ProviderAuth } from '../types.js';
import { findBoundModules } from '../model-bindings.js';
import { isBuiltinEmbedProvider, resolveEmbedProviderTemplate } from './providers/index.js';
import type { EmbedModel, EmbedProvider } from './types.js';

export interface StoredEmbedProviders {
  readonly savedProviders: ReadonlyMap<string, EmbedProvider>;
  readonly savedModelsByProvider: ReadonlyMap<string, Map<string, EmbedModel>>;
}

function serializeProtocolOptions(protocol: EmbedProtocol): string {
  switch (protocol.type) {
    case 'openai':
      return '{}';
    case 'gemini':
      return JSON.stringify({ apiVersion: protocol.apiVersion });
  }
}

function deserializeProtocol(row: EmbedProviderRow, template: EmbedProvider): EmbedProtocol {
  if (row.protocol === 'openai') {
    return { type: 'openai', baseUrl: row.baseUrl };
  }
  const stored = parseJsonRecord(row.protocolParamsJson) ?? {};
  const fallback = template.supportedProtocols.find((entry) => entry.type === 'gemini');
  const apiVersion = stored['apiVersion'] === 'v1'
    ? 'v1'
    : stored['apiVersion'] === 'v1beta'
      ? 'v1beta'
      : (fallback?.type === 'gemini' ? fallback.apiVersion : 'v1beta');
  return {
    type: 'gemini',
    baseUrl: row.baseUrl,
    apiVersion,
  };
}

function toEmbedModel(row: EmbedModelRow): EmbedModel {
  return {
    id: row.id,
    ...(row.name !== null ? { name: row.name } : {}),
    source: 'manual',
    enabled: row.enabled,
    dim: row.dim,
  };
}

function toNewModelRow(providerId: string, model: EmbedModel): NewEmbedModelRow {
  return {
    providerId,
    id: model.id,
    name: model.name ?? null,
    enabled: model.enabled,
    dim: model.dim,
  };
}

function toNewProviderRow(provider: EmbedProvider): NewEmbedProviderRow {
  return {
    providerId: provider.id,
    protocol: provider.protocol.type,
    name: provider.name,
    icon: provider.icon ?? null,
    authType: provider.auth.type,
    apiKey: provider.auth.type === 'api_key' ? provider.auth.apiKey : null,
    baseUrl: provider.protocol.baseUrl,
    headersJson: serializeOptionalJson(provider.headers),
    extraBodyJson: serializeOptionalJson(provider.extraBody),
    protocolParamsJson: serializeProtocolOptions(provider.protocol),
  };
}

const EMBED_BINDING_MODULES: readonly ModelBindingModuleColumn[] = ['narrative-embed'];

/**
 * Persistence coordinator for embedding providers and models.
 * Contains zero SQL: every query and transaction goes through @ema-agent/storage repositories.
 */
export class EmbedProviderStore {
  private readonly providersRepo: EmbedProvidersRepo;
  private readonly modelsRepo: EmbedModelsRepo;
  private readonly oauthRepo: ProviderOAuthCredentialsRepo;
  private readonly bindingsRepo: ModelBindingsRepo;

  constructor(private readonly db: Database) {
    this.providersRepo = new EmbedProvidersRepo(db);
    this.modelsRepo = new EmbedModelsRepo(db);
    this.oauthRepo = new ProviderOAuthCredentialsRepo(db);
    this.bindingsRepo = new ModelBindingsRepo(db);
  }

  loadAll(): StoredEmbedProviders {
    const providerRows = this.providersRepo.listAll();
    const modelRows = this.modelsRepo.listAll();
    const oauthByProvider = new Map(this.oauthRepo.listAll().map((row) => [row.providerId, row]));

    const savedModelsByProvider = new Map<string, Map<string, EmbedModel>>();
    for (const row of modelRows) {
      let modelMap = savedModelsByProvider.get(row.providerId);
      if (!modelMap) {
        modelMap = new Map<string, EmbedModel>();
        savedModelsByProvider.set(row.providerId, modelMap);
      }
      modelMap.set(row.id, toEmbedModel(row));
    }

    const savedProviders = new Map<string, EmbedProvider>();
    for (const row of providerRows) {
      const template = resolveEmbedProviderTemplate(row.providerId);
      const headers = parseStringRecord(row.headersJson);
      const extraBody = parseJsonRecord(row.extraBodyJson);

      savedProviders.set(row.providerId, {
        id: row.providerId,
        name: row.name,
        ...(row.icon !== null ? { icon: row.icon } : {}),
        isBuiltin: isBuiltinEmbedProvider(row.providerId),
        auth: deserializeProviderAuth(row.authType, row.apiKey, oauthByProvider.get(row.providerId)),
        ...(headers ? { headers } : {}),
        ...(extraBody ? { extraBody } : {}),
        protocol: deserializeProtocol(row, template),
        supportedProtocols: template.supportedProtocols,
        models: [],
      });
    }

    return { savedProviders, savedModelsByProvider };
  }

  createProvider(provider: EmbedProvider): void {
    this.db.transaction(() => {
      if (this.providersRepo.get(provider.id)) {
        throw new ProviderError('provider/already_exists', `Embedding provider "${provider.id}" already exists`);
      }
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth, false);
    });
  }

  /** Lazily inserts untouched built-ins on first edit or updates existing rows in one transaction. */
  saveProvider(provider: EmbedProvider, previousAuthType: ProviderAuth['type']): void {
    this.db.transaction(() => {
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth, previousAuthType === 'oauth');
    });
  }

  deleteProvider(providerId: string, hadOAuth: boolean): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      const unbound = findBoundModules(this.bindingsRepo, EMBED_BINDING_MODULES, providerId);
      this.bindingsRepo.deleteByProvider(EMBED_BINDING_MODULES, providerId);
      this.modelsRepo.deleteByProvider(providerId);
      if (hadOAuth) {
        this.oauthRepo.delete(providerId);
      }
      this.providersRepo.delete(providerId);
      return unbound;
    });
  }

  upsertModel(providerId: string, model: EmbedModel): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.upsert(toNewModelRow(providerId, model));
      if (!model.enabled) {
        const unbound = findBoundModules(this.bindingsRepo, EMBED_BINDING_MODULES, providerId, model.id);
        this.bindingsRepo.deleteByModel(EMBED_BINDING_MODULES, providerId, model.id);
        return unbound;
      }
      return [];
    });
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.setEnabled(providerId, modelId, enabled);
      if (!enabled) {
        const unbound = findBoundModules(this.bindingsRepo, EMBED_BINDING_MODULES, providerId, modelId);
        this.bindingsRepo.deleteByModel(EMBED_BINDING_MODULES, providerId, modelId);
        return unbound;
      }
      return [];
    });
  }

  deleteModel(providerId: string, modelId: string): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      const unbound = findBoundModules(this.bindingsRepo, EMBED_BINDING_MODULES, providerId, modelId);
      this.modelsRepo.delete(providerId, modelId);
      this.bindingsRepo.deleteByModel(EMBED_BINDING_MODULES, providerId, modelId);
      return unbound;
    });
  }

  private syncOAuthCredential(providerId: string, auth: ProviderAuth, hadOAuth: boolean): void {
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
    if (hadOAuth) {
      this.oauthRepo.delete(providerId);
    }
  }
}
