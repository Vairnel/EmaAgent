import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  sttModelsTable,
  type NewSTTModelRow,
} from '../../../schemas/profile/providers/stt-models.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const STT_MODEL_COLUMNS = {
  providerId: sttModelsTable.providerId,
  id: sttModelsTable.id,
  name: sttModelsTable.name,
  enabled: sttModelsTable.enabled,
} as const;

export type STTModelRow = Omit<typeof sttModelsTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the stt_models table. */
export class STTModelsRepo {
  constructor(private readonly db: Database) {}

  listAll(): STTModelRow[] {
    return this.db.drizzle
      .select(STT_MODEL_COLUMNS)
      .from(sttModelsTable)
      .orderBy(asc(sttModelsTable.providerId), asc(sttModelsTable.id))
      .all();
  }

  listByProvider(providerId: string): STTModelRow[] {
    return this.db.drizzle
      .select(STT_MODEL_COLUMNS)
      .from(sttModelsTable)
      .where(eq(sttModelsTable.providerId, providerId))
      .orderBy(asc(sttModelsTable.id))
      .all();
  }

  get(providerId: string, id: string): STTModelRow | undefined {
    return this.db.drizzle
      .select(STT_MODEL_COLUMNS)
      .from(sttModelsTable)
      .where(and(eq(sttModelsTable.providerId, providerId), eq(sttModelsTable.id, id)))
      .get();
  }

  /** Inserts or replaces an STT model row while preserving the original created_at timestamp on update. */
  upsert(row: NewSTTModelRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(sttModelsTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [sttModelsTable.providerId, sttModelsTable.id],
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
      .update(sttModelsTable)
      .set({ enabled, updatedAt: now })
      .where(and(eq(sttModelsTable.providerId, providerId), eq(sttModelsTable.id, id)))
      .run();
    return result.changes;
  }

  delete(providerId: string, id: string): number {
    const result = this.db.drizzle
      .delete(sttModelsTable)
      .where(and(eq(sttModelsTable.providerId, providerId), eq(sttModelsTable.id, id)))
      .run();
    return result.changes;
  }

  deleteByProvider(providerId: string): number {
    const result = this.db.drizzle
      .delete(sttModelsTable)
      .where(eq(sttModelsTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
