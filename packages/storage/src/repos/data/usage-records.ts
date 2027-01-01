import { and, asc, desc, eq, lt, or, type SQL } from 'drizzle-orm';
import type { Database } from '../../engine/database.js';
import {
  usageRecordsTable,
  type NewUsageRecordRow,
  type UsageCapabilityColumn,
} from '../../schemas/data/usage-records.js';

const DEFAULT_PAGE_LIMIT = 100;
const MIN_PAGE_LIMIT = 1;
const MAX_PAGE_LIMIT = 500;

const USAGE_RECORD_COLUMNS = {
  id: usageRecordsTable.id,
  sessionId: usageRecordsTable.sessionId,
  turnId: usageRecordsTable.turnId,
  providerId: usageRecordsTable.providerId,
  modelId: usageRecordsTable.modelId,
  capability: usageRecordsTable.capability,
  status: usageRecordsTable.status,
  inputTokens: usageRecordsTable.inputTokens,
  outputTokens: usageRecordsTable.outputTokens,
  cacheReadInputTokens: usageRecordsTable.cacheReadInputTokens,
  cacheWriteInputTokens: usageRecordsTable.cacheWriteInputTokens,
  quantity: usageRecordsTable.quantity,
  unit: usageRecordsTable.unit,
  durationMs: usageRecordsTable.durationMs,
  errorCode: usageRecordsTable.errorCode,
  createdAt: usageRecordsTable.createdAt,
} as const;

export type UsageRecordRow = typeof usageRecordsTable.$inferSelect;

export interface UsageRecordPageCursor {
  readonly createdAt: number;
  readonly id: string;
}

export interface UsageRecordListFilter {
  readonly sessionId?: string;
  readonly capability?: UsageCapabilityColumn;
  /** Page size clamped to [1, 500]; defaults to 100. */
  readonly limit?: number;
  /** Exclusive descending cursor returned as nextCursor by the previous page. */
  readonly cursor?: UsageRecordPageCursor;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PAGE_LIMIT;
  return Math.min(MAX_PAGE_LIMIT, Math.max(MIN_PAGE_LIMIT, Math.trunc(limit)));
}

/** Pure SQL repository for the data.db usage_records table. */
export class UsageRecordsRepo {
  constructor(private readonly db: Database) {}

  record(row: NewUsageRecordRow): void {
    this.db.drizzle
      .insert(usageRecordsTable)
      .values({
        id: row.id,
        sessionId: row.sessionId ?? null,
        turnId: row.turnId ?? null,
        providerId: row.providerId,
        modelId: row.modelId,
        capability: row.capability,
        status: row.status,
        inputTokens: row.inputTokens ?? null,
        outputTokens: row.outputTokens ?? null,
        cacheReadInputTokens: row.cacheReadInputTokens ?? null,
        cacheWriteInputTokens: row.cacheWriteInputTokens ?? null,
        quantity: row.quantity ?? null,
        unit: row.unit ?? null,
        durationMs: row.durationMs,
        errorCode: row.errorCode ?? null,
        createdAt: row.createdAt,
      })
      .run();
  }

  /** Returns usage records in descending (createdAt, id) order with keyset pagination. */
  list(filter: UsageRecordListFilter = {}): {
    items: UsageRecordRow[];
    nextCursor: UsageRecordPageCursor | null;
  } {
    const limit = clampLimit(filter.limit);
    const conditions: SQL[] = [];

    if (filter.sessionId !== undefined) {
      conditions.push(eq(usageRecordsTable.sessionId, filter.sessionId));
    }
    if (filter.capability !== undefined) {
      conditions.push(eq(usageRecordsTable.capability, filter.capability));
    }
    if (filter.cursor !== undefined) {
      const cursorCondition = or(
        lt(usageRecordsTable.createdAt, filter.cursor.createdAt),
        and(
          eq(usageRecordsTable.createdAt, filter.cursor.createdAt),
          lt(usageRecordsTable.id, filter.cursor.id),
        ),
      );
      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const baseQuery = this.db.drizzle
      .select(USAGE_RECORD_COLUMNS)
      .from(usageRecordsTable);

    const rows = (conditions.length > 0 ? baseQuery.where(and(...conditions)) : baseQuery)
      .orderBy(desc(usageRecordsTable.createdAt), desc(usageRecordsTable.id))
      .limit(limit + 1)
      .all();

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor: UsageRecordPageCursor | null =
      hasMore && last ? { createdAt: last.createdAt, id: last.id } : null;

    return { items, nextCursor };
  }

  /** Returns all usage records for one turn in ascending (createdAt, id) order. */
  forTurn(turnId: string): UsageRecordRow[] {
    return this.db.drizzle
      .select(USAGE_RECORD_COLUMNS)
      .from(usageRecordsTable)
      .where(eq(usageRecordsTable.turnId, turnId))
      .orderBy(asc(usageRecordsTable.createdAt), asc(usageRecordsTable.id))
      .all();
  }
}
