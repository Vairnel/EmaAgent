import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type RerankProviderAuthTypeColumn = 'none' | 'api_key' | 'oauth';

/** One row per saved rerank provider (single standard POST /rerank protocol, so no protocol column is stored). */
export const rerankProvidersTable = sqliteTable('rerank_providers', {
  providerId: text('provider_id').primaryKey(),
  name: text('name').notNull(),
  icon: text('icon'),
  authType: text('auth_type').$type<RerankProviderAuthTypeColumn>().notNull(),
  apiKey: text('api_key'),
  baseUrl: text('base_url').notNull(),
  headersJson: text('headers_json'),
  extraBodyJson: text('extra_body_json'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by RerankProvidersRepo; createdAt and updatedAt are populated inside the repository. */
export type NewRerankProviderRow = Omit<typeof rerankProvidersTable.$inferInsert, 'createdAt' | 'updatedAt'>;
