import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  embedModelsTable,
  type NewEmbedModelRow,
} from '../../../schemas/profile/providers/embed-models.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const EMBED_MODEL_COLUMNS = {
  providerId: embedModelsTable.providerId,
  id: embedModelsTable.id,
  name: embedModelsTable.name,
  enabled: embedModelsTable.enabled,
  dim: embedModelsTable.dim,
} as const;

export type EmbedModelRow = Omit<typeof embedModelsTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the embed_models table. */
export class EmbedModelsRepo {
  constructor(private readonly db: Database) {}

  listAll(): EmbedModelRow[] {
    return this.db.drizzle
      .select(EMBED_MODEL_COLUMNS)
      .from(embedModelsTable)
      .orderBy(asc(embedModelsTable.providerId), asc(embedModelsTable.id))
      .all();
  }

  listByProvider(providerId: string): EmbedModelRow[] {
    return this.db.drizzle
      .select(EMBED_MODEL_COLUMNS)
      .from(embedModelsTable)
      .where(eq(embedModelsTable.providerId, providerId))
      .orderBy(asc(embedModelsTable.id))
      .all();
  }

  get(providerId: string, id: string): EmbedModelRow | undefined {
    return this.db.drizzle
      .select(EMBED_MODEL_COLUMNS)
      .from(embedModelsTable)
      .where(and(eq(embedModelsTable.providerId, providerId), eq(embedModelsTable.id, id)))
      .get();
  }

  /** Inserts or replaces an embedding model row while preserving the original created_at timestamp on update. */
  upsert(row: NewEmbedModelRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(embedModelsTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [embedModelsTable.providerId, embedModelsTable.id],
        set: {
          name: row.name ?? null,
          enabled: row.enabled,
          dim: row.dim,
          updatedAt: now,
        },
      })
      .run();
  }

  setEnabled(providerId: string, id: string, enabled: boolean): number {
    const now = Date.now();
    const result = this.db.drizzle
      .update(embedModelsTable)
      .set({ enabled, updatedAt: now })
      .where(and(eq(embedModelsTable.providerId, providerId), eq(embedModelsTable.id, id)))
      .run();
    return result.changes;
  }

  delete(providerId: string, id: string): number {
    const result = this.db.drizzle
      .delete(embedModelsTable)
      .where(and(eq(embedModelsTable.providerId, providerId), eq(embedModelsTable.id, id)))
      .run();
    return result.changes;
  }

  deleteByProvider(providerId: string): number {
    const result = this.db.drizzle
      .delete(embedModelsTable)
      .where(eq(embedModelsTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
