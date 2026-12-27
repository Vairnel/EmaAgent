import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  modelBindingsTable,
  type ModelBindingModuleColumn,
  type NewModelBindingRow,
} from '../../../schemas/profile/providers/model-bindings.js';

/** Explicit business column projection; SQL-only updated_at is intentionally excluded. */
const MODEL_BINDING_COLUMNS = {
  module: modelBindingsTable.module,
  providerId: modelBindingsTable.providerId,
  modelId: modelBindingsTable.modelId,
} as const;

export type ModelBindingRow = Omit<typeof modelBindingsTable.$inferSelect, 'updatedAt'>;

/** Pure SQL repository for the model_bindings table. */
export class ModelBindingsRepo {
  constructor(private readonly db: Database) {}

  get(module: ModelBindingModuleColumn): ModelBindingRow | undefined {
    return this.db.drizzle
      .select(MODEL_BINDING_COLUMNS)
      .from(modelBindingsTable)
      .where(eq(modelBindingsTable.module, module))
      .get();
  }

  listAll(): ModelBindingRow[] {
    return this.db.drizzle
      .select(MODEL_BINDING_COLUMNS)
      .from(modelBindingsTable)
      .orderBy(asc(modelBindingsTable.module))
      .all();
  }

  upsert(row: NewModelBindingRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(modelBindingsTable)
      .values({ ...row, updatedAt: now })
      .onConflictDoUpdate({
        target: modelBindingsTable.module,
        set: {
          providerId: row.providerId,
          modelId: row.modelId,
          updatedAt: now,
        },
      })
      .run();
  }

  delete(module: ModelBindingModuleColumn): number {
    const result = this.db.drizzle
      .delete(modelBindingsTable)
      .where(eq(modelBindingsTable.module, module))
      .run();
    return result.changes;
  }

  /**
   * Deletes all bindings within the given module slots pointing to providerId.
   * Scoped by modules so deleting a custom provider in one modality never clears another modality sharing the same ID.
   */
  deleteByProvider(
    modules: readonly ModelBindingModuleColumn[],
    providerId: string,
  ): number {
    if (modules.length === 0) return 0;
    const result = this.db.drizzle
      .delete(modelBindingsTable)
      .where(
        and(
          inArray(modelBindingsTable.module, [...modules]),
          eq(modelBindingsTable.providerId, providerId),
        ),
      )
      .run();
    return result.changes;
  }

  /**
   * Deletes all bindings within the given module slots pointing to (providerId, modelId).
   * Scoped by modules so model updates (for example clearing supportsImage for 'vision') only clear affected slots.
   */
  deleteByModel(
    modules: readonly ModelBindingModuleColumn[],
    providerId: string,
    modelId: string,
  ): number {
    if (modules.length === 0) return 0;
    const result = this.db.drizzle
      .delete(modelBindingsTable)
      .where(
        and(
          inArray(modelBindingsTable.module, [...modules]),
          eq(modelBindingsTable.providerId, providerId),
          eq(modelBindingsTable.modelId, modelId),
        ),
      )
      .run();
    return result.changes;
  }
}
