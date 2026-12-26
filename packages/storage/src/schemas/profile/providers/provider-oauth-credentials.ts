import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** OAuth tokens stored separately per provider_id (reserved for OAuth-authenticated providers). */
export const providerOAuthCredentialsTable = sqliteTable('provider_oauth_credentials', {
  providerId: text('provider_id').primaryKey(),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token').notNull(),
  expiresAt: integer('expires_at').notNull(),
  accountId: text('account_id'),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by ProviderOAuthCredentialsRepo; updatedAt is populated inside the repository. */
export type NewProviderOAuthCredentialRow = Omit<typeof providerOAuthCredentialsTable.$inferInsert, 'updatedAt'>;
