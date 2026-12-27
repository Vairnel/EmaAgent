import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  ttsModelsTable,
  type NewTTSModelRow,
} from '../../../schemas/profile/providers/tts-models.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const TTS_MODEL_COLUMNS = {
  providerId: ttsModelsTable.providerId,
  id: ttsModelsTable.id,
  name: ttsModelsTable.name,
  enabled: ttsModelsTable.enabled,
} as const;

export type TTSModelRow = Omit<typeof ttsModelsTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the tts_models table. */
export class TTSModelsRepo {
  constructor(private readonly db: Database) {}

  listAll(): TTSModelRow[] {
    return this.db.drizzle
      .select(TTS_MODEL_COLUMNS)
      .from(ttsModelsTable)
      .orderBy(asc(ttsModelsTable.providerId), asc(ttsModelsTable.id))
      .all();
  }

  listByProvider(providerId: string): TTSModelRow[] {
    return this.db.drizzle
      .select(TTS_MODEL_COLUMNS)
      .from(ttsModelsTable)
      .where(eq(ttsModelsTable.providerId, providerId))
      .orderBy(asc(ttsModelsTable.id))
      .all();
  }

  get(providerId: string, id: string): TTSModelRow | undefined {
    return this.db.drizzle
      .select(TTS_MODEL_COLUMNS)
      .from(ttsModelsTable)
      .where(and(eq(ttsModelsTable.providerId, providerId), eq(ttsModelsTable.id, id)))
      .get();
  }

  /** Inserts or replaces a TTS model row while preserving the original created_at timestamp on update. */
  upsert(row: NewTTSModelRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(ttsModelsTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [ttsModelsTable.providerId, ttsModelsTable.id],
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
      .update(ttsModelsTable)
      .set({ enabled, updatedAt: now })
      .where(and(eq(ttsModelsTable.providerId, providerId), eq(ttsModelsTable.id, id)))
      .run();
    return result.changes;
  }

  delete(providerId: string, id: string): number {
    const result = this.db.drizzle
      .delete(ttsModelsTable)
      .where(and(eq(ttsModelsTable.providerId, providerId), eq(ttsModelsTable.id, id)))
      .run();
    return result.changes;
  }

  deleteByProvider(providerId: string): number {
    const result = this.db.drizzle
      .delete(ttsModelsTable)
      .where(eq(ttsModelsTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
