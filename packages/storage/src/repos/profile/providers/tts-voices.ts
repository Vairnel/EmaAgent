import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  ttsVoicesTable,
  type NewTTSVoiceRow,
} from '../../../schemas/profile/providers/tts-voices.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const TTS_VOICE_COLUMNS = {
  characterName: ttsVoicesTable.characterName,
  providerId: ttsVoicesTable.providerId,
  modelId: ttsVoicesTable.modelId,
  source: ttsVoicesTable.source,
  voiceId: ttsVoicesTable.voiceId,
} as const;

export type TTSVoiceRow = Omit<typeof ttsVoicesTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the tts_voices table. */
export class TTSVoicesRepo {
  constructor(private readonly db: Database) {}

  listAll(): TTSVoiceRow[] {
    return this.db.drizzle
      .select(TTS_VOICE_COLUMNS)
      .from(ttsVoicesTable)
      .orderBy(
        asc(ttsVoicesTable.characterName),
        asc(ttsVoicesTable.providerId),
        asc(ttsVoicesTable.modelId),
      )
      .all();
  }

  get(
    characterName: string,
    providerId: string,
    modelId: string,
  ): TTSVoiceRow | undefined {
    return this.db.drizzle
      .select(TTS_VOICE_COLUMNS)
      .from(ttsVoicesTable)
      .where(
        and(
          eq(ttsVoicesTable.characterName, characterName),
          eq(ttsVoicesTable.providerId, providerId),
          eq(ttsVoicesTable.modelId, modelId),
        ),
      )
      .get();
  }

  /** Inserts or replaces a TTS voice row while preserving the original created_at timestamp on update. */
  upsert(row: NewTTSVoiceRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(ttsVoicesTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [
          ttsVoicesTable.characterName,
          ttsVoicesTable.providerId,
          ttsVoicesTable.modelId,
        ],
        set: {
          source: row.source,
          voiceId: row.voiceId,
          updatedAt: now,
        },
      })
      .run();
  }

  delete(
    characterName: string,
    providerId: string,
    modelId: string,
  ): number {
    const result = this.db.drizzle
      .delete(ttsVoicesTable)
      .where(
        and(
          eq(ttsVoicesTable.characterName, characterName),
          eq(ttsVoicesTable.providerId, providerId),
          eq(ttsVoicesTable.modelId, modelId),
        ),
      )
      .run();
    return result.changes;
  }

  deleteByCharacter(characterName: string): number {
    const result = this.db.drizzle
      .delete(ttsVoicesTable)
      .where(eq(ttsVoicesTable.characterName, characterName))
      .run();
    return result.changes;
  }
}
