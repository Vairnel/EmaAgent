import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../engine/database.js';
import { settingsTable, type NewSettingRow } from '../../schemas/profile/settings.js';

/** Explicit business column projection; SQL-only updated_at is intentionally excluded. */
const SETTING_COLUMNS = {
  key: settingsTable.key,
  valueJson: settingsTable.valueJson,
} as const;

export type SettingRow = Omit<typeof settingsTable.$inferSelect, 'updatedAt'>;

/** Pure SQL repository for the profile.db settings table. */
export class SettingsRepo {
  constructor(private readonly db: Database) {}

  listAll(): SettingRow[] {
    return this.db.drizzle
      .select(SETTING_COLUMNS)
      .from(settingsTable)
      .orderBy(asc(settingsTable.key))
      .all();
  }

  get(key: string): SettingRow | undefined {
    return this.db.drizzle
      .select(SETTING_COLUMNS)
      .from(settingsTable)
      .where(eq(settingsTable.key, key))
      .get();
  }

  upsert(row: NewSettingRow): void {
    const now = Date.now();
    this.db.drizzle
      .insert(settingsTable)
      .values({ key: row.key, valueJson: row.valueJson, updatedAt: now })
      .onConflictDoUpdate({
        target: settingsTable.key,
        set: {
          valueJson: row.valueJson,
          updatedAt: now,
        },
      })
      .run();
  }

  /** Atomically persists multiple setting overrides in one transaction so partial batches never commit. */
  upsertMany(rows: readonly NewSettingRow[]): void {
    if (rows.length === 0) return;
    const now = Date.now();
    this.db.transaction(() => {
      for (const row of rows) {
        this.db.drizzle
          .insert(settingsTable)
          .values({ key: row.key, valueJson: row.valueJson, updatedAt: now })
          .onConflictDoUpdate({
            target: settingsTable.key,
            set: {
              valueJson: row.valueJson,
              updatedAt: now,
            },
          })
          .run();
      }
    });
  }

  delete(key: string): number {
    const result = this.db.drizzle
      .delete(settingsTable)
      .where(eq(settingsTable.key, key))
      .run();
    return result.changes;
  }
}
