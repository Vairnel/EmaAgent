import {
  ModelBindingsRepo,
  ProviderOAuthCredentialsRepo,
  STTModelsRepo,
  STTProvidersRepo,
  type Database,
  type ModelBindingModuleColumn,
  type NewSTTModelRow,
  type NewSTTProviderRow,
  type STTModelRow,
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
import { isBuiltinSTTProvider } from './providers/index.js';
import type { STTModel, STTProvider } from './types.js';

export interface StoredSTTProviders {
  readonly savedProviders: ReadonlyMap<string, STTProvider>;
  readonly savedModelsByProvider: ReadonlyMap<string, Map<string, STTModel>>;
}

function toSTTModel(row: STTModelRow): STTModel {
  return {
    id: row.id,
    ...(row.name !== null ? { name: row.name } : {}),
    source: 'manual',
    enabled: row.enabled,
  };
}

function toNewModelRow(providerId: string, model: STTModel): NewSTTModelRow {
  return {
    providerId,
    id: model.id,
    name: model.name ?? null,
    enabled: model.enabled,
  };
}

function toNewProviderRow(provider: STTProvider): NewSTTProviderRow {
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

const STT_BINDING_MODULES: readonly ModelBindingModuleColumn[] = ['stt'];

/**
 * Persistence coordinator for STT providers and models.
 * Contains zero SQL: every query and transaction goes through @ema-agent/storage repositories.
 */
export class STTProviderStore {
  private readonly providersRepo: STTProvidersRepo;
  private readonly modelsRepo: STTModelsRepo;
  private readonly oauthRepo: ProviderOAuthCredentialsRepo;
  private readonly bindingsRepo: ModelBindingsRepo;

  constructor(private readonly db: Database) {
    this.providersRepo = new STTProvidersRepo(db);
    this.modelsRepo = new STTModelsRepo(db);
    this.oauthRepo = new ProviderOAuthCredentialsRepo(db);
    this.bindingsRepo = new ModelBindingsRepo(db);
  }

  /** Loads all saved providers (edited built-ins + custom providers) and their manually configured models. */
  loadAll(): StoredSTTProviders {
    const providerRows = this.providersRepo.listAll();
    const modelRows = this.modelsRepo.listAll();
    const oauthByProvider = new Map(
      this.oauthRepo.listAll().map((row) => [row.providerId, row]),
    );

    const savedModelsByProvider = new Map<string, Map<string, STTModel>>();
    for (const row of modelRows) {
      let modelMap = savedModelsByProvider.get(row.providerId);
      if (!modelMap) {
        modelMap = new Map<string, STTModel>();
        savedModelsByProvider.set(row.providerId, modelMap);
      }
      modelMap.set(row.id, toSTTModel(row));
    }

    const savedProviders = new Map<string, STTProvider>();
    for (const row of providerRows) {
      const headers = parseStringRecord(row.headersJson);
      const extraBody = parseJsonRecord(row.extraBodyJson);

      savedProviders.set(row.providerId, {
        id: row.providerId,
        name: row.name,
        ...(row.icon !== null ? { icon: row.icon } : {}),
        isBuiltin: isBuiltinSTTProvider(row.providerId),
        auth: deserializeProviderAuth(row.authType, row.apiKey, oauthByProvider.get(row.providerId)),
        baseUrl: row.baseUrl,
        ...(headers ? { headers } : {}),
        ...(extraBody ? { extraBody } : {}),
        models: [],
      });
    }

    return { savedProviders, savedModelsByProvider };
  }

  createProvider(provider: STTProvider): void {
    this.db.transaction(() => {
      if (this.providersRepo.get(provider.id)) {
        throw new ProviderError('provider/already_exists', `STT provider "${provider.id}" already exists`);
      }
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth);
    });
  }

  /** Saves edits to a custom provider or persists a built-in provider lazily on its first edit. */
  updateProvider(provider: STTProvider): void {
    this.db.transaction(() => {
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth);
    });
  }

  /** Explicitly deletes dependent rows across tables in one transaction and returns unbound module slots. */
  deleteProvider(providerId: string): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      const unbound = findBoundModules(this.bindingsRepo, STT_BINDING_MODULES, providerId);
      this.bindingsRepo.deleteByProvider(STT_BINDING_MODULES, providerId);
      this.modelsRepo.deleteByProvider(providerId);
      this.oauthRepo.delete(providerId);
      this.providersRepo.delete(providerId);
      return unbound;
    });
  }

  upsertModel(providerId: string, model: STTModel): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.upsert(toNewModelRow(providerId, model));
      if (!model.enabled) {
        const unbound = findBoundModules(this.bindingsRepo, STT_BINDING_MODULES, providerId, model.id);
        this.bindingsRepo.deleteByModel(STT_BINDING_MODULES, providerId, model.id);
        return unbound;
      }
      return [];
    });
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.setEnabled(providerId, modelId, enabled);
      if (!enabled) {
        const unbound = findBoundModules(this.bindingsRepo, STT_BINDING_MODULES, providerId, modelId);
        this.bindingsRepo.deleteByModel(STT_BINDING_MODULES, providerId, modelId);
        return unbound;
      }
      return [];
    });
  }

  deleteModel(providerId: string, modelId: string): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      const unbound = findBoundModules(this.bindingsRepo, STT_BINDING_MODULES, providerId, modelId);
      this.modelsRepo.delete(providerId, modelId);
      this.bindingsRepo.deleteByModel(STT_BINDING_MODULES, providerId, modelId);
      return unbound;
    });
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
