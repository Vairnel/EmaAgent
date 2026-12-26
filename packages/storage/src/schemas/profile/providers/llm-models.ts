import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type LLMModelSourceColumn = 'manual' | 'remote';

/**
 * Persisted LLM models per provider.
 * Stores manually added/edited models and user-enabled remote models; disabled remote models stay in memory only.
 */
export const llmModelsTable = sqliteTable(
  'llm_models',
  {
    providerId: text('provider_id').notNull(),
    id: text('id').notNull(),
    name: text('name'),
    source: text('source').$type<LLMModelSourceColumn>().notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    contextWindow: integer('context_window').notNull(),
    maxOutput: integer('max_output'),
    supportsTools: integer('supports_tools', { mode: 'boolean' }).notNull().default(true),
    supportsImage: integer('supports_image', { mode: 'boolean' }).notNull().default(false),
    supportsAudio: integer('supports_audio', { mode: 'boolean' }).notNull().default(false),
    supportsVideo: integer('supports_video', { mode: 'boolean' }).notNull().default(false),
    supportsThinking: integer('supports_thinking', { mode: 'boolean' }).notNull().default(false),
    supportsTemperature: integer('supports_temperature', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.providerId, table.id] })],
);

/** Insert input accepted by LLMModelsRepo; createdAt and updatedAt are populated inside the repository. */
export type NewLLMModelRow = Omit<typeof llmModelsTable.$inferInsert, 'createdAt' | 'updatedAt'>;
