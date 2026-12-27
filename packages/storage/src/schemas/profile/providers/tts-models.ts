import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Manually configured TTS models per provider. */
export const ttsModelsTable = sqliteTable(
  'tts_models',
  {
    providerId: text('provider_id').notNull(),
    id: text('id').notNull(),
    name: text('name'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.providerId, table.id] })],
);

/** Insert input accepted by TTSModelsRepo; createdAt and updatedAt are populated inside the repository. */
export type NewTTSModelRow = Omit<typeof ttsModelsTable.$inferInsert, 'createdAt' | 'updatedAt'>;
