import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type EmbedProviderProtocolColumn = 'openai' | 'gemini';
export type EmbedProviderAuthTypeColumn = 'none' | 'api_key' | 'oauth';

/** One row per saved embedding provider (built-in providers are inserted lazily on first edit). */
export const embedProvidersTable = sqliteTable('embed_providers', {
  providerId: text('provider_id').primaryKey(),
  protocol: text('protocol').$type<EmbedProviderProtocolColumn>().notNull(),
  name: text('name').notNull(),
  icon: text('icon'),
  authType: text('auth_type').$type<EmbedProviderAuthTypeColumn>().notNull(),
  apiKey: text('api_key'),
  baseUrl: text('base_url').notNull(),
  headersJson: text('headers_json'),
  extraBodyJson: text('extra_body_json'),
  protocolParamsJson: text('protocol_params_json').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by EmbedProvidersRepo; createdAt and updatedAt are populated inside the repository. */
export type NewEmbedProviderRow = Omit<typeof embedProvidersTable.$inferInsert, 'createdAt' | 'updatedAt'>;
