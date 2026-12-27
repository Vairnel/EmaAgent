import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../../engine/database.js';
import {
  ttsProvidersTable,
  type NewTTSProviderRow,
} from '../../../schemas/profile/providers/tts-providers.js';

/** Explicit business column projection; SQL-only created_at and updated_at are intentionally excluded. */
const TTS_PROVIDER_COLUMNS = {
  providerId: ttsProvidersTable.providerId,
  protocol: ttsProvidersTable.protocol,
  name: ttsProvidersTable.name,
  icon: ttsProvidersTable.icon,
  authType: ttsProvidersTable.authType,
  apiKey: ttsProvidersTable.apiKey,
  baseUrl: ttsProvidersTable.baseUrl,
  headersJson: ttsProvidersTable.headersJson,
  extraBodyJson: ttsProvidersTable.extraBodyJson,
} as const;

export type TTSProviderRow = Omit<typeof ttsProvidersTable.$inferSelect, 'createdAt' | 'updatedAt'>;

/** Pure SQL repository for the tts_providers table. */
export class TTSProvidersRepo {
  constructor(private readonly db: Database) {}

  listAll(): TTSProviderRow[] {
    return this.db.drizzle
      .select(TTS_PROVIDER_COLUMNS)
      .from(ttsProvidersTable)
      .orderBy(asc(ttsProvidersTable.providerId))
      .all();
  }

  get(providerId: string): TTSProviderRow | undefined {
    return this.db.drizzle
      .select(TTS_PROVIDER_COLUMNS)
      .from(ttsProvidersTable)
      .where(eq(ttsProvidersTable.providerId, providerId))
      .get();
  }

  /** Inserts or replaces a TTS provider row while preserving the original created_at timestamp on update. */
  upsert(row: NewTTSProviderRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(ttsProvidersTable)
      .values({ ...row, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: ttsProvidersTable.providerId,
        set: {
          protocol: row.protocol,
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
      .delete(ttsProvidersTable)
      .where(eq(ttsProvidersTable.providerId, providerId))
      .run();
    return result.changes;
  }
}
