import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  rerankProvidersTable,
  type NewRerankProviderRow,
} from '../../../schemas/profile/providers/rerank-providers.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const RERANK_PROVIDER_COLUMNS = {
  providerId: rerankProvidersTable.providerId,
  name: rerankProvidersTable.name,
  icon: rerankProvidersTable.icon,
  authType: rerankProvidersTable.authType,
  apiKey: rerankProvidersTable.apiKey,
  baseUrl: rerankProvidersTable.baseUrl,
  headersJson: rerankProvidersTable.headersJson,
  extraBodyJson: rerankProvidersTable.extraBodyJson,
} as const;

export type RerankProviderRow = Omit<typeof rerankProvidersTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the rerank_providers table. */
export class RerankProvidersRepo {
  constructor(private readonly db: Database) {}

  listAll(): RerankProviderRow[] {
    return this.db.drizzle
      .select(RERANK_PROVIDER_COLUMNS)
      .from(rerankProvidersTable)
      .orderBy(asc(rerankProvidersTable.providerId))
      .all();
  }

  get(providerId: string): RerankProviderRow | undefined {
    return this.db.drizzle
      .select(RERANK_PROVIDER_COLUMNS)
      .from(rerankProvidersTable)
      .where(eq(rerankProvidersTable.providerId, providerId))
      .get();
  }

  /** Inserts or replaces a rerank provider row while preserving the original created_at timestamp on update. */
  upsert(row: NewRerankProviderRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(rerankProvidersTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: rerankProvidersTable.providerId,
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
      .delete(rerankProvidersTable)
      .where(eq(rerankProvidersTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
