import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type UsageCapabilityColumn = 'llm' | 'vision' | 'embed' | 'rerank' | 'stt' | 'tts';

export type UsageRecordStatusColumn = 'completed' | 'failed' | 'cancelled';

/**
 * Append-only ledger of model API call usage in data.db.
 * Records completed, failed, and cancelled calls across all capabilities; nullable numeric fields
 * mean the metric was not reported or does not apply, not zero or free.
 */
export const usageRecordsTable = sqliteTable('usage_records', {
  id: text('id').primaryKey(),
  sessionId: text('session_id'),
  turnId: text('turn_id'),
  providerId: text('provider_id').notNull(),
  modelId: text('model_id').notNull(),
  capability: text('capability').$type<UsageCapabilityColumn>().notNull(),
  status: text('status').$type<UsageRecordStatusColumn>().notNull(),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  cacheReadInputTokens: integer('cache_read_input_tokens'),
  cacheWriteInputTokens: integer('cache_write_input_tokens'),
  quantity: real('quantity'),
  unit: text('unit'),
  durationMs: integer('duration_ms').notNull(),
  errorCode: text('error_code'),
  createdAt: integer('created_at').notNull(),
});

export type NewUsageRecordRow = typeof usageRecordsTable.$inferInsert;
