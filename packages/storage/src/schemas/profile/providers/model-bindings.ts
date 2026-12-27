import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type ModelBindingModuleColumn =
  | 'memory-llm'
  | 'narrative-llm'
  | 'vision'
  | 'narrative-embed'
  | 'narrative-rerank'
  | 'tts'
  | 'stt';

/**
 * Maps each application module slot to a configured provider and model.
 * Modality is determined statically from module, so no redundant capability column is stored.
 */
export const modelBindingsTable = sqliteTable('model_bindings', {
  module: text('module').$type<ModelBindingModuleColumn>().primaryKey(),
  providerId: text('provider_id').notNull(),
  modelId: text('model_id').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by ModelBindingsRepo; updatedAt is populated inside the repository. */
export type NewModelBindingRow = Omit<typeof modelBindingsTable.$inferInsert, 'updatedAt'>;
