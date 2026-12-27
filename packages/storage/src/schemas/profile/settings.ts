import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * User setting overrides stored as JSON payloads keyed by dot-separated business keys.
 * Default values live in application code; deleting a row restores the setting to its default.
 */
export const settingsTable = sqliteTable('settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by SettingsRepo; updatedAt is populated inside the repository. */
export type NewSettingRow = Omit<typeof settingsTable.$inferInsert, 'updatedAt'>;
