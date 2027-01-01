import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeLog, initLog, log } from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ema-log-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeLog();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('logging', () => {
  it('writes plain text to stderr before initLog is called, without redacting values', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    log({
      level: 'warn',
      module: 'skills',
      message: 'Failed to parse SKILL.md',
      data: { skillPath: '/skills/demo/SKILL.md', apiKey: 'sk-test-1234567890' },
    });

    expect(write).toHaveBeenCalledOnce();
    const line = String(write.mock.calls[0]?.[0]);
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T.* \[WARN\] \[skills\] Failed to parse SKILL\.md /);
    expect(line).toContain('"skillPath":"/skills/demo/SKILL.md"');
    expect(line).toContain('"apiKey":"sk-test-1234567890"');
    expect(line.endsWith('\n')).toBe(true);
  });

  it('omits empty data objects and formats error details with cause chains', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const rootCause = new Error('disk read failed');
    const error = Object.assign(new Error('invalid frontmatter', { cause: rootCause }), {
      code: 'EINVAL',
      status: 400,
    });

    log({
      level: 'error',
      module: 'settings',
      message: 'Load failed',
      error,
      data: {},
    });

    const line = String(write.mock.calls[0]?.[0]);
    expect(line).not.toContain('{}');
    expect(line).toContain('invalid frontmatter');
    expect(line).toContain('code=EINVAL');
    expect(line).toContain('status=400');
    expect(line).toContain('Caused by:');
    expect(line).toContain('disk read failed');
  });

  it('handles circular references in data without throwing', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const payload: Record<string, unknown> = { ok: true };
    payload.self = payload;

    expect(() => log({
      level: 'info',
      module: 'test',
      message: 'Circular payload',
      data: payload,
    })).not.toThrow();

    const line = String(write.mock.calls[0]?.[0]);
    expect(line).toContain('"[Circular]"');
  });

  it('writes logs to one file per process, cleans expired logs on init, and flushes on closeLog', async () => {
    const dir = createTempDir();
    const expiredPath = path.join(dir, 'ema-1000-1234.log');
    writeFileSync(expiredPath, 'old log\n', 'utf8');
    const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    utimesSync(expiredPath, twentyDaysAgo, twentyDaysAgo);

    const recentPath = path.join(dir, 'ema-2000-1234.log');
    writeFileSync(recentPath, 'recent log\n', 'utf8');

    initLog(dir);
    expect(() => initLog(dir)).toThrow('Log is already initialized.');

    log({
      level: 'info',
      module: 'server',
      message: 'Started',
      data: { port: 3000 },
    });

    const closed = await closeLog();
    expect(closed).toBe(true);

    const files = readdirSync(dir);
    expect(files).not.toContain('ema-1000-1234.log');
    expect(files).toContain('ema-2000-1234.log');

    const currentFile = files.find((name) => name !== 'ema-2000-1234.log');
    expect(currentFile).toMatch(/^ema-\d+-\d+\.log$/);

    const content = readFileSync(path.join(dir, currentFile!), 'utf8');
    expect(content).toContain('[INFO] [server] Started {"port":3000}');
  });
});
