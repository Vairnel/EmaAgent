import { Database, LLMModelsRepo } from '@ema-agent/storage';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearDevModelsCache,
  LLMProviderService,
  MODELS_DEV_API_URL,
} from '../src/index.js';

const openDatabases: Database[] = [];
const tempDirs: string[] = [];

function createTestDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

async function createTempDevModelsPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ema-providers-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'models-dev.json');
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearDevModelsCache();
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('LLMProviderService Scheme A model persistence and models.dev enrichment', () => {
  it('keeps disabled remote models in memory only, persists enabled/manual models, and preserves user edits', async () => {
    const db = createTestDb();
    const modelsRepo = new LLMModelsRepo(db);
    const devModelsPath = await createTempDevModelsPath();

    const devModelsPayload = {
      deepseek: {
        models: {
          'deepseek-chat': {
            id: 'deepseek-chat',
            name: 'DeepSeek V3',
            tool_call: true,
            reasoning: false,
            temperature: true,
            limit: { context: 128_000, output: 8_192 },
            modalities: { input: ['text'], output: ['text'] },
          },
          'deepseek-reasoner': {
            id: 'deepseek-reasoner',
            name: 'DeepSeek R1',
            tool_call: true,
            reasoning: true,
            temperature: false,
            limit: { context: 64_000, output: 16_384 },
            modalities: { input: ['text', 'image', 'audio', 'video'], output: ['text'] },
          },
        },
      },
    };

    let devModelsFetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === MODELS_DEV_API_URL) {
        devModelsFetchCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return jsonResponse(devModelsPayload);
      }
      if (url === 'https://api.deepseek.com/v1/models') {
        return jsonResponse({
          data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'deepseek-unlisted' }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const service = new LLMProviderService(db, { devModelsFilePath: devModelsPath });
    service.init();
    service.update('deepseek', { auth: { type: 'api_key', apiKey: 'sk-ds' } });

    // 1. Concurrent fetchDevModels() calls share one network fetch (backend single-flight).
    await Promise.all([
      service.fetchDevModels(),
      service.fetchDevModels(),
      service.fetchDevModels(),
    ]);
    expect(devModelsFetchCount).toBe(1);
    await expect(fs.access(devModelsPath)).resolves.toBeUndefined();

    // 2. fetchRemoteModels enriches discovered IDs from models.dev but does NOT write disabled rows to SQLite.
    const discovered = await service.fetchRemoteModels('deepseek');
    expect(discovered).toHaveLength(3);
    expect(modelsRepo.listByProvider('deepseek')).toEqual([]);

    // Cannot manually create a model whose ID is already visible in memory (even as a disabled remote model).
    expect(() =>
      service.createModel('deepseek', {
        id: 'deepseek-chat',
        contextWindow: 64_000,
      }),
    ).toThrow(expect.objectContaining({ code: 'provider/already_exists' }));

    const reasoner = discovered.find((model) => model.id === 'deepseek-reasoner');
    expect(reasoner).toEqual({
      id: 'deepseek-reasoner',
      name: 'DeepSeek R1',
      source: 'remote',
      enabled: false,
      contextWindow: 64_000,
      maxOutput: 16_384,
      supportsTools: true,
      supportsImage: true,
      supportsAudio: true,
      supportsVideo: true,
      supportsThinking: true,
      supportsTemperature: false,
    });

    // 3. Enabling a remote model persists it to SQLite; disabling deletes it from SQLite but keeps it in memory.
    service.setModelEnabled('deepseek', 'deepseek-reasoner', true);
    expect(modelsRepo.get('deepseek', 'deepseek-reasoner')?.enabled).toBe(true);

    service.setModelEnabled('deepseek', 'deepseek-reasoner', false);
    expect(modelsRepo.get('deepseek', 'deepseek-reasoner')).toBeUndefined();
    expect(service.listModels('deepseek').find((model) => model.id === 'deepseek-reasoner')?.enabled).toBe(false);

    // 4. Re-enable deepseek-reasoner, edit deepseek-chat (promoting it to 'manual'), and add a disabled manual model.
    service.setModelEnabled('deepseek', 'deepseek-reasoner', true);
    const edited = service.updateModel('deepseek', 'deepseek-chat', {
      name: 'My Custom DeepSeek',
      contextWindow: 256_000,
      enabled: true,
    });
    expect(edited.source).toBe('manual');

    service.createModel('deepseek', {
      id: 'manual-only',
      contextWindow: 32_000,
      enabled: false,
    });

    // Turning a manual model off keeps it persisted so hand-entered settings are not lost.
    service.setModelEnabled('deepseek', 'manual-only', false);
    expect(modelsRepo.get('deepseek', 'manual-only')?.enabled).toBe(false);

    // 5. Subsequent remote refresh does not overwrite the edited manual model.
    await service.fetchRemoteModels('deepseek');
    const chatAfterRefresh = service.listModels('deepseek').find((model) => model.id === 'deepseek-chat');
    expect(chatAfterRefresh?.source).toBe('manual');
    expect(chatAfterRefresh?.name).toBe('My Custom DeepSeek');
    expect(chatAfterRefresh?.contextWindow).toBe(256_000);

    // 6. Fresh service restart loads only persisted models (manual + enabled remote), dropping disabled remote entries.
    clearDevModelsCache();
    const restarted = new LLMProviderService(db, { devModelsFilePath: devModelsPath });
    restarted.init();
    expect(restarted.listModels('deepseek').map((model) => model.id)).toEqual([
      'deepseek-chat',
      'deepseek-reasoner',
      'manual-only',
    ]);
  });

  it('parses Anthropic, Gemini (stripping models/ prefix), and Ollama /api/tags, and rejects malformed payloads', async () => {
    const db = createTestDb();
    const seenRequests: Array<{ url: string; headers: Headers }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      seenRequests.push({ url, headers: new Headers(init?.headers) });

      if (url === 'https://api.anthropic.com/v1/models') {
        return jsonResponse({
          data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }],
        });
      }
      if (url === 'https://generativelanguage.googleapis.com/v1beta/models') {
        return jsonResponse({
          models: [
            {
              name: 'models/gemini-3-pro',
              displayName: 'Gemini 3 Pro',
              inputTokenLimit: 1_000_000,
              outputTokenLimit: 65_536,
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/text-embedding-004',
              supportedGenerationMethods: ['embedContent'],
            },
          ],
        });
      }
      if (url === 'http://localhost:11434/api/tags') {
        return jsonResponse({
          models: [{ name: 'qwen3:14b' }],
        });
      }
      if (url === 'https://api.openai.com/v1/models') {
        return jsonResponse({ unexpected: true });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const service = new LLMProviderService(db);
    service.init();
    service.update('anthropic', { auth: { type: 'api_key', apiKey: 'sk-ant' } });
    service.update('gemini', { auth: { type: 'api_key', apiKey: 'gem-key' } });
    service.update('openai', { auth: { type: 'api_key', apiKey: 'sk-oa' } });

    const anthropicModels = await service.fetchRemoteModels('anthropic');
    expect(anthropicModels[0]).toMatchObject({ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' });
    const antReq = seenRequests.find((entry) => entry.url.includes('anthropic'));
    expect(antReq?.headers.get('x-api-key')).toBe('sk-ant');
    expect(antReq?.headers.get('anthropic-version')).toBe('2026-10-21');

    const geminiModels = await service.fetchRemoteModels('gemini');
    expect(geminiModels).toHaveLength(1);
    expect(geminiModels[0]).toMatchObject({
      id: 'gemini-3-pro',
      name: 'Gemini 3 Pro',
      contextWindow: 1_000_000,
      maxOutput: 65_536,
    });
    const gemReq = seenRequests.find((entry) => entry.url.includes('googleapis'));
    expect(gemReq?.headers.get('x-goog-api-key')).toBe('gem-key');

    const ollamaModels = await service.fetchRemoteModels('ollama');
    expect(ollamaModels.map((model) => model.id)).toEqual(['qwen3:14b']);

    await expect(service.fetchRemoteModels('openai')).rejects.toThrow(
      expect.objectContaining({ code: 'provider/remote_fetch_failed' }),
    );
  });
});
