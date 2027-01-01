import {
  ModelBindingsRepo,
  ProviderOAuthCredentialsRepo,
  RerankModelsRepo,
  RerankProvidersRepo,
  type Database,
  type ModelBindingModuleColumn,
  type NewRerankModelRow,
  type NewRerankProviderRow,
  type RerankModelRow,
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
import { isBuiltinRerankProvider } from './providers/index.js';
import type { RerankModel, RerankProvider } from './types.js';

export interface StoredRerankProviders {
  readonly savedProviders: ReadonlyMap<string, RerankProvider>;
  readonly savedModelsByProvider: ReadonlyMap<string, Map<string, RerankModel>>;
}

function toRerankModel(row: RerankModelRow): RerankModel {
  return {
    id: row.id,
    ...(row.name !== null ? { name: row.name } : {}),
    source: 'manual',
    enabled: row.enabled,
  };
}

function toNewModelRow(providerId: string, model: RerankModel): NewRerankModelRow {
  return {
    providerId,
    id: model.id,
    name: model.name ?? null,
    enabled: model.enabled,
  };
}

function toNewProviderRow(provider: RerankProvider): NewRerankProviderRow {
  return {
    providerId: provider.id,
    name: provider.name,
    icon: provider.icon ?? null,
    authType: provider.auth.type,
    apiKey: provider.auth.type === 'api_key' ? provider.auth.apiKey : null,
    baseUrl: provider.baseUrl,
    headersJson: serializeOptionalJson(provider.headers),
    extraBodyJson: serializeOptionalJson(provider.extraBody),
  };
}

const RERANK_BINDING_MODULES: readonly ModelBindingModuleColumn[] = ['narrative-rerank'];

/**
 * Persistence coordinator for rerank providers and models.
 * Contains zero SQL: every query and transaction goes through @ema-agent/storage repositories.
 */
export class RerankProviderStore {
  private readonly providersRepo: RerankProvidersRepo;
  private readonly modelsRepo: RerankModelsRepo;
  private readonly oauthRepo: ProviderOAuthCredentialsRepo;
  private readonly bindingsRepo: ModelBindingsRepo;

  constructor(private readonly db: Database) {
    this.providersRepo = new RerankProvidersRepo(db);
    this.modelsRepo = new RerankModelsRepo(db);
    this.oauthRepo = new ProviderOAuthCredentialsRepo(db);
    this.bindingsRepo = new ModelBindingsRepo(db);
  }

  loadAll(): StoredRerankProviders {
    const providerRows = this.providersRepo.listAll();
    const modelRows = this.modelsRepo.listAll();
    const oauthByProvider = new Map(this.oauthRepo.listAll().map((row) => [row.providerId, row]));

    const savedModelsByProvider = new Map<string, Map<string, RerankModel>>();
    for (const row of modelRows) {
      let modelMap = savedModelsByProvider.get(row.providerId);
      if (!modelMap) {
        modelMap = new Map<string, RerankModel>();
        savedModelsByProvider.set(row.providerId, modelMap);
      }
      modelMap.set(row.id, toRerankModel(row));
    }

    const savedProviders = new Map<string, RerankProvider>();
    for (const row of providerRows) {
      const headers = parseStringRecord(row.headersJson);
      const extraBody = parseJsonRecord(row.extraBodyJson);

      savedProviders.set(row.providerId, {
        id: row.providerId,
        name: row.name,
        ...(row.icon !== null ? { icon: row.icon } : {}),
        isBuiltin: isBuiltinRerankProvider(row.providerId),
        auth: deserializeProviderAuth(row.authType, row.apiKey, oauthByProvider.get(row.providerId)),
        ...(headers ? { headers } : {}),
        ...(extraBody ? { extraBody } : {}),
        baseUrl: row.baseUrl,
        models: [],
      });
    }

    return { savedProviders, savedModelsByProvider };
  }

  createProvider(provider: RerankProvider): void {
    this.db.transaction(() => {
      if (this.providersRepo.get(provider.id)) {
        throw new ProviderError('provider/already_exists', `Rerank provider "${provider.id}" already exists`);
      }
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth, false);
    });
  }

  /** Lazily inserts untouched built-ins on first edit or updates existing rows in one transaction. */
  saveProvider(provider: RerankProvider, previousAuthType: ProviderAuth['type']): void {
    this.db.transaction(() => {
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth, previousAuthType === 'oauth');
    });
  }

  deleteProvider(providerId: string, hadOAuth: boolean): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      const unbound = findBoundModules(this.bindingsRepo, RERANK_BINDING_MODULES, providerId);
      this.bindingsRepo.deleteByProvider(RERANK_BINDING_MODULES, providerId);
      this.modelsRepo.deleteByProvider(providerId);
      if (hadOAuth) {
        this.oauthRepo.delete(providerId);
      }
      this.providersRepo.delete(providerId);
      return unbound;
    });
  }

  upsertModel(providerId: string, model: RerankModel): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.upsert(toNewModelRow(providerId, model));
      if (!model.enabled) {
        const unbound = findBoundModules(this.bindingsRepo, RERANK_BINDING_MODULES, providerId, model.id);
        this.bindingsRepo.deleteByModel(RERANK_BINDING_MODULES, providerId, model.id);
        return unbound;
      }
      return [];
    });
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.setEnabled(providerId, modelId, enabled);
      if (!enabled) {
        const unbound = findBoundModules(this.bindingsRepo, RERANK_BINDING_MODULES, providerId, modelId);
        this.bindingsRepo.deleteByModel(RERANK_BINDING_MODULES, providerId, modelId);
        return unbound;
      }
      return [];
    });
  }

  deleteModel(providerId: string, modelId: string): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      const unbound = findBoundModules(this.bindingsRepo, RERANK_BINDING_MODULES, providerId, modelId);
      this.modelsRepo.delete(providerId, modelId);
      this.bindingsRepo.deleteByModel(RERANK_BINDING_MODULES, providerId, modelId);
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
