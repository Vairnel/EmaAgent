import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Manually configured embedding models per provider, including their declared vector dimension. */
export const embedModelsTable = sqliteTable(
  'embed_models',
  {
    providerId: text('provider_id').notNull(),
    id: text('id').notNull(),
    name: text('name'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    dim: integer('dim').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.providerId, table.id] })],
);

/** Insert input accepted by EmbedModelsRepo; createdAt and updatedAt are populated inside the repository. */
export type NewEmbedModelRow = Omit<typeof embedModelsTable.$inferInsert, 'createdAt' | 'updatedAt'>;
