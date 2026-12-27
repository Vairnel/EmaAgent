import {
  ProviderOAuthCredentialsRepo,
  TTSModelsRepo,
  TTSProvidersRepo,
  type Database,
  type NewTTSModelRow,
  type NewTTSProviderRow,
  type TTSModelRow,
} from '@ema-agent/storage';
import {
  deserializeProviderAuth,
  parseJsonRecord,
  parseStringRecord,
  serializeOptionalJson,
} from '../serialization.js';
import type { ProviderAuth } from '../types.js';
import { findBuiltinTTSProvider } from './providers/index.js';
import type { TTSModel, TTSProvider } from './types.js';

export interface StoredTTSProviders {
  readonly savedProviders: ReadonlyMap<string, TTSProvider>;
  readonly savedModelsByProvider: ReadonlyMap<string, Map<string, TTSModel>>;
}

function toTTSModel(row: TTSModelRow): TTSModel {
  return {
    id: row.id,
    ...(row.name !== null ? { name: row.name } : {}),
    source: 'manual',
    enabled: row.enabled,
  };
}

function toNewModelRow(providerId: string, model: TTSModel): NewTTSModelRow {
  return {
    providerId,
    id: model.id,
    name: model.name ?? null,
    enabled: model.enabled,
  };
}

function toNewProviderRow(provider: TTSProvider): NewTTSProviderRow {
  return {
    providerId: provider.id,
    protocol: provider.protocol,
    name: provider.name,
    icon: provider.icon ?? null,
    authType: provider.auth.type,
    apiKey: provider.auth.type === 'api_key' ? provider.auth.apiKey : null,
    baseUrl: provider.baseUrl,
    headersJson: serializeOptionalJson(provider.headers),
    extraBodyJson: serializeOptionalJson(provider.extraBody),
  };
}

/**
 * Persistence coordinator for built-in TTS provider overrides and manually configured models.
 * Contains zero SQL: every query and transaction goes through @ema-agent/storage repositories.
 */
export class TTSProviderStore {
  private readonly providersRepo: TTSProvidersRepo;
  private readonly modelsRepo: TTSModelsRepo;
  private readonly oauthRepo: ProviderOAuthCredentialsRepo;

  constructor(private readonly db: Database) {
    this.providersRepo = new TTSProvidersRepo(db);
    this.modelsRepo = new TTSModelsRepo(db);
    this.oauthRepo = new ProviderOAuthCredentialsRepo(db);
  }

  /** Loads saved overrides for known built-in TTS providers along with their manually configured models. */
  loadAll(): StoredTTSProviders {
    const providerRows = this.providersRepo.listAll();
    const modelRows = this.modelsRepo.listAll();
    const oauthByProvider = new Map(
      this.oauthRepo.listAll().map((row) => [row.providerId, row]),
    );

    const savedModelsByProvider = new Map<string, Map<string, TTSModel>>();
    for (const row of modelRows) {
      if (!findBuiltinTTSProvider(row.providerId)) continue;
      let modelMap = savedModelsByProvider.get(row.providerId);
      if (!modelMap) {
        modelMap = new Map<string, TTSModel>();
        savedModelsByProvider.set(row.providerId, modelMap);
      }
      modelMap.set(row.id, toTTSModel(row));
    }

    const savedProviders = new Map<string, TTSProvider>();
    for (const row of providerRows) {
      const builtin = findBuiltinTTSProvider(row.providerId);
      if (!builtin) continue;
      const headers = parseStringRecord(row.headersJson);
      const extraBody = parseJsonRecord(row.extraBodyJson);

      savedProviders.set(row.providerId, {
        id: row.providerId,
        name: row.name,
        ...(row.icon !== null ? { icon: row.icon } : {}),
        isBuiltin: true,
        // Protocol is fixed per built-in TTS provider; preserve the code-defined protocol even if a row was manually edited.
        protocol: builtin.protocol,
        auth: deserializeProviderAuth(row.authType, row.apiKey, oauthByProvider.get(row.providerId)),
        baseUrl: row.baseUrl,
        ...(headers ? { headers } : {}),
        ...(extraBody ? { extraBody } : {}),
        models: [],
      });
    }

    return { savedProviders, savedModelsByProvider };
  }

  /** Persists a built-in TTS provider lazily on its first edit and keeps OAuth credentials in sync. */
  updateProvider(provider: TTSProvider): void {
    this.db.transaction(() => {
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth);
    });
  }

  upsertModel(providerId: string, model: TTSModel): void {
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
