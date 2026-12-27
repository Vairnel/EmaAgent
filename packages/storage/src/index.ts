export { Database } from './engine/database.js';
export type { DatabaseConfig, DrizzleDb, SqliteDb } from './engine/database.js';
export type { DatabaseKind, PendingMigrations } from './engine/migrations.js';
export { createPreMigrationBackup, prunePreMigrationBackups } from './engine/backup.js';
export type { BackupDatabaseKind, PreMigrationBackupOptions } from './engine/backup.js';

export {
  embedModelsTable,
  embedProvidersTable,
  llmModelsTable,
  llmProvidersTable,
  providerOAuthCredentialsTable,
  rerankModelsTable,
  rerankProvidersTable,
  sttModelsTable,
  sttProvidersTable,
  ttsModelsTable,
  ttsProvidersTable,
} from './schemas/index.js';
export type {
  EmbedProviderAuthTypeColumn,
  EmbedProviderProtocolColumn,
  LLMModelSourceColumn,
  LLMProviderAuthTypeColumn,
  LLMProviderProtocolColumn,
  NewEmbedModelRow,
  NewEmbedProviderRow,
  NewLLMModelRow,
  NewLLMProviderRow,
  NewProviderOAuthCredentialRow,
  NewRerankModelRow,
  NewRerankProviderRow,
  NewSTTModelRow,
  NewSTTProviderRow,
  NewTTSModelRow,
  NewTTSProviderRow,
  RerankProviderAuthTypeColumn,
  STTProviderAuthTypeColumn,
  TTSProviderAuthTypeColumn,
  TTSProviderProtocolColumn,
} from './schemas/index.js';

export {
  EmbedModelsRepo,
  EmbedProvidersRepo,
  LLMModelsRepo,
  LLMProvidersRepo,
  ProviderOAuthCredentialsRepo,
  RerankModelsRepo,
  RerankProvidersRepo,
  STTModelsRepo,
  STTProvidersRepo,
  TTSModelsRepo,
  TTSProvidersRepo,
} from './repos/index.js';
export type {
  EmbedModelRow,
  EmbedProviderRow,
  LLMModelRow,
  LLMProviderProtocolFields,
  LLMProviderRow,
  LLMProviderSharedFields,
  ProviderOAuthCredentialRow,
  RerankModelRow,
  RerankProviderRow,
  STTModelRow,
  STTProviderRow,
  TTSModelRow,
  TTSProviderRow,
} from './repos/index.js';
