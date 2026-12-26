import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  llmProvidersTable,
  type LLMProviderAuthTypeColumn,
  type LLMProviderProtocolColumn,
  type NewLLMProviderRow,
} from '../../../schemas/profile/providers/llm-providers.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const LLM_PROVIDER_COLUMNS = {
  providerId: llmProvidersTable.providerId,
  protocol: llmProvidersTable.protocol,
  isActive: llmProvidersTable.isActive,
  name: llmProvidersTable.name,
  icon: llmProvidersTable.icon,
  devId: llmProvidersTable.devId,
  authType: llmProvidersTable.authType,
  apiKey: llmProvidersTable.apiKey,
  baseUrl: llmProvidersTable.baseUrl,
  headersJson: llmProvidersTable.headersJson,
  extraBodyJson: llmProvidersTable.extraBodyJson,
  protocolParamsJson: llmProvidersTable.protocolParamsJson,
} as const;

export type LLMProviderRow = Omit<typeof llmProvidersTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Shared fields mirrored across every protocol row belonging to the same provider_id. */
export interface LLMProviderSharedFields {
  readonly name: string;
  readonly icon: string | null;
  readonly devId: string | null;
  readonly authType: LLMProviderAuthTypeColumn;
  readonly apiKey: string | null;
  readonly headersJson: string | null;
  readonly extraBodyJson: string | null;
}

/** Protocol-specific fields stored on one (provider_id, protocol) row. */
export interface LLMProviderProtocolFields {
  readonly baseUrl: string;
  readonly protocolParamsJson: string;
}

/** Pure SQL repository for the llm_providers table. Multi-table transactions belong in the provider store. */
export class LLMProvidersRepo {
  constructor(private readonly db: Database) {}

  listAll(): LLMProviderRow[] {
    return this.db.drizzle
      .select(LLM_PROVIDER_COLUMNS)
      .from(llmProvidersTable)
      .orderBy(asc(llmProvidersTable.providerId), asc(llmProvidersTable.protocol))
      .all();
  }

  listActive(): LLMProviderRow[] {
    return this.db.drizzle
      .select(LLM_PROVIDER_COLUMNS)
      .from(llmProvidersTable)
      .where(eq(llmProvidersTable.isActive, true))
      .orderBy(asc(llmProvidersTable.providerId))
      .all();
  }

  listByProvider(providerId: string): LLMProviderRow[] {
    return this.db.drizzle
      .select(LLM_PROVIDER_COLUMNS)
      .from(llmProvidersTable)
      .where(eq(llmProvidersTable.providerId, providerId))
      .orderBy(asc(llmProvidersTable.protocol))
      .all();
  }

  getActive(providerId: string): LLMProviderRow | undefined {
    return this.db.drizzle
      .select(LLM_PROVIDER_COLUMNS)
      .from(llmProvidersTable)
      .where(and(eq(llmProvidersTable.providerId, providerId), eq(llmProvidersTable.isActive, true)))
      .get();
  }

  getByProtocol(providerId: string, protocol: LLMProviderProtocolColumn): LLMProviderRow | undefined {
    return this.db.drizzle
      .select(LLM_PROVIDER_COLUMNS)
      .from(llmProvidersTable)
      .where(and(eq(llmProvidersTable.providerId, providerId), eq(llmProvidersTable.protocol, protocol)))
      .get();
  }

  /** Inserts a row only when (provider_id, protocol) does not exist. Returns true if inserted. */
  insertIfAbsent(row: NewLLMProviderRow): boolean {
    const now = Date.now();
    const result = this.db.drizzle
      .insert(llmProvidersTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoNothing({
        target: [llmProvidersTable.providerId, llmProvidersTable.protocol],
      })
      .run();
    return result.changes > 0;
  }

  /** Inserts or updates one (provider_id, protocol) row without changing created_at on update. */
  upsert(row: NewLLMProviderRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(llmProvidersTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [llmProvidersTable.providerId, llmProvidersTable.protocol],
        set: {
          isActive: row.isActive,
          name: row.name,
          icon: row.icon ?? null,
          devId: row.devId ?? null,
          authType: row.authType,
          apiKey: row.apiKey ?? null,
          baseUrl: row.baseUrl,
          headersJson: row.headersJson ?? null,
          extraBodyJson: row.extraBodyJson ?? null,
          protocolParamsJson: row.protocolParamsJson,
          updatedAt: now,
        },
      })
      .run();
  }

  /** Updates shared provider fields across every saved protocol row for providerId. */
  updateSharedFields(providerId: string, fields: LLMProviderSharedFields): number {
    const now = Date.now();
    const result = this.db.drizzle
      .update(llmProvidersTable)
      .set({
        name: fields.name,
        icon: fields.icon,
        devId: fields.devId,
        authType: fields.authType,
        apiKey: fields.apiKey,
        headersJson: fields.headersJson,
        extraBodyJson: fields.extraBodyJson,
        updatedAt: now,
      })
      .where(eq(llmProvidersTable.providerId, providerId))
      .run();
    return result.changes;
  }

  /** Updates baseUrl and protocolParamsJson on one specific (provider_id, protocol) row. */
  updateProtocolFields(
    providerId: string,
    protocol: LLMProviderProtocolColumn,
    fields: LLMProviderProtocolFields,
  ): number {
    const now = Date.now();
    const result = this.db.drizzle
      .update(llmProvidersTable)
      .set({
        baseUrl: fields.baseUrl,
        protocolParamsJson: fields.protocolParamsJson,
        updatedAt: now,
      })
      .where(and(eq(llmProvidersTable.providerId, providerId), eq(llmProvidersTable.protocol, protocol)))
      .run();
    return result.changes;
  }

  /**
   * Clears is_active on every protocol row for providerId.
   * Must be called before inserting or activating a different protocol row to satisfy idx_llm_providers_one_active.
   */
  deactivateAll(providerId: string): number {
    const now = Date.now();
    const result = this.db.drizzle
      .update(llmProvidersTable)
      .set({ isActive: false, updatedAt: now })
      .where(and(eq(llmProvidersTable.providerId, providerId), eq(llmProvidersTable.isActive, true)))
      .run();
    return result.changes;
  }

  /**
   * Atomically switches the active protocol row for providerId.
   * Clears the old active flag first so idx_llm_providers_one_active is never violated mid-switch.
   */
  setActiveProtocol(providerId: string, protocol: LLMProviderProtocolColumn): number {
    return this.db.transaction(() => {
      const now = Date.now();
      this.deactivateAll(providerId);
      const result = this.db.drizzle
        .update(llmProvidersTable)
        .set({ isActive: true, updatedAt: now })
        .where(and(eq(llmProvidersTable.providerId, providerId), eq(llmProvidersTable.protocol, protocol)))
        .run();
      return result.changes;
    });
  }

  deleteByProvider(providerId: string): number {
    const result = this.db.drizzle
      .delete(llmProvidersTable)
      .where(eq(llmProvidersTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
