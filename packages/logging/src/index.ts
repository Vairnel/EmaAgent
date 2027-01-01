import { closeLog, initLog, writeLogLine } from './file-writer.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  readonly level: LogLevel;
  readonly module: string;
  readonly message: string;
  readonly error?: unknown;
  readonly data?: Record<string, unknown>;
}

export { closeLog, initLog };

/**
 * Formats a log entry as plain text and writes it verbatim to the active log file
 * (or stderr before initLog() is called). No redaction or byte truncation is performed.
 */
export function log(entry: LogEntry): void {
  const time = new Date().toISOString();
  const level = entry.level.toUpperCase();
  let line = `${time} [${level}] [${entry.module}] ${entry.message}`;

  if (entry.data !== undefined && Object.keys(entry.data).length > 0) {
    line += ` ${safeStringify(entry.data)}`;
  }
  if (entry.error !== undefined) {
    line += `\n${formatError(entry.error)}`;
  }

  writeLogLine(`${line}\n`);
}

function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, current: unknown) => {
      if (typeof current === 'bigint') {
        return current.toString();
      }
      if (current !== null && typeof current === 'object') {
        if (seen.has(current)) {
          return '[Circular]';
        }
        seen.add(current);
      }
      return current;
    });
  } catch (error) {
    return `[Unserializable data: ${String(error)}]`;
  }
}

function formatError(
  error: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): string {
  if (error === null || typeof error !== 'object') {
    return `Error: ${String(error)}`;
  }
  if (seen.has(error)) {
    return '[Circular Error]';
  }
  if (depth >= 6) {
    return '[Cause depth limit reached]';
  }

  seen.add(error);
  const record = error as Record<string, unknown>;
  const header = typeof record.stack === 'string' && record.stack.length > 0
    ? record.stack
    : `${typeof record.name === 'string' ? record.name : 'Error'}: ${typeof record.message === 'string' ? record.message : safeStringify(error)}`;

  const extras: string[] = [];
  if (record.code !== undefined) {
    extras.push(`code=${String(record.code)}`);
  }
  if (record.status !== undefined) {
    extras.push(`status=${String(record.status)}`);
  }

  let output = extras.length > 0 ? `${header} (${extras.join(', ')})` : header;
  if (record.cause !== undefined) {
    output += `\nCaused by: ${formatError(record.cause, depth + 1, seen)}`;
  }
  return output;
}
