import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Database,
  TTSModelsRepo,
  TTSProvidersRepo,
} from '@ema-agent/storage';
import { packPCMWav, type TTSVoiceReference } from '@ema-agent/tts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_TTS_PROVIDERS,
  TTSProviderService,
} from '../src/index.js';

const openDatabases: Database[] = [];
const tempDirs: string[] = [];

function createTestDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

function createTempReference(): TTSVoiceReference {
  const dir = mkdtempSync(join(tmpdir(), 'ema-providers-tts-'));
  tempDirs.push(dir);
  const audioPath = join(dir, 'sample.wav');
  writeFileSync(audioPath, packPCMWav([new Uint8Array(64)], { sampleRate: 24_000, channelCount: 1 }));
  return {
    kind: 'reference',
    audioPath,
    promptText: 'Hello',
    promptLanguage: 'en',
  };
}

function byteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TTSProviderService', () => {
  it('hydrates only the 3 enumerated built-in TTS providers lazily, supports character-voice validation with modelId, and persists overrides', async () => {
    const db = createTestDb();
    const reference = createTempReference();
    const service = new TTSProviderService(db);
    service.init();

    // Built-ins hydrate from code defaults without writing blank rows to SQLite.
    expect(service.list().map((provider) => provider.id)).toEqual(['dashscope', 'gpt-sovits', 'siliconflow']);
    expect(service.list()).toHaveLength(BUILTIN_TTS_PROVIDERS.length);
    expect(new TTSProvidersRepo(db).listAll()).toEqual([]);

    // Missing API key fails validate cleanly without throwing.
    const missingKey = await service.validate('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', reference);
    expect(missingKey.ok).toBe(false);
    expect(missingKey.error).toContain('missing an API key');

    // Local GPT-SoVITS works without an API key and without any tts_providers row in SQLite.
    service.createModel('gpt-sovits', { id: 'local', name: 'Local Weights' });
    expect(new TTSProvidersRepo(db).listAll()).toEqual([]);
    expect(new TTSModelsRepo(db).listByProvider('gpt-sovits')).toHaveLength(1);

    // Duplicate manual model ID is rejected.
    expect(() => service.createModel('gpt-sovits', { id: 'local' })).toThrow(
      expect.objectContaining({ code: 'provider/already_exists' }),
    );

    const fetchedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (input) => {
        fetchedUrls.push(String(input));
        return new Response(
          byteStream(packPCMWav([new Uint8Array([1, 0, 2, 0])], { sampleRate: 32_000, channelCount: 1 })),
          { status: 200 },
        );
      })
      .mockImplementationOnce(async (input) => {
        fetchedUrls.push(String(input));
        return new Response(JSON.stringify({ uri: 'speech:registered-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
      .mockImplementationOnce(async (input) => {
        fetchedUrls.push(String(input));
        return new Response(byteStream(new Uint8Array([1, 0, 2, 0])), { status: 200 });
      })
      .mockImplementationOnce(async (input) => {
        fetchedUrls.push(String(input));
        return new Response(byteStream(new Uint8Array([3, 0, 4, 0])), { status: 200 });
      });

    const localOk = await service.validate('gpt-sovits', 'local', reference);
    expect(localOk.ok).toBe(true);
    expect(fetchedUrls[0]).toBe('http://127.0.0.1:9880/tts');

    // SiliconFlow edit persists lazily; validating with TTSVoiceReference runs upload + synthesis,
    // while validating with a cached TTSProviderVoice skips upload to avoid creating duplicate cloud voice slots.
    service.update('siliconflow', {
      auth: { type: 'api_key', apiKey: 'sk-sf' },
      extraBody: { gain: 1 },
    });
    service.createModel('siliconflow', { id: 'FunAudioLLM/CosyVoice2-0.5B' });
    expect(new TTSProvidersRepo(db).listAll().map((row) => row.providerId)).toEqual(['siliconflow']);

    const fullProbe = await service.validate('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', reference);
    expect(fullProbe.ok).toBe(true);
    expect(fetchedUrls.slice(1, 3)).toEqual([
      'https://api.siliconflow.cn/v1/uploads/audio/voice',
      'https://api.siliconflow.cn/v1/audio/speech',
    ]);

    const cachedProbe = await service.validate('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', {
      kind: 'provider',
      id: 'speech:cached-voice',
    });
    expect(cachedProbe.ok).toBe(true);
    expect(fetchedUrls[3]).toBe('https://api.siliconflow.cn/v1/audio/speech');

    // Restart preserves edited built-ins and models.
    const restarted = new TTSProviderService(db);
    restarted.init();
    expect(restarted.get('siliconflow').auth).toEqual({ type: 'api_key', apiKey: 'sk-sf' });
    expect(restarted.get('siliconflow').protocol).toBe('siliconflow');
    expect(restarted.listModels('siliconflow').map((model) => model.id)).toEqual(['FunAudioLLM/CosyVoice2-0.5B']);
    expect(restarted.listModels('gpt-sovits').map((model) => model.id)).toEqual(['local']);
  });
});
