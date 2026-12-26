import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Manually configured STT models per provider. */
export const sttModelsTable = sqliteTable(
  'stt_models',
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

/** Insert input accepted by STTModelsRepo; createdAt and updatedAt are populated inside the repository. */
export type NewSTTModelRow = Omit<typeof sttModelsTable.$inferInsert, 'createdAt' | 'updatedAt'>;
