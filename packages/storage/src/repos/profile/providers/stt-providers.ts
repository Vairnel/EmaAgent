import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  sttProvidersTable,
  type NewSTTProviderRow,
} from '../../../schemas/profile/providers/stt-providers.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const STT_PROVIDER_COLUMNS = {
  providerId: sttProvidersTable.providerId,
  name: sttProvidersTable.name,
  icon: sttProvidersTable.icon,
  authType: sttProvidersTable.authType,
  apiKey: sttProvidersTable.apiKey,
  baseUrl: sttProvidersTable.baseUrl,
  headersJson: sttProvidersTable.headersJson,
  extraBodyJson: sttProvidersTable.extraBodyJson,
} as const;

export type STTProviderRow = Omit<typeof sttProvidersTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the stt_providers table. */
export class STTProvidersRepo {
  constructor(private readonly db: Database) {}

  listAll(): STTProviderRow[] {
    return this.db.drizzle
      .select(STT_PROVIDER_COLUMNS)
      .from(sttProvidersTable)
      .orderBy(asc(sttProvidersTable.providerId))
      .all();
  }

  get(providerId: string): STTProviderRow | undefined {
    return this.db.drizzle
      .select(STT_PROVIDER_COLUMNS)
      .from(sttProvidersTable)
      .where(eq(sttProvidersTable.providerId, providerId))
      .get();
  }

  /** Inserts or replaces an STT provider row while preserving the original created_at timestamp on update. */
  upsert(row: NewSTTProviderRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(sttProvidersTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: sttProvidersTable.providerId,
        set: {
          name: row.name,
          icon: row.icon ?? null,
          authType: row.authType,
          apiKey: row.apiKey ?? null,
          baseUrl: row.baseUrl,
          headersJson: row.headersJson ?? null,
          extraBodyJson: row.extraBodyJson ?? null,
          updatedAt: now,
        },
      })
      .run();
  }

  delete(providerId: string): number {
    const result = this.db.drizzle
      .delete(sttProvidersTable)
      .where(eq(sttProvidersTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
