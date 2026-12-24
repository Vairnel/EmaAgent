import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPreMigrationBackup,
  Database,
  LLMModelsRepo,
  LLMProvidersRepo,
  prunePreMigrationBackups,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ema-storage-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('storage engine and migrations', () => {
  it('validates DatabaseConfig, runs synchronous migrations, disables foreign keys, and rolls back transactions', async () => {
    expect(() => new Database({ kind: 'profile' })).toThrow('requires path');
    expect(() => new Database({ kind: 'profile', memory: true, path: 'x.db' })).toThrow('cannot specify path');
    expect(() => new Database({ kind: 'profile', memory: true, readonly: true })).toThrow('cannot be opened readonly');

    const db = new Database({ kind: 'profile', memory: true });
    try {
      expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(0);
      expect(db.currentVersion()).toBe(0);
      expect(db.pendingMigrations()).toEqual({ fromVersion: 0, toVersion: 1, count: 1 });

      // In-memory databases cannot create pre-migration file backups.
      await expect(
        createPreMigrationBackup(db, { directory: os.tmpdir(), fromVersion: 0, toVersion: 1 }),
      ).rejects.toThrow('in-memory database');

      db.migrate();
      expect(db.currentVersion()).toBe(1);
      expect(db.pendingMigrations()).toBeUndefined();

      const providers = new LLMProvidersRepo(db);
      const models = new LLMModelsRepo(db);

      // Multi-repo transaction rolls back every table if an error occurs mid-transaction.
      expect(() => {
        db.transaction(() => {
          providers.upsert({
            providerId: 'deepseek',
            protocol: 'completions',
            isActive: true,
            name: 'DeepSeek',
            icon: 'deepseek',
            devId: 'deepseek',
            authType: 'api_key',
            apiKey: 'sk-1',
            baseUrl: 'https://api.deepseek.com/v1',
            headersJson: null,
            extraBodyJson: null,
            protocolParamsJson: '{"maxTokensField":"max_tokens","includeStreamUsage":true}',
          });
          models.upsert({
            providerId: 'deepseek',
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            source: 'manual',
            enabled: true,
            contextWindow: 128_000,
            maxOutput: 8_192,
            supportsTools: true,
            supportsImage: false,
            supportsAudio: false,
            supportsVideo: false,
            supportsThinking: true,
            supportsTemperature: true,
          });
          throw new Error('simulated failure');
        });
      }).toThrow('simulated failure');

      expect(providers.listAll()).toEqual([]);
      expect(models.listAll()).toEqual([]);
    } finally {
      db.close();
    }

    expect(db.isClosed()).toBe(true);
    expect(() => db.currentVersion()).toThrow('already closed');
  });

  it('supports caller-orchestrated backup -> migrate -> prune, readonly open, and rejects invalid/duplicate/gapped/downgraded migrations', async () => {
    const rootDir = await makeTempDir();
    const migrationsRoot = path.join(rootDir, 'migrations');
    const profileMigrationsDir = path.join(migrationsRoot, 'profile');
    const backupDir = path.join(rootDir, 'backups');
    const dbPath = path.join(rootDir, 'profile.db');

    await fs.mkdir(profileMigrationsDir, { recursive: true });
    await fs.writeFile(
      path.join(profileMigrationsDir, '0001_init.sql'),
      'CREATE TABLE items (id TEXT PRIMARY KEY, label TEXT NOT NULL);',
      'utf8',
    );

    // 1. Fresh DB applies v1 directly; callers skip pre-migration backup when fromVersion is 0.
    const firstOpen = new Database({ kind: 'profile', path: dbPath, migrationsDir: migrationsRoot });
    expect(firstOpen.pendingMigrations()).toEqual({ fromVersion: 0, toVersion: 1, count: 1 });
    firstOpen.migrate();
    expect(firstOpen.currentVersion()).toBe(1);
    expect(firstOpen.pendingMigrations()).toBeUndefined();
    firstOpen.sqlite.prepare("INSERT INTO items (id, label) VALUES ('a', 'before upgrade')").run();
    firstOpen.close();
    await expect(fs.access(backupDir)).rejects.toThrow();

    // Place a custom user file in backupDir to prove pruning never deletes unrelated files.
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(backupDir, 'user-manual-copy.db'), 'keep', 'utf8');

    // 2. Simulate Server startup sequence across v2..v5: check pending -> backup -> migrate -> prune to 3 copies.
    for (let version = 2; version <= 5; version += 1) {
      const padded = String(version).padStart(4, '0');
      await fs.writeFile(
        path.join(profileMigrationsDir, `${padded}_step.sql`),
        `ALTER TABLE items ADD COLUMN col_${version} TEXT;`,
        'utf8',
      );
      const db = new Database({ kind: 'profile', path: dbPath, migrationsDir: migrationsRoot });
      try {
        const pending = db.pendingMigrations();
        expect(pending).toEqual({ fromVersion: version - 1, toVersion: version, count: 1 });
        await createPreMigrationBackup(db, {
          directory: backupDir,
          fromVersion: pending!.fromVersion,
          toVersion: pending!.toVersion,
        });
        db.migrate();
        await prunePreMigrationBackups(backupDir, 'profile');
        expect(db.currentVersion()).toBe(version);
      } finally {
        db.close();
      }
    }

    const backupEntries = (await fs.readdir(backupDir)).sort();
    const managedBackups = backupEntries.filter((name) => name.startsWith('profile.v'));
    expect(managedBackups).toHaveLength(3);
    expect(backupEntries).toContain('user-manual-copy.db');

    // Opening the DELETE-mode backup via Database(..., readonly: true) must succeed without triggering SQLITE_READONLY.
    const latestBackupPath = path.join(backupDir, managedBackups.at(-1)!);
    const readonlyDb = new Database({ kind: 'profile', path: latestBackupPath, readonly: true });
    try {
      expect(readonlyDb.sqlite.pragma('journal_mode', { simple: true })).toBe('delete');
      const row = readonlyDb.sqlite.prepare("SELECT label FROM items WHERE id = 'a'").get() as { label: string };
      expect(row.label).toBe('before upgrade');
    } finally {
      readonlyDb.close();
    }

    // 3. Failed migration rolls back SQL and keeps user_version unchanged.
    await fs.writeFile(
      path.join(profileMigrationsDir, '0006_broken.sql'),
      'CREATE TABLE temp_ok (id TEXT); THIS IS INVALID SQL;',
      'utf8',
    );
    const brokenOpen = new Database({ kind: 'profile', path: dbPath, migrationsDir: migrationsRoot });
    expect(() => brokenOpen.migrate()).toThrow();
    expect(brokenOpen.currentVersion()).toBe(5);
    const tempTable = brokenOpen.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'temp_ok'")
      .get();
    expect(tempTable).toBeUndefined();
    brokenOpen.close();

    // 4. Numbering gap (0006 removed, 0007 added) throws explicitly.
    await fs.unlink(path.join(profileMigrationsDir, '0006_broken.sql'));
    await fs.writeFile(path.join(profileMigrationsDir, '0007_gap.sql'), 'SELECT 1;', 'utf8');
    const gapOpen = new Database({ kind: 'profile', path: dbPath, migrationsDir: migrationsRoot });
    expect(() => gapOpen.migrate()).toThrow('Missing migration v6');
    gapOpen.close();
    await fs.unlink(path.join(profileMigrationsDir, '0007_gap.sql'));

    // 5. Duplicate version number (0005_step.sql and 5_duplicate.sql) throws explicitly.
    await fs.writeFile(path.join(profileMigrationsDir, '5_duplicate.sql'), 'SELECT 1;', 'utf8');
    const duplicateOpen = new Database({ kind: 'profile', path: dbPath, migrationsDir: migrationsRoot });
    expect(() => duplicateOpen.migrate()).toThrow('Duplicate migration v5');
    duplicateOpen.close();
    await fs.unlink(path.join(profileMigrationsDir, '5_duplicate.sql'));

    // 6. Malformed .sql filename without a numeric prefix throws explicitly.
    await fs.writeFile(path.join(profileMigrationsDir, 'notes.sql'), 'SELECT 1;', 'utf8');
    const invalidOpen = new Database({ kind: 'profile', path: dbPath, migrationsDir: migrationsRoot });
    expect(() => invalidOpen.migrate()).toThrow('Invalid migration filename');
    invalidOpen.close();
    await fs.unlink(path.join(profileMigrationsDir, 'notes.sql'));

    // 7. Downgrade (DB at v5, migrations dir only goes up to v1) throws explicitly.
    const olderMigrationsRoot = path.join(rootDir, 'older-migrations');
    await fs.mkdir(path.join(olderMigrationsRoot, 'profile'), { recursive: true });
    await fs.writeFile(path.join(olderMigrationsRoot, 'profile', '0001_init.sql'), 'SELECT 1;', 'utf8');
    const downgradeOpen = new Database({ kind: 'profile', path: dbPath, migrationsDir: olderMigrationsRoot });
    expect(() => downgradeOpen.migrate()).toThrow('newer than supported v1');
    downgradeOpen.close();
  });
});
