import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type TTSVoiceSourceColumn = 'auto' | 'manual';

/**
 * Cloud TTS voice binding per (character, provider, model).
 * At most one cloud voice ID exists per character under a given TTS provider and model;
 * local GPT-SoVITS voices are never stored here.
 */
export const ttsVoicesTable = sqliteTable(
  'tts_voices',
  {
    characterName: text('character_name').notNull(),
    providerId: text('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    /** 'auto' = uploaded from local reference audio; 'manual' = user-entered cloud voice ID. */
    source: text('source').$type<TTSVoiceSourceColumn>().notNull(),
    /** Opaque cloud voice identifier returned by the provider or entered manually by the user. */
    voiceId: text('voice_id').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.characterName, table.providerId, table.modelId],
    }),
  ],
);

/** Insert input accepted by TTSVoicesRepo; createdAt and updatedAt are populated inside the repository. */
export type NewTTSVoiceRow = Omit<typeof ttsVoicesTable.$inferInsert, 'createdAt' | 'updatedAt'>;
