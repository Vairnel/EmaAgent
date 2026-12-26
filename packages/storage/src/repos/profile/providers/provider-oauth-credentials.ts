import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  providerOAuthCredentialsTable,
  type NewProviderOAuthCredentialRow,
} from '../../../schemas/profile/providers/provider-oauth-credentials.js';

/** Explicit business column projection; SQL-only updated_at is intentionally excluded. */
const PROVIDER_OAUTH_CREDENTIAL_COLUMNS = {
  providerId: providerOAuthCredentialsTable.providerId,
  accessToken: providerOAuthCredentialsTable.accessToken,
  refreshToken: providerOAuthCredentialsTable.refreshToken,
  expiresAt: providerOAuthCredentialsTable.expiresAt,
  accountId: providerOAuthCredentialsTable.accountId,
} as const;

export type ProviderOAuthCredentialRow = Omit<
  typeof providerOAuthCredentialsTable.$inferSelect,
  'updatedAt'
>;

/** Pure SQL repository for the provider_oauth_credentials table. */
export class ProviderOAuthCredentialsRepo {
  constructor(private readonly db: Database) {}

  listAll(): ProviderOAuthCredentialRow[] {
    return this.db.drizzle
      .select(PROVIDER_OAUTH_CREDENTIAL_COLUMNS)
      .from(providerOAuthCredentialsTable)
      .orderBy(asc(providerOAuthCredentialsTable.providerId))
      .all();
  }

  get(providerId: string): ProviderOAuthCredentialRow | undefined {
    return this.db.drizzle
      .select(PROVIDER_OAUTH_CREDENTIAL_COLUMNS)
      .from(providerOAuthCredentialsTable)
      .where(eq(providerOAuthCredentialsTable.providerId, providerId))
      .get();
  }

  upsert(row: NewProviderOAuthCredentialRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(providerOAuthCredentialsTable)
      .values({ ...row, updatedAt: now })
      .onConflictDoUpdate({
        target: providerOAuthCredentialsTable.providerId,
        set: {
          accessToken: row.accessToken,
          refreshToken: row.refreshToken,
          expiresAt: row.expiresAt,
          accountId: row.accountId ?? null,
          updatedAt: now,
        },
      })
      .run();
  }

  delete(providerId: string): number {
    const result = this.db.drizzle
      .delete(providerOAuthCredentialsTable)
      .where(eq(providerOAuthCredentialsTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
