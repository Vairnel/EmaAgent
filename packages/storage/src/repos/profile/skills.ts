import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../engine/database.js';
import { skillsTable, type NewSkillRow } from '../../schemas/profile/skills.js';

/** Explicit business column projection; SQL-only updated_at is intentionally excluded. */
const SKILL_COLUMNS = {
  dirName: skillsTable.dirName,
  enabled: skillsTable.enabled,
  marketSource: skillsTable.marketSource,
} as const;

export type SkillRow = Omit<typeof skillsTable.$inferSelect, 'updatedAt'>;

/** Pure SQL repository for the profile.db skills table. */
export class SkillsRepo {
  constructor(private readonly db: Database) {}

  listAll(): SkillRow[] {
    return this.db.drizzle
      .select(SKILL_COLUMNS)
      .from(skillsTable)
      .orderBy(asc(skillsTable.dirName))
      .all();
  }

  get(dirName: string): SkillRow | undefined {
    return this.db.drizzle
      .select(SKILL_COLUMNS)
      .from(skillsTable)
      .where(eq(skillsTable.dirName, dirName))
      .get();
  }

  upsert(row: NewSkillRow): void {
    const now = Date.now();
    const enabled = row.enabled ?? true;
    const marketSource = row.marketSource ?? null;
    this.db.drizzle
      .insert(skillsTable)
      .values({
        dirName: row.dirName,
        enabled,
        marketSource,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: skillsTable.dirName,
        set: {
          enabled,
          marketSource,
          updatedAt: now,
        },
      })
      .run();
  }

  delete(dirName: string): number {
    const result = this.db.drizzle
      .delete(skillsTable)
      .where(eq(skillsTable.dirName, dirName))
      .run();
    return result.changes;
  }
}
