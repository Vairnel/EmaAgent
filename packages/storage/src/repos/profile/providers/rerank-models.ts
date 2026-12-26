import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  rerankModelsTable,
  type NewRerankModelRow,
} from '../../../schemas/profile/providers/rerank-models.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const RERANK_MODEL_COLUMNS = {
  providerId: rerankModelsTable.providerId,
  id: rerankModelsTable.id,
  name: rerankModelsTable.name,
  enabled: rerankModelsTable.enabled,
} as const;

export type RerankModelRow = Omit<typeof rerankModelsTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the rerank_models table. */
export class RerankModelsRepo {
  constructor(private readonly db: Database) {}

  listAll(): RerankModelRow[] {
    return this.db.drizzle
      .select(RERANK_MODEL_COLUMNS)
      .from(rerankModelsTable)
      .orderBy(asc(rerankModelsTable.providerId), asc(rerankModelsTable.id))
      .all();
  }

  listByProvider(providerId: string): RerankModelRow[] {
    return this.db.drizzle
      .select(RERANK_MODEL_COLUMNS)
      .from(rerankModelsTable)
      .where(eq(rerankModelsTable.providerId, providerId))
      .orderBy(asc(rerankModelsTable.id))
      .all();
  }

  get(providerId: string, id: string): RerankModelRow | undefined {
    return this.db.drizzle
      .select(RERANK_MODEL_COLUMNS)
      .from(rerankModelsTable)
      .where(and(eq(rerankModelsTable.providerId, providerId), eq(rerankModelsTable.id, id)))
      .get();
  }

  /** Inserts or replaces a rerank model row while preserving the original created_at timestamp on update. */
  upsert(row: NewRerankModelRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(rerankModelsTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [rerankModelsTable.providerId, rerankModelsTable.id],
        set: {
          name: row.name ?? null,
          enabled: row.enabled,
          updatedAt: now,
        },
      })
      .run();
  }

  setEnabled(providerId: string, id: string, enabled: boolean): number {
    const now = Date.now();
    const result = this.db.drizzle
      .update(rerankModelsTable)
      .set({ enabled, updatedAt: now })
      .where(and(eq(rerankModelsTable.providerId, providerId), eq(rerankModelsTable.id, id)))
      .run();
    return result.changes;
  }

  delete(providerId: string, id: string): number {
    const result = this.db.drizzle
      .delete(rerankModelsTable)
      .where(and(eq(rerankModelsTable.providerId, providerId), eq(rerankModelsTable.id, id)))
      .run();
    return result.changes;
  }

  deleteByProvider(providerId: string): number {
    const result = this.db.drizzle
      .delete(rerankModelsTable)
      .where(eq(rerankModelsTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
