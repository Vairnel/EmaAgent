export { Database } from './engine/database.js';
export type { DatabaseConfig, DrizzleDb, SqliteDb } from './engine/database.js';
export type { DatabaseKind, PendingMigrations } from './engine/migrations.js';
export { createPreMigrationBackup, prunePreMigrationBackups } from './engine/backup.js';
export type { BackupDatabaseKind, PreMigrationBackupOptions } from './engine/backup.js';

export {
  llmModelsTable,
  llmProvidersTable,
  providerOAuthCredentialsTable,
} from './schemas/index.js';
export type {
  LLMModelSourceColumn,
  LLMProviderAuthTypeColumn,
  LLMProviderProtocolColumn,
  NewLLMModelRow,
  NewLLMProviderRow,
  NewProviderOAuthCredentialRow,
} from './schemas/index.js';

export {
  LLMModelsRepo,
  LLMProvidersRepo,
  ProviderOAuthCredentialsRepo,
} from './repos/index.js';
export type {
  LLMModelRow,
  LLMProviderProtocolFields,
  LLMProviderRow,
  LLMProviderSharedFields,
  ProviderOAuthCredentialRow,
} from './repos/index.js';
