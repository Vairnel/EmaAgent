import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type STTProviderAuthTypeColumn = 'none' | 'api_key' | 'oauth';

/** One row per saved STT provider (single OpenAI-compatible POST /audio/transcriptions protocol, so no protocol column is stored). */
export const sttProvidersTable = sqliteTable('stt_providers', {
  providerId: text('provider_id').primaryKey(),
  name: text('name').notNull(),
  icon: text('icon'),
  authType: text('auth_type').$type<STTProviderAuthTypeColumn>().notNull(),
  apiKey: text('api_key'),
  baseUrl: text('base_url').notNull(),
  headersJson: text('headers_json'),
  extraBodyJson: text('extra_body_json'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by STTProvidersRepo; createdAt and updatedAt are populated inside the repository. */
export type NewSTTProviderRow = Omit<typeof sttProvidersTable.$inferInsert, 'createdAt' | 'updatedAt'>;
