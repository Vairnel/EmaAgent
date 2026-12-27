import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Database,
  TTSModelsRepo,
  TTSProvidersRepo,
  TTSVoicesRepo,
} from '@ema-agent/storage';
import { packPCMWav, type TTSLocalVoice } from '@ema-agent/tts';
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

function createTempLocalVoice(): TTSLocalVoice {
  const dir = mkdtempSync(join(tmpdir(), 'ema-providers-tts-'));
  tempDirs.push(dir);
  const audioPath = join(dir, 'sample.wav');
  writeFileSync(audioPath, packPCMWav([new Uint8Array(64)], { sampleRate: 24_000, channelCount: 1 }));
  return {
    kind: 'local',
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
  it('hydrates only the 3 built-in TTS providers lazily, serializes cleanly to JSON, validates models, and persists overrides', async () => {
    const db = createTestDb();
    const localVoice = createTempLocalVoice();
    const service = new TTSProviderService(db);
    service.init();

    // Built-ins hydrate from code defaults without writing blank rows to SQLite; JSON serialization drops backend hooks.
    expect(service.list().map((provider) => provider.id)).toEqual(['dashscope', 'gpt-sovits', 'siliconflow']);
    expect(service.list()).toHaveLength(BUILTIN_TTS_PROVIDERS.length);
    const serialized = JSON.parse(JSON.stringify(service.list())) as Array<Record<string, unknown>>;
    for (const provider of serialized) {
      expect(provider).not.toHaveProperty('uploadVoice');
      expect(provider).not.toHaveProperty('deleteVoice');
    }
    expect(new TTSProvidersRepo(db).listAll()).toEqual([]);

    // Missing API key fails validate cleanly without throwing.
    const missingKey = await service.validate('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', localVoice);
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

    const localOk = await service.validate('gpt-sovits', 'local', localVoice);
    expect(localOk.ok).toBe(true);
    expect(fetchedUrls[0]).toBe('http://127.0.0.1:9880/tts');

    // SiliconFlow edit persists lazily and preserves uploadVoice/deleteVoice hooks; validating with TTSLocalVoice
    // runs provider.uploadVoice + synthesis, while validating with a TTSProviderVoice skips upload.
    service.update('siliconflow', {
      auth: { type: 'api_key', apiKey: 'sk-sf' },
      extraBody: { gain: 1 },
    });
    service.createModel('siliconflow', { id: 'FunAudioLLM/CosyVoice2-0.5B' });
    expect(new TTSProvidersRepo(db).listAll().map((row) => row.providerId)).toEqual(['siliconflow']);

    const fullProbe = await service.validate('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', localVoice);
    expect(fullProbe.ok).toBe(true);
    expect(fetchedUrls.slice(1, 3)).toEqual([
      'https://api.siliconflow.cn/v1/uploads/audio/voice',
      'https://api.siliconflow.cn/v1/audio/speech',
    ]);

    const cachedProbe = await service.validate('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', {
      kind: 'provider',
      id: 'speech:cached-voice',
      source: 'manual',
    });
    expect(cachedProbe.ok).toBe(true);
    expect(fetchedUrls[3]).toBe('https://api.siliconflow.cn/v1/audio/speech');

    // Restart preserves edited built-ins, models, and vendor voice callbacks.
    const restarted = new TTSProviderService(db);
    restarted.init();
    expect(restarted.get('siliconflow').auth).toEqual({ type: 'api_key', apiKey: 'sk-sf' });
    expect(restarted.get('siliconflow').protocol).toBe('siliconflow');
    expect(typeof restarted.get('siliconflow').uploadVoice).toBe('function');
    expect(typeof restarted.get('siliconflow').deleteVoice).toBe('function');
    expect(restarted.get('gpt-sovits').uploadVoice).toBeUndefined();
    expect(restarted.listModels('siliconflow').map((model) => model.id)).toEqual(['FunAudioLLM/CosyVoice2-0.5B']);
    expect(restarted.listModels('gpt-sovits').map((model) => model.id)).toEqual(['local']);
  });

  it('persists 1-to-1 cloud voices decoupled from local files, deduplicates uploads, retries voice_not_found once, and handles remote deletion', async () => {
    const db = createTestDb();
    const localVoice = createTempLocalVoice();
    const audio = {
      audioPath: localVoice.audioPath,
      promptText: localVoice.promptText,
      promptLanguage: localVoice.promptLanguage,
    };
    const service = new TTSProviderService(db);
    service.init();

    service.update('siliconflow', { auth: { type: 'api_key', apiKey: 'sk-1' } });
    service.update('dashscope', { auth: { type: 'api_key', apiKey: 'ds-1' } });
    service.createModel('siliconflow', { id: 'FunAudioLLM/CosyVoice2-0.5B' });

    // Local GPT-SoVITS assembles TTSLocalVoice directly without touching SQLite.
    const preparedLocal = await service.prepareVoice({
      characterName: 'ema',
      providerId: 'gpt-sovits',
      modelId: 'local',
      audio,
    });
    expect(preparedLocal).toEqual(localVoice);
    expect(new TTSVoicesRepo(db).listAll()).toEqual([]);

    // Concurrent prepareVoice calls share one single-flight upload.
    let uploadCalls = 0;
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/uploads/audio/voice')) {
        uploadCalls += 1;
        await uploadGate;
        return new Response(JSON.stringify({ uri: `speech:auto-${uploadCalls}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const firstPromise = service.prepareVoice({
      characterName: 'ema',
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      audio,
    });
    const secondPromise = service.prepareVoice({
      characterName: 'ema',
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      audio,
    });
    releaseUpload();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(uploadCalls).toBe(1);
    expect(first).toEqual({ kind: 'provider', id: 'speech:auto-1', source: 'auto' });
    expect(second).toEqual(first);

    expect(service.listVoices('ema')).toEqual([
      {
        characterName: 'ema',
        providerId: 'siliconflow',
        modelId: 'FunAudioLLM/CosyVoice2-0.5B',
        source: 'auto',
        voiceId: 'speech:auto-1',
      },
    ]);

    // Deleting a model or rotating an API key within the same account preserves the saved voice.
    service.deleteModel('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B');
    expect(new TTSVoicesRepo(db).listAll()).toHaveLength(1);
    service.update('siliconflow', { auth: { type: 'api_key', apiKey: 'sk-rotated-same-account' } });

    // Restart hydrates record.voices and serves the saved cloud voice even when local audio is omitted/deleted.
    const restarted = new TTSProviderService(db);
    restarted.init();
    const cachedWithoutLocalAudio = await restarted.prepareVoice({
      characterName: 'ema',
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
    });
    expect(uploadCalls).toBe(1);
    expect(cachedWithoutLocalAudio).toEqual({ kind: 'provider', id: 'speech:auto-1', source: 'auto' });

    // Manual cloud binding saves a single row per (character, provider, model) with no local audio required.
    restarted.setManualVoice('xiaoming', 'dashscope', 'cosyvoice-v2', 'longanyang');
    const manualPrepared = await restarted.prepareVoice({
      characterName: 'xiaoming',
      providerId: 'dashscope',
      modelId: 'cosyvoice-v2',
    });
    expect(manualPrepared).toEqual({ kind: 'provider', id: 'longanyang', source: 'manual' });

    // validate() with character target retries once on tts/voice_not_found for auto voice.
    const calls: string[] = [];
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (input) => {
        calls.push(`speech:${String(input)}`);
        return new Response(JSON.stringify({ message: 'Voice not found' }), { status: 404 });
      })
      .mockImplementationOnce(async (input) => {
        calls.push(`upload:${String(input)}`);
        return new Response(JSON.stringify({ uri: 'speech:auto-repaired' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
      .mockImplementationOnce(async (input) => {
        calls.push(`speech:${String(input)}`);
        return new Response(byteStream(new Uint8Array([1, 0, 2, 0])), { status: 200 });
      });

    const repaired = await restarted.validate('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', {
      characterName: 'ema',
      audio,
    });
    expect(repaired.ok).toBe(true);
    expect(calls).toEqual([
      'speech:https://api.siliconflow.cn/v1/audio/speech',
      'upload:https://api.siliconflow.cn/v1/uploads/audio/voice',
      'speech:https://api.siliconflow.cn/v1/audio/speech',
    ]);

    // refreshVoice uploads new voice first, persists it, and best-effort deletes the replaced remote ID.
    const deletedUris: string[] = [];
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () =>
        new Response(JSON.stringify({ uri: 'speech:auto-fresh' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        deletedUris.push((JSON.parse(String(init?.body)) as { uri: string }).uri);
        return new Response(null, { status: 200 });
      });

    const refreshed = await restarted.refreshVoice({
      characterName: 'ema',
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      audio,
    });
    expect(refreshed).toEqual({ kind: 'provider', id: 'speech:auto-fresh', source: 'auto' });
    expect(deletedUris).toEqual(['speech:auto-repaired']);

    // DashScope Qwen-TTS supports both voice enrollment and remote deletion; CosyVoice rejects remote deletion.
    const dashscopeBodies: unknown[] = [];
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (_input, init) => {
        dashscopeBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ output: { voice: 'qwen-voice-1' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
      .mockImplementationOnce(async (_input, init) => {
        dashscopeBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ request_id: 'r1' }), { status: 200 });
      });

    const qwenVoice = await restarted.prepareVoice({
      characterName: 'ema',
      providerId: 'dashscope',
      modelId: 'qwen3-tts-vc-realtime',
      audio,
    });
    expect(qwenVoice).toEqual({ kind: 'provider', id: 'qwen-voice-1', source: 'auto' });
    const qwenDelete = await restarted.deleteVoice({
      characterName: 'ema',
      providerId: 'dashscope',
      modelId: 'qwen3-tts-vc-realtime',
      deleteRemote: true,
    });
    expect(qwenDelete).toEqual({ deletedLocal: true, remoteStatus: 'deleted' });
    expect(dashscopeBodies).toEqual([
      expect.objectContaining({ model: 'qwen-voice-enrollment', input: expect.objectContaining({ action: 'create' }) }),
      { model: 'qwen-voice-enrollment', input: { action: 'delete', voice: 'qwen-voice-1' } },
    ]);

    // deleteVoice with deleteRemote: true tolerates already-deleted remote 404 and removes local row.
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not found', { status: 404 }));
    const deleteMissing = await restarted.deleteVoice({
      characterName: 'ema',
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      deleteRemote: true,
    });
    expect(deleteMissing).toEqual({ deletedLocal: true, remoteStatus: 'already_missing' });
    expect(restarted.listVoices('ema')).toEqual([]);

    // deleteVoice with deleteRemote: true on CosyVoice fails with provider/unsupported_operation without deleting local row.
    await expect(
      restarted.deleteVoice({
        characterName: 'xiaoming',
        providerId: 'dashscope',
        modelId: 'cosyvoice-v2',
        deleteRemote: true,
      }),
    ).rejects.toMatchObject({ code: 'provider/unsupported_operation' });
    expect(restarted.listVoices('xiaoming')).toHaveLength(1);

    // Cascade cleanup by character removes remaining rows cleanly.
    expect(restarted.deleteVoicesByCharacter('xiaoming')).toBe(1);
    expect(restarted.listVoices('xiaoming')).toEqual([]);
  });
});
