import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Manually configured rerank models per provider. */
export const rerankModelsTable = sqliteTable(
  'rerank_models',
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

/** Insert input accepted by RerankModelsRepo; createdAt and updatedAt are populated inside the repository. */
export type NewRerankModelRow = Omit<typeof rerankModelsTable.$inferInsert, 'createdAt' | 'updatedAt'>;
