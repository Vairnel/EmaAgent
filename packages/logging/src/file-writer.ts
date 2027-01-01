import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, type WriteStream } from 'node:fs';
import path from 'node:path';

const LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const LOG_FILENAME_PATTERN = /^ema-\d+-\d+(?:-\d+)?\.log$/;

let activeStream: WriteStream | undefined;
let streamFailed = false;

/**
 * Creates logDir if missing, removes ema-*.log files older than 14 days, and opens one append stream
 * for the lifetime of this process. Calling initLog() while already active throws an error.
 */
export function initLog(logDir: string): void {
  if (activeStream) {
    throw new Error('Log is already initialized.');
  }

  const resolvedDir = path.resolve(logDir);
  mkdirSync(resolvedDir, { recursive: true });
  cleanupExpiredLogs(resolvedDir);

  const filePath = path.join(resolvedDir, `ema-${Date.now()}-${process.pid}.log`);
  const stream = createWriteStream(filePath, { flags: 'a', encoding: 'utf8' });
  streamFailed = false;
  stream.on('error', (error) => {
    streamFailed = true;
    writeToStderr(`[logging] Failed to write log file ${filePath}: ${String(error)}\n`);
  });
  activeStream = stream;
}

/** Appends a formatted plain-text log line to the active file stream, or stderr before initLog(). */
export function writeLogLine(line: string): void {
  if (activeStream && !activeStream.destroyed && !activeStream.writableEnded) {
    activeStream.write(line, 'utf8');
    return;
  }
  writeToStderr(line);
}

/**
 * Ends the active log stream and waits up to timeoutMs for the file handle to close.
 * Resolves true when closed cleanly (or when uninitialized), false on stream error or timeout.
 */
export function closeLog(timeoutMs = 2_000): Promise<boolean> {
  const stream = activeStream;
  const failedBeforeClose = streamFailed;
  activeStream = undefined;
  streamFailed = false;

  if (!stream) {
    return Promise.resolve(true);
  }
  if (stream.closed) {
    return Promise.resolve(!failedBeforeClose);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (success: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(success);
    };

    const timer = setTimeout(() => {
      stream.destroy();
      finish(false);
    }, timeoutMs);

    stream.once('close', () => {
      finish(!streamFailed && !failedBeforeClose);
    });
    stream.once('error', () => {
      streamFailed = true;
    });

    if (!stream.writableEnded && !stream.destroyed) {
      stream.end();
    }
  });
}

function cleanupExpiredLogs(logDir: string): void {
  const expiredBeforeMs = Date.now() - LOG_RETENTION_MS;
  let entries: string[];
  try {
    entries = readdirSync(logDir);
  } catch {
    return;
  }

  for (const name of entries) {
    if (!LOG_FILENAME_PATTERN.test(name)) continue;
    const filePath = path.join(logDir, name);
    try {
      const metadata = statSync(filePath);
      if (metadata.isFile() && metadata.mtimeMs < expiredBeforeMs) {
        unlinkSync(filePath);
      }
    } catch {
      // Skip files that disappeared or cannot be deleted so startup is never blocked by old logs.
    }
  }
}

function writeToStderr(line: string): void {
  if (process.stderr.destroyed) return;
  try {
    process.stderr.write(line, 'utf8');
  } catch {
    // Ignore stderr write failures so logging never crashes the caller.
  }
}
