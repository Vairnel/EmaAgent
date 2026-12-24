import BetterSqlite3 from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Database } from './database.js';

const BACKUP_COPIES_TO_KEEP = 3;

export type BackupDatabaseKind = 'profile' | 'data';

/** Options for creating a single-file backup before upgrading a file-backed database. */
export interface PreMigrationBackupOptions {
  readonly directory: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly onWarn?: (event: string, error: unknown) => void;
}

function buildBackupFileName(
  kind: BackupDatabaseKind,
  fromVersion: number,
  toVersion: number,
  timestamp: string,
  id: string,
): string {
  return `${kind}.v${fromVersion}-to-v${toVersion}.${timestamp}.${id}.db`;
}

function parseBackupFileName(
  filename: string,
  kind: BackupDatabaseKind,
): { timestamp: string; temporary: boolean } | undefined {
  const completeName = filename.replace(/\.tmp(?:-wal|-shm)?$/u, '');
  const [fileKind, versionRange, timestamp, id] = completeName.split('.');
  if (fileKind !== kind || !versionRange || !timestamp || !id) return undefined;

  const versions = /^v(\d+)-to-v(\d+)$/u.exec(versionRange);
  if (!versions || !/^\d{8}T\d{9}Z$/u.test(timestamp) || !/^[a-f0-9-]{36}$/u.test(id)) {
    return undefined;
  }
  // Verify the reconstructed name exactly so user-placed files in the directory are never pruned.
  const expectedName = buildBackupFileName(kind, Number(versions[1]), Number(versions[2]), timestamp, id);
  if (completeName !== expectedName) return undefined;
  return { timestamp, temporary: completeName !== filename };
}

/**
 * Copies the committed database state into a single self-contained backup file before applying migrations.
 * Writes to a temporary file first and renames atomically so an interrupted backup never leaves a half-written copy.
 * Callers must abort startup if this throws rather than proceeding to migrate() without a backup.
 */
export async function createPreMigrationBackup(
  db: Database,
  options: PreMigrationBackupOptions,
): Promise<string> {
  if (db.isClosed()) {
    throw new Error(`[${db.kind}] Cannot back up a closed database`);
  }
  if (db.sqlite.memory) {
    throw new Error(`[${db.kind}] Cannot create a pre-migration backup for an in-memory database`);
  }
  if (db.kind === 'narrative') {
    throw new Error('[narrative] Bundled narrative databases do not use pre-migration backups');
  }

  const kind: BackupDatabaseKind = db.kind;
  const timestamp = new Date().toISOString().replace(/[-:.]/gu, '');
  const filename = buildBackupFileName(kind, options.fromVersion, options.toVersion, timestamp, randomUUID());
  const destination = path.join(options.directory, filename);
  const temporaryPath = `${destination}.tmp`;
  let ownsTemporaryFile = false;

  try {
    await fs.mkdir(options.directory, { recursive: true });
    const fileHandle = await fs.open(temporaryPath, 'wx', 0o600);
    ownsTemporaryFile = true;
    await fileHandle.close();

    // SQLite online backup captures committed WAL pages without rewriting tables or rowids.
    await db.sqlite.backup(temporaryPath);
    const copy = new BetterSqlite3(temporaryPath, { fileMustExist: true });
    try {
      // Switch the backup copy to DELETE journal mode so it stays a standalone single file without -wal/-shm sidecars.
      copy.pragma('journal_mode = DELETE');
    } finally {
      copy.close();
    }
    await fs.rename(temporaryPath, destination);
    return destination;
  } catch (error) {
    if (ownsTemporaryFile) {
      for (const tempFile of [temporaryPath, `${temporaryPath}-wal`, `${temporaryPath}-shm`]) {
        await fs.rm(tempFile, { force: true }).catch((cleanupError: unknown) => {
          options.onWarn?.('storage.backup_temp_cleanup_failed', cleanupError);
        });
      }
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`[${kind}] Failed to create pre-migration backup at ${destination}: ${reason}`, {
      cause: error,
    });
  }
}

/**
 * Deletes older backups beyond BACKUP_COPIES_TO_KEEP and leftover temporary files.
 * Call only AFTER db.migrate() succeeds so a failed upgrade never deletes the backup created before it.
 */
export async function prunePreMigrationBackups(
  directory: string,
  kind: BackupDatabaseKind,
  onWarn?: (event: string, error: unknown) => void,
): Promise<void> {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const completedCopies: Array<{ name: string; timestamp: string }> = [];
    const temporaryFiles: string[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const parsed = parseBackupFileName(entry.name, kind);
      if (!parsed) continue;
      if (parsed.temporary) {
        temporaryFiles.push(entry.name);
      } else {
        completedCopies.push({ name: entry.name, timestamp: parsed.timestamp });
      }
    }

    completedCopies.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.name.localeCompare(a.name));
    const expiredFiles = completedCopies.slice(BACKUP_COPIES_TO_KEEP).map((copy) => copy.name);
    for (const filename of [...expiredFiles, ...temporaryFiles]) {
      await fs.unlink(path.join(directory, filename));
    }
  } catch (error) {
    // Migrations have already committed; pruning failure must not report a succeeded upgrade as failed.
    onWarn?.('storage.backup_prune_failed', error);
  }
}
