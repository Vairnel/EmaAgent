import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  llmModelsTable,
  type NewLLMModelRow,
} from '../../../schemas/profile/providers/llm-models.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const LLM_MODEL_COLUMNS = {
  providerId: llmModelsTable.providerId,
  id: llmModelsTable.id,
  name: llmModelsTable.name,
  source: llmModelsTable.source,
  enabled: llmModelsTable.enabled,
  contextWindow: llmModelsTable.contextWindow,
  maxOutput: llmModelsTable.maxOutput,
  supportsTools: llmModelsTable.supportsTools,
  supportsImage: llmModelsTable.supportsImage,
  supportsAudio: llmModelsTable.supportsAudio,
  supportsVideo: llmModelsTable.supportsVideo,
  supportsThinking: llmModelsTable.supportsThinking,
  supportsTemperature: llmModelsTable.supportsTemperature,
} as const;

export type LLMModelRow = Omit<typeof llmModelsTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the llm_models table. */
export class LLMModelsRepo {
  constructor(private readonly db: Database) {}

  listAll(): LLMModelRow[] {
    return this.db.drizzle
      .select(LLM_MODEL_COLUMNS)
      .from(llmModelsTable)
      .orderBy(asc(llmModelsTable.providerId), asc(llmModelsTable.id))
      .all();
  }

  listByProvider(providerId: string): LLMModelRow[] {
    return this.db.drizzle
      .select(LLM_MODEL_COLUMNS)
      .from(llmModelsTable)
      .where(eq(llmModelsTable.providerId, providerId))
      .orderBy(asc(llmModelsTable.id))
      .all();
  }

  get(providerId: string, id: string): LLMModelRow | undefined {
    return this.db.drizzle
      .select(LLM_MODEL_COLUMNS)
      .from(llmModelsTable)
      .where(and(eq(llmModelsTable.providerId, providerId), eq(llmModelsTable.id, id)))
      .get();
  }

  /** Inserts or replaces a model row while preserving the original created_at timestamp on update. */
  upsert(row: NewLLMModelRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(llmModelsTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [llmModelsTable.providerId, llmModelsTable.id],
        set: {
          name: row.name ?? null,
          source: row.source,
          enabled: row.enabled,
          contextWindow: row.contextWindow,
          maxOutput: row.maxOutput ?? null,
          supportsTools: row.supportsTools,
          supportsImage: row.supportsImage,
          supportsAudio: row.supportsAudio,
          supportsVideo: row.supportsVideo,
          supportsThinking: row.supportsThinking,
          supportsTemperature: row.supportsTemperature,
          updatedAt: now,
        },
      })
      .run();
  }

  setEnabled(providerId: string, id: string, enabled: boolean): number {
    const now = Date.now();
    const result = this.db.drizzle
      .update(llmModelsTable)
      .set({ enabled, updatedAt: now })
      .where(and(eq(llmModelsTable.providerId, providerId), eq(llmModelsTable.id, id)))
      .run();
    return result.changes;
  }

  delete(providerId: string, id: string): number {
    const result = this.db.drizzle
      .delete(llmModelsTable)
      .where(and(eq(llmModelsTable.providerId, providerId), eq(llmModelsTable.id, id)))
      .run();
    return result.changes;
  }

  deleteByProvider(providerId: string): number {
    const result = this.db.drizzle
      .delete(llmModelsTable)
      .where(eq(llmModelsTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
