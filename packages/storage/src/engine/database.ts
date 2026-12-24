import BetterSqlite3 from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { MigrationsRunner, type DatabaseKind, type PendingMigrations } from './migrations.js';

export type SqliteDb = BetterSqlite3.Database;
export type DrizzleDb = BetterSQLite3Database;

/** Configuration for opening a file-backed or in-memory SQLite database. */
export interface DatabaseConfig {
  readonly kind: DatabaseKind;
  /** SQLite file path. Required unless memory is true; must be omitted when memory is true. */
  readonly path?: string;
  /** Opens an in-memory SQLite database (primarily for tests). Cannot be combined with path or readonly. */
  readonly memory?: boolean;
  readonly readonly?: boolean;
  readonly migrationsDir?: string;
}

/**
 * Owns one SQLite connection, its Drizzle query handle, and its numbered migration runner.
 * Callers that want pre-migration backups should check pendingMigrations() and run backup helpers before migrate().
 */
export class Database {
  readonly sqlite: SqliteDb;
  readonly drizzle: DrizzleDb;
  readonly kind: DatabaseKind;
  private readonly migrations: MigrationsRunner;
  private closed = false;

  constructor(config: DatabaseConfig) {
    if (config.memory) {
      if (config.path !== undefined) {
        throw new Error(`[${config.kind}] DatabaseConfig cannot specify path when memory is true`);
      }
      if (config.readonly) {
        throw new Error(`[${config.kind}] In-memory database cannot be opened readonly`);
      }
    } else if (!config.path) {
      throw new Error(`[${config.kind}] DatabaseConfig requires path unless memory is true`);
    }

    const isReadonly = config.readonly === true;
    const sqlite = config.memory
      ? new BetterSqlite3(':memory:')
      : new BetterSqlite3(config.path!, { readonly: isReadonly });

    try {
      if (!isReadonly) {
        // WAL allows concurrent reads during writes. NORMAL trades power-loss durability of the last unsynced WAL frame for speed.
        // Skip both on readonly connections because changing journal_mode on a non-WAL readonly file throws SQLITE_READONLY.
        sqlite.pragma('journal_mode = WAL');
        sqlite.pragma('synchronous = NORMAL');
      }
      // Foreign keys are intentionally disabled; cross-table integrity and cascading deletes are enforced in business store transactions.
      sqlite.pragma('foreign_keys = OFF');
      // Wait up to 5 seconds on lock contention before raising SQLITE_BUSY.
      sqlite.pragma('busy_timeout = 5000');
      // Negative cache_size sets memory cache in KiB (~20 MB); keep temporary tables in memory.
      sqlite.pragma('cache_size = -20000');
      sqlite.pragma('temp_store = MEMORY');
      if (!config.memory) {
        sqlite.pragma('mmap_size = 268435456');
      }
    } catch (error) {
      // Close the native handle if PRAGMA setup fails (for example read-only filesystem) to avoid leaking open handles or -wal files.
      try {
        sqlite.close();
      } catch {
        // Ignore close failure so the original setup error surfaces.
      }
      throw error;
    }

    this.sqlite = sqlite;
    this.drizzle = drizzle(sqlite);
    this.kind = config.kind;
    this.migrations = new MigrationsRunner(sqlite, config.kind, config.migrationsDir);
  }

  /** Returns pending migration version range, or undefined if the database is already up to date. */
  pendingMigrations(): PendingMigrations | undefined {
    this.assertOpen();
    return this.migrations.pending();
  }

  /** Synchronously applies all pending SQL migrations without creating or pruning backup files. */
  migrate(): void {
    this.assertOpen();
    this.migrations.run();
  }

  /**
   * Runs synchronous repository operations inside one SQLite transaction.
   * Nested calls automatically use SQLite savepoints through better-sqlite3.
   */
  transaction<T>(work: () => T): T {
    this.assertOpen();
    return this.sqlite.transaction(work)();
  }

  currentVersion(): number {
    this.assertOpen();
    return this.migrations.currentVersion();
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.sqlite.close();
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`[${this.kind}] Database is already closed`);
    }
  }
}
