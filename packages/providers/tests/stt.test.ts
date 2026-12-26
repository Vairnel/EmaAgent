import {
  Database,
  STTModelsRepo,
  STTProvidersRepo,
} from '@ema-agent/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_STT_PROVIDERS,
  STTProviderService,
} from '../src/index.js';

const openDatabases: Database[] = [];

function createTestDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
});

describe('STTProviderService', () => {
  it('lazily persists built-ins, runs WAV probe validation with modelId, and handles custom local STT providers', async () => {
    const db = createTestDb();
    const service = new STTProviderService(db);
    service.init();

    // Built-ins (openai, siliconflow, groq) hydrate from code defaults without writing SQLite rows.
    expect(service.list().map((provider) => provider.id)).toEqual(['groq', 'openai', 'siliconflow']);
    expect(service.list()).toHaveLength(BUILTIN_STT_PROVIDERS.length);
    expect(new STTProvidersRepo(db).listAll()).toEqual([]);

    // Missing API key fails validate cleanly without throwing.
    const missingKey = await service.validate('groq', 'whisper-large-v3-turbo');
    expect(missingKey.ok).toBe(false);
    expect(missingKey.error).toContain('missing an API key');

    service.update('groq', {
      auth: { type: 'api_key', apiKey: 'gsk-live' },
      headers: { 'X-App': 'ema' },
      extraBody: { temperature: 0 },
    });
    service.createModel('groq', { id: 'whisper-large-v3-turbo', name: 'Whisper Turbo' });
    expect(new STTProvidersRepo(db).listAll().map((row) => row.providerId)).toEqual(['groq']);

    // Duplicate manual model ID is rejected.
    expect(() => service.createModel('groq', { id: 'whisper-large-v3-turbo' })).toThrow(
      expect.objectContaining({ code: 'provider/already_exists' }),
    );

    const seen: Array<{ url: string; headers: Headers; form: FormData }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        form: init?.body as FormData,
      });
      return jsonResponse({ text: '' });
    });

    const okResult = await service.validate('groq', 'whisper-large-v3-turbo');
    expect(okResult.ok).toBe(true);
    expect(seen[0]?.url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(seen[0]?.headers.get('Authorization')).toBe('Bearer gsk-live');
    expect(seen[0]?.headers.get('X-App')).toBe('ema');

    const probeForm = seen[0]!.form;
    const probeFile = probeForm.get('file') as File;
    expect(probeFile.name).toBe('probe.wav');
    expect(probeFile.type).toBe('audio/wav');
    // 44-byte RIFF/WAVE header + 0.5s 16 kHz mono 16-bit PCM (16,000 bytes).
    expect(probeFile.size).toBe(16_044);
    const probeHeader = Buffer.from(await probeFile.arrayBuffer()).subarray(0, 12).toString('ascii');
    expect(probeHeader.slice(0, 4)).toBe('RIFF');
    expect(probeHeader.slice(8, 12)).toBe('WAVE');
    expect(probeForm.get('model')).toBe('whisper-large-v3-turbo');
    expect(probeForm.get('temperature')).toBe('0');

    // Restart preserves edited built-in and models.
    const restarted = new STTProviderService(db);
    restarted.init();
    expect(restarted.get('groq').auth).toEqual({ type: 'api_key', apiKey: 'gsk-live' });
    expect(restarted.listModels('groq').map((model) => model.id)).toEqual(['whisper-large-v3-turbo']);

    // Built-ins cannot be deleted; custom local whisper.cpp works with auth: none and cascade deletes.
    expect(() => restarted.delete('openai')).toThrow(
      expect.objectContaining({ code: 'provider/builtin_protected' }),
    );
    restarted.create({
      id: 'local-whisper',
      name: 'Local Whisper',
      auth: { type: 'none' },
      baseUrl: 'http://127.0.0.1:8080/v1',
    });
    restarted.createModel('local-whisper', { id: 'whisper-base' });
    const localOk = await restarted.validate('local-whisper', 'whisper-base');
    expect(localOk.ok).toBe(true);
    expect(seen[1]?.headers.get('Authorization')).toBeNull();

    restarted.delete('local-whisper');
    expect(new STTProvidersRepo(db).get('local-whisper')).toBeUndefined();
    expect(new STTModelsRepo(db).listByProvider('local-whisper')).toEqual([]);
  });
});
