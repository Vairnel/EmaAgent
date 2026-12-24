import type BetterSqlite3 from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
// Compiled output reads dist/migrations beside dist/engine; Vitest running against src/ falls back to package migrations/.
const DIST_MIGRATIONS_DIR = path.join(CURRENT_DIR, '..', 'migrations');
const DEFAULT_MIGRATIONS_DIR = fs.existsSync(DIST_MIGRATIONS_DIR)
  ? DIST_MIGRATIONS_DIR
  : path.join(CURRENT_DIR, '..', '..', 'migrations');

/**
 * Each database kind tracks its own integer schema version in SQLite PRAGMA user_version:
 * - 'profile': user configuration (providers, models, characters, skills, MCP, settings)
 * - 'data': conversation history, usage records, memory, tasks, and runtime state
 * - 'narrative': bundled story knowledge graph and vector chunks
 */
export type DatabaseKind = 'profile' | 'data' | 'narrative';

/** Summary of pending schema migrations returned before migrate() runs (for example to decide whether to back up). */
export interface PendingMigrations {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly count: number;
}

interface PendingMigrationFiles {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly files: ReadonlyArray<{ readonly version: number; readonly filePath: string }>;
}

/**
 * Parses the leading integer version before the first '_' (for example 0001_initial.sql -> 1, 10000_next.sql -> 10000).
 * Splitting on '_' avoids any fixed-digit cap such as 999 or 9999.
 */
function parseMigrationVersion(filename: string): number | undefined {
  const separatorIndex = filename.indexOf('_');
  if (separatorIndex <= 0) return undefined;
  const prefix = filename.slice(0, separatorIndex);
  if (!/^\d+$/u.test(prefix)) return undefined;
  const version = Number.parseInt(prefix, 10);
  return Number.isSafeInteger(version) && version > 0 ? version : undefined;
}

export class MigrationsRunner {
  private readonly migrationsRootDir: string;

  constructor(
    private readonly sqlite: BetterSqlite3.Database,
    private readonly kind: DatabaseKind,
    migrationsRootDir?: string,
  ) {
    this.migrationsRootDir = migrationsRootDir ?? DEFAULT_MIGRATIONS_DIR;
  }

  /** Returns pending migration version range, or undefined when the database is already at the latest version. */
  pending(): PendingMigrations | undefined {
    const plan = this.readPendingMigrations();
    if (plan.files.length === 0) return undefined;
    return {
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      count: plan.files.length,
    };
  }

  /**
   * Synchronously applies all pending numbered SQL files in ascending order.
   * Each SQL file and its PRAGMA user_version bump execute inside one SQLite transaction so a failure
   * rolls back only that file and resumes from it on the next startup.
   */
  run(): void {
    const plan = this.readPendingMigrations();
    for (const { version, filePath } of plan.files) {
      const sql = fs.readFileSync(filePath, 'utf8');
      this.sqlite.transaction(() => {
        this.sqlite.exec(sql);
        this.sqlite.pragma(`user_version = ${version}`);
      })();
    }
  }

  currentVersion(): number {
    return this.sqlite.pragma('user_version', { simple: true }) as number;
  }

  private readPendingMigrations(): PendingMigrationFiles {
    const folder = path.join(this.migrationsRootDir, this.kind);
    let entries: string[];
    try {
      entries = fs.readdirSync(folder).filter((file) => file.endsWith('.sql'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? String(error);
      throw new Error(`[${this.kind}] Migration directory is missing or unreadable: ${folder} (${code})`, {
        cause: error,
      });
    }

    const filesByVersion = new Map<number, string>();
    for (const filename of entries) {
      const version = parseMigrationVersion(filename);
      if (version === undefined) {
        throw new Error(
          `[${this.kind}] Invalid migration filename in ${folder}: ${filename} (expected <version>_<name>.sql)`,
        );
      }
      const existing = filesByVersion.get(version);
      if (existing !== undefined) {
        throw new Error(
          `[${this.kind}] Duplicate migration v${version} in ${folder}: ${existing} and ${filename}`,
        );
      }
      filesByVersion.set(version, filename);
    }

    const latestVersion = filesByVersion.size > 0 ? Math.max(...filesByVersion.keys()) : 0;
    const current = this.currentVersion();

    // Older binaries must never silently operate on a database migrated by a newer version.
    if (current > latestVersion) {
      throw new Error(
        `[${this.kind}] Database schema version v${current} is newer than supported v${latestVersion}. `
        + 'Upgrade the application or restore a matching backup.',
      );
    }

    const files: Array<{ version: number; filePath: string }> = [];
    for (let version = current + 1; version <= latestVersion; version += 1) {
      const filename = filesByVersion.get(version);
      if (!filename) {
        // Reject numbering gaps (for example 0001 and 0003 without 0002) instead of skipping silently.
        throw new Error(`[${this.kind}] Missing migration v${version} in ${folder}`);
      }
      files.push({ version, filePath: path.join(folder, filename) });
    }

    return { fromVersion: current, toVersion: latestVersion, files };
  }
}
