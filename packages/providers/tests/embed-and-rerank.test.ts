import {
  Database,
  EmbedModelsRepo,
  EmbedProvidersRepo,
  RerankModelsRepo,
  RerankProvidersRepo,
} from '@ema-agent/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_EMBED_PROVIDERS,
  BUILTIN_RERANK_PROVIDERS,
  EmbedProviderService,
  RerankProviderService,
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

describe('EmbedProviderService and RerankProviderService', () => {
  it('lazily persists embed providers, validates live vector dimensions against model.dim, and enforces delete cascades', async () => {
    const db = createTestDb();
    const service = new EmbedProviderService(db);
    service.init();

    // Built-ins load in memory from code defaults without writing blank rows to SQLite.
    expect(service.list()).toHaveLength(BUILTIN_EMBED_PROVIDERS.length);
    expect(new EmbedProvidersRepo(db).listAll()).toEqual([]);

    // Ollama works without an API key and without any embed_providers row.
    service.createModel('ollama', { id: 'bge-m3', dim: 4 });
    expect(new EmbedProvidersRepo(db).listAll()).toEqual([]);
    expect(new EmbedModelsRepo(db).listByProvider('ollama')).toHaveLength(1);

    // Duplicate manual model ID is rejected.
    expect(() => service.createModel('ollama', { id: 'bge-m3', dim: 4 })).toThrow(
      expect.objectContaining({ code: 'provider/already_exists' }),
    );

    // Unsupported protocol switch on a single-protocol built-in is rejected; Gemini supports both gemini and openai.
    expect(() =>
      service.update('openai', {
        protocol: { type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', apiVersion: 'v1beta' },
      }),
    ).toThrow(expect.objectContaining({ code: 'provider/protocol_unsupported' }));

    service.update('gemini', {
      auth: { type: 'api_key', apiKey: 'gem-key' },
      protocol: { type: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    });
    expect(new EmbedProvidersRepo(db).listAll().map((row) => row.providerId)).toEqual(['gemini']);

    // validate() checks actual returned dim against configured model.dim.
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ data: [{ index: 0, embedding: [3, 4, 0, 0] }] }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] }));

    const matched = await service.validate('ollama', 'bge-m3');
    expect(matched).toMatchObject({ ok: true, actualDim: 4 });

    const mismatched = await service.validate('ollama', 'bge-m3');
    expect(mismatched.ok).toBe(false);
    expect(mismatched.actualDim).toBe(2);
    expect(mismatched.error).toContain('expected configured dim 4');

    // Restart preserves Ollama model and Gemini protocol override.
    const restarted = new EmbedProviderService(db);
    restarted.init();
    expect(restarted.get('gemini').protocol.type).toBe('openai');
    expect(restarted.listModels('ollama').map((model) => model.id)).toEqual(['bge-m3']);

    // Custom provider creation + explicit cascade delete; built-ins stay protected.
    expect(() => restarted.delete('openai')).toThrow(
      expect.objectContaining({ code: 'provider/builtin_protected' }),
    );
    restarted.create({
      id: 'local-tei',
      name: 'Local TEI',
      auth: { type: 'none' },
      protocol: { type: 'openai', baseUrl: 'http://localhost:8081/v1' },
    });
    restarted.createModel('local-tei', { id: 'bge-small', dim: 384 });
    restarted.delete('local-tei');
    expect(new EmbedProvidersRepo(db).get('local-tei')).toBeUndefined();
    expect(new EmbedModelsRepo(db).listByProvider('local-tei')).toEqual([]);
  });

  it('lazily persists rerank providers, runs live ping validation, and exposes createRerank with headers/extraBody', async () => {
    const db = createTestDb();
    const service = new RerankProviderService(db);
    service.init();

    expect(service.list()).toHaveLength(BUILTIN_RERANK_PROVIDERS.length);
    expect(new RerankProvidersRepo(db).listAll()).toEqual([]);

    // Missing API key fails validate cleanly without throwing.
    const missingKey = await service.validate('siliconflow', 'BAAI/bge-reranker-v2-m3');
    expect(missingKey.ok).toBe(false);
    expect(missingKey.error).toContain('missing an API key');

    service.update('siliconflow', {
      auth: { type: 'api_key', apiKey: 'sk-sf' },
      headers: { 'X-App': 'ema' },
      extraBody: { return_documents: false },
    });
    service.createModel('siliconflow', { id: 'BAAI/bge-reranker-v2-m3', name: 'BGE Reranker v2 M3' });

    const seen: Array<{ url: string; headers: Headers; body: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return jsonResponse({
        results: [{ index: 0, relevance_score: 0.91 }],
        usage: { total_tokens: 12 },
      });
    });

    const okResult = await service.validate('siliconflow', 'BAAI/bge-reranker-v2-m3');
    expect(okResult.ok).toBe(true);
    expect(seen[0]?.url).toBe('https://api.siliconflow.cn/v1/rerank');
    expect(seen[0]?.headers.get('Authorization')).toBe('Bearer sk-sf');
    expect(seen[0]?.headers.get('X-App')).toBe('ema');
    expect(seen[0]?.body).toEqual({
      model: 'BAAI/bge-reranker-v2-m3',
      query: 'ping',
      documents: ['a', 'b'],
      top_n: 1,
      return_documents: false,
    });

    // Restart preserves edited built-in + custom provider cascade delete.
    const restarted = new RerankProviderService(db);
    restarted.init();
    expect(restarted.get('siliconflow').auth).toEqual({ type: 'api_key', apiKey: 'sk-sf' });
    expect(restarted.listModels('siliconflow')).toHaveLength(1);

    restarted.create({
      id: 'local-rerank',
      name: 'Local Reranker',
      auth: { type: 'none' },
      baseUrl: 'http://localhost:8082/v1',
    });
    restarted.createModel('local-rerank', { id: 'bge-reranker' });
    restarted.delete('local-rerank');
    expect(new RerankProvidersRepo(db).get('local-rerank')).toBeUndefined();
    expect(new RerankModelsRepo(db).listByProvider('local-rerank')).toEqual([]);
  });
});
