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
  RerankProviderAuthTypeColumn,
} from './schemas/index.js';

export {
  EmbedModelsRepo,
  EmbedProvidersRepo,
  LLMModelsRepo,
  LLMProvidersRepo,
  ProviderOAuthCredentialsRepo,
  RerankModelsRepo,
  RerankProvidersRepo,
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
} from './repos/index.js';
