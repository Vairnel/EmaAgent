import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type TTSProviderProtocolColumn = 'siliconflow' | 'dashscope' | 'gpt-sovits';
export type TTSProviderAuthTypeColumn = 'none' | 'api_key' | 'oauth';

/** One row per saved TTS provider override (built-ins stay in code defaults until edited). */
export const ttsProvidersTable = sqliteTable('tts_providers', {
  providerId: text('provider_id').primaryKey(),
  protocol: text('protocol').$type<TTSProviderProtocolColumn>().notNull(),
  name: text('name').notNull(),
  icon: text('icon'),
  authType: text('auth_type').$type<TTSProviderAuthTypeColumn>().notNull(),
  apiKey: text('api_key'),
  baseUrl: text('base_url').notNull(),
  headersJson: text('headers_json'),
  extraBodyJson: text('extra_body_json'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by TTSProvidersRepo; createdAt and updatedAt are populated inside the repository. */
export type NewTTSProviderRow = Omit<typeof ttsProvidersTable.$inferInsert, 'createdAt' | 'updatedAt'>;
