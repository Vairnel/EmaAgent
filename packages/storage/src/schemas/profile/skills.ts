import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type SkillMarketSourceColumn = 'skillhub' | 'clawhub';

/**
 * Per-skill persistence for global skills living directly under the profile skills root.
 * Disk SKILL.md files own metadata and content; this table only records user enablement and
 * optional market install origin keyed by the portable folder name.
 */
export const skillsTable = sqliteTable('skills', {
  dirName: text('dir_name').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  marketSource: text('market_source').$type<SkillMarketSourceColumn | null>(),
  updatedAt: integer('updated_at').notNull(),
});

/** Insert input accepted by SkillsRepo; updatedAt is populated inside the repository. */
export type NewSkillRow = Omit<typeof skillsTable.$inferInsert, 'updatedAt'>;
