import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type LLMProviderProtocolColumn = 'completions' | 'responses' | 'anthropic' | 'gemini';
export type LLMProviderAuthTypeColumn = 'none' | 'api_key' | 'oauth';

/**
 * One row per (provider_id, protocol).
 * Exactly one row per provider_id has is_active = 1; inactive rows preserve user-edited URLs and protocol switches.
 */
export const llmProvidersTable = sqliteTable(
  'llm_providers',
  {
    providerId: text('provider_id').notNull(),
    protocol: text('protocol').$type<LLMProviderProtocolColumn>().notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(false),
    name: text('name').notNull(),
    icon: text('icon'),
    devId: text('dev_id'),
    authType: text('auth_type').$type<LLMProviderAuthTypeColumn>().notNull(),
    apiKey: text('api_key'),
    baseUrl: text('base_url').notNull(),
    headersJson: text('headers_json'),
    extraBodyJson: text('extra_body_json'),
    protocolParamsJson: text('protocol_params_json').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.providerId, table.protocol] })],
);

/** Insert input accepted by LLMProvidersRepo; createdAt and updatedAt are populated inside the repository. */
export type NewLLMProviderRow = Omit<typeof llmProvidersTable.$inferInsert, 'createdAt' | 'updatedAt'>;
