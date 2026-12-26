import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  embedProvidersTable,
  type NewEmbedProviderRow,
} from '../../../schemas/profile/providers/embed-providers.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const EMBED_PROVIDER_COLUMNS = {
  providerId: embedProvidersTable.providerId,
  protocol: embedProvidersTable.protocol,
  name: embedProvidersTable.name,
  icon: embedProvidersTable.icon,
  authType: embedProvidersTable.authType,
  apiKey: embedProvidersTable.apiKey,
  baseUrl: embedProvidersTable.baseUrl,
  headersJson: embedProvidersTable.headersJson,
  extraBodyJson: embedProvidersTable.extraBodyJson,
  protocolParamsJson: embedProvidersTable.protocolParamsJson,
} as const;

export type EmbedProviderRow = Omit<typeof embedProvidersTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the embed_providers table. */
export class EmbedProvidersRepo {
  constructor(private readonly db: Database) {}

  listAll(): EmbedProviderRow[] {
    return this.db.drizzle
      .select(EMBED_PROVIDER_COLUMNS)
      .from(embedProvidersTable)
      .orderBy(asc(embedProvidersTable.providerId))
      .all();
  }

  get(providerId: string): EmbedProviderRow | undefined {
    return this.db.drizzle
      .select(EMBED_PROVIDER_COLUMNS)
      .from(embedProvidersTable)
      .where(eq(embedProvidersTable.providerId, providerId))
      .get();
  }

  /** Inserts or replaces a provider row while preserving the original created_at timestamp on update. */
  upsert(row: NewEmbedProviderRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(embedProvidersTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: embedProvidersTable.providerId,
        set: {
          protocol: row.protocol,
          name: row.name,
          icon: row.icon ?? null,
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

  delete(providerId: string): number {
    const result = this.db.drizzle
      .delete(embedProvidersTable)
      .where(eq(embedProvidersTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
