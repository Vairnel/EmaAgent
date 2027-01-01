import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '@ema-agent/storage';
import { UsageRecorder } from '../src/record.js';
import type { UsageRecord } from '../src/types.js';

let database: Database;
let recorder: UsageRecorder;

beforeEach(() => {
  database = new Database({ memory: true, kind: 'data' });
  database.migrate();
  recorder = new UsageRecorder(database);
});

afterEach(() => {
  vi.restoreAllMocks();
  database.close();
});

function createRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: 'call-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    providerId: 'provider-1',
    modelId: 'model-1',
    capability: 'llm',
    status: 'completed',
    inputTokens: 10,
    outputTokens: 5,
    cacheReadInputTokens: 4,
    cacheWriteInputTokens: null,
    quantity: null,
    unit: null,
    durationMs: 50,
    errorCode: null,
    createdAt: 1_000,
    ...overrides,
  };
}

describe('UsageRecorder', () => {
  it('persists business fields to SQLite and reads back identical records', () => {
    const input = createRecord();
    recorder.record(input);
    expect(recorder.forTurn('turn-1')).toEqual([input]);
    expect(database.sqlite.prepare('SELECT * FROM usage_records').get()).toMatchObject({
      id: input.id,
      session_id: input.sessionId,
      turn_id: input.turnId,
      input_tokens: 10,
      cache_read_input_tokens: 4,
      duration_ms: 50,
      created_at: 1_000,
    });
  });

  it.each(['failed', 'cancelled'] as const)('persists %s calls with partial usage and null unknowns', (status) => {
    const input = createRecord({ status, outputTokens: null, errorCode: 'provider/failed' });
    recorder.record(input);
    expect(recorder.forTurn('turn-1')).toEqual([input]);
  });

  it('persists background calls without session/turn and audio duration in seconds', () => {
    const input = createRecord({
      sessionId: null,
      turnId: null,
      capability: 'tts',
      inputTokens: null,
      outputTokens: null,
      cacheReadInputTokens: null,
      quantity: 3.5,
      unit: 'second',
    });
    recorder.record(input);
    expect(recorder.list({ capability: 'tts' }).items).toEqual([input]);
    expect(recorder.forTurn('turn-1')).toEqual([]);
  });

  it('paginates by (createdAt, id) descending and filters by session and capability', () => {
    const a = createRecord({ id: 'a' });
    const b = createRecord({ id: 'b' });
    recorder.record(a);
    recorder.record(b);
    recorder.record(createRecord({ id: 'vision', capability: 'vision' }));
    recorder.record(createRecord({ id: 'background', sessionId: null, turnId: null }));

    const first = recorder.list({ sessionId: 'session-1', capability: 'llm', limit: 1 });
    expect(first.items).toEqual([b]);
    expect(first.nextCursor).toEqual({ createdAt: 1_000, id: 'b' });

    const second = recorder.list({
      sessionId: 'session-1',
      capability: 'llm',
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second).toEqual({ items: [a], nextCursor: null });
    expect(recorder.forTurn('turn-1').map((item) => item.id)).toEqual(['a', 'b', 'vision']);
  });

  it('logs a warning on duplicate ID without overwriting or throwing', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const input = createRecord();
    recorder.record(input);
    expect(() => recorder.record({ ...input, outputTokens: 999 })).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    expect(recorder.forTurn('turn-1')).toEqual([input]);
  });

  it('logs a warning when SQLite CHECK constraints reject an invalid record', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(() => recorder.record(createRecord({ outputTokens: -1 }))).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    expect(recorder.list({}).items).toEqual([]);
  });

  it('propagates read errors instead of returning an empty list', () => {
    vi.spyOn(database.sqlite, 'prepare').mockImplementation(() => {
      throw new Error('database unavailable');
    });
    expect(() => recorder.list({})).toThrow('database unavailable');
    expect(() => recorder.forTurn('turn-1')).toThrow('database unavailable');
  });
});
