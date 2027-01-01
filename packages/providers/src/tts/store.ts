import {
  ModelBindingsRepo,
  ProviderOAuthCredentialsRepo,
  TTSModelsRepo,
  TTSProvidersRepo,
  TTSVoicesRepo,
  type Database,
  type ModelBindingModuleColumn,
  type NewTTSModelRow,
  type NewTTSProviderRow,
  type NewTTSVoiceRow,
  type TTSModelRow,
  type TTSVoiceRow,
} from '@ema-agent/storage';
import {
  deserializeProviderAuth,
  parseJsonRecord,
  parseStringRecord,
  serializeOptionalJson,
} from '../serialization.js';
import type { ProviderAuth } from '../types.js';
import { findBoundModules } from '../model-bindings.js';
import { findBuiltinTTSProvider } from './providers/index.js';
import type { TTSCloudVoice, TTSModel, TTSProvider } from './types.js';

export interface StoredTTSProviders {
  readonly savedProviders: ReadonlyMap<string, TTSProvider>;
  readonly savedModelsByProvider: ReadonlyMap<string, Map<string, TTSModel>>;
  readonly savedVoicesByProvider: ReadonlyMap<string, Map<string, TTSCloudVoice>>;
}

/** Composite in-memory lookup key for a character's cloud voice inside one provider's voices map. */
export function ttsVoiceKey(characterName: string, modelId: string): string {
  return JSON.stringify([characterName, modelId]);
}

function toTTSModel(row: TTSModelRow): TTSModel {
  return {
    id: row.id,
    ...(row.name !== null ? { name: row.name } : {}),
    source: 'manual',
    enabled: row.enabled,
  };
}

function toTTSCloudVoice(row: TTSVoiceRow): TTSCloudVoice {
  return {
    characterName: row.characterName,
    providerId: row.providerId,
    modelId: row.modelId,
    source: row.source,
    voiceId: row.voiceId,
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

function toNewVoiceRow(voice: TTSCloudVoice): NewTTSVoiceRow {
  return {
    characterName: voice.characterName,
    providerId: voice.providerId,
    modelId: voice.modelId,
    source: voice.source,
    voiceId: voice.voiceId,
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

const TTS_BINDING_MODULES: readonly ModelBindingModuleColumn[] = ['tts'];

/**
 * Persistence coordinator for built-in TTS provider overrides, manually configured models, and cloud voice bindings.
 * Contains zero SQL: every query and transaction goes through @ema-agent/storage repositories.
 */
export class TTSProviderStore {
  private readonly providersRepo: TTSProvidersRepo;
  private readonly modelsRepo: TTSModelsRepo;
  private readonly voicesRepo: TTSVoicesRepo;
  private readonly oauthRepo: ProviderOAuthCredentialsRepo;
  private readonly bindingsRepo: ModelBindingsRepo;

  constructor(private readonly db: Database) {
    this.providersRepo = new TTSProvidersRepo(db);
    this.modelsRepo = new TTSModelsRepo(db);
    this.voicesRepo = new TTSVoicesRepo(db);
    this.oauthRepo = new ProviderOAuthCredentialsRepo(db);
    this.bindingsRepo = new ModelBindingsRepo(db);
  }

  /** Loads saved overrides, manual models, and persisted cloud voices for known built-in TTS providers. */
  loadAll(): StoredTTSProviders {
    const providerRows = this.providersRepo.listAll();
    const modelRows = this.modelsRepo.listAll();
    const voiceRows = this.voicesRepo.listAll();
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

    const savedVoicesByProvider = new Map<string, Map<string, TTSCloudVoice>>();
    for (const row of voiceRows) {
      if (!findBuiltinTTSProvider(row.providerId)) continue;
      let voiceMap = savedVoicesByProvider.get(row.providerId);
      if (!voiceMap) {
        voiceMap = new Map<string, TTSCloudVoice>();
        savedVoicesByProvider.set(row.providerId, voiceMap);
      }
      const voice = toTTSCloudVoice(row);
      voiceMap.set(ttsVoiceKey(voice.characterName, voice.modelId), voice);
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
        ...(builtin.uploadVoice ? { uploadVoice: builtin.uploadVoice } : {}),
        ...(builtin.deleteVoice ? { deleteVoice: builtin.deleteVoice } : {}),
      });
    }

    return { savedProviders, savedModelsByProvider, savedVoicesByProvider };
  }

  /** Persists a built-in TTS provider lazily on its first edit and keeps OAuth credentials in sync. */
  updateProvider(provider: TTSProvider): void {
    this.db.transaction(() => {
      this.providersRepo.upsert(toNewProviderRow(provider));
      this.syncOAuthCredential(provider.id, provider.auth);
    });
  }

  upsertModel(providerId: string, model: TTSModel): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.upsert(toNewModelRow(providerId, model));
      if (!model.enabled) {
        const unbound = findBoundModules(this.bindingsRepo, TTS_BINDING_MODULES, providerId, model.id);
        this.bindingsRepo.deleteByModel(TTS_BINDING_MODULES, providerId, model.id);
        return unbound;
      }
      return [];
    });
  }

  setModelEnabled(providerId: string, modelId: string, enabled: boolean): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      this.modelsRepo.setEnabled(providerId, modelId, enabled);
      if (!enabled) {
        const unbound = findBoundModules(this.bindingsRepo, TTS_BINDING_MODULES, providerId, modelId);
        this.bindingsRepo.deleteByModel(TTS_BINDING_MODULES, providerId, modelId);
        return unbound;
      }
      return [];
    });
  }

  deleteModel(providerId: string, modelId: string): ModelBindingModuleColumn[] {
    return this.db.transaction(() => {
      const unbound = findBoundModules(this.bindingsRepo, TTS_BINDING_MODULES, providerId, modelId);
      this.modelsRepo.delete(providerId, modelId);
      this.bindingsRepo.deleteByModel(TTS_BINDING_MODULES, providerId, modelId);
      return unbound;
    });
  }

  upsertVoice(voice: TTSCloudVoice): void {
    this.voicesRepo.upsert(toNewVoiceRow(voice));
  }

  deleteVoice(characterName: string, providerId: string, modelId: string): number {
    return this.voicesRepo.delete(characterName, providerId, modelId);
  }

  deleteVoicesByCharacter(characterName: string): number {
    return this.voicesRepo.deleteByCharacter(characterName);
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
