import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Database,
  EmbedModelsRepo,
  EmbedProvidersRepo,
  RerankModelsRepo,
  RerankProvidersRepo,
  STTModelsRepo,
  STTProvidersRepo,
} from '../src/index.js';

const openDatabases: Database[] = [];

function openProfileDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
});

describe('profile embed and rerank repositories', () => {
  it('persists embed providers/models with positive dim checks, explicit select, and preserved createdAt', () => {
    const db = openProfileDb();
    const providers = new EmbedProvidersRepo(db);
    const models = new EmbedModelsRepo(db);
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000);
    providers.upsert({
      providerId: 'gemini',
      protocol: 'gemini',
      name: 'Google Gemini',
      icon: 'gemini',
      authType: 'api_key',
      apiKey: 'gem-1',
      baseUrl: 'https://generativelanguage.googleapis.com',
      headersJson: null,
      extraBodyJson: null,
      protocolParamsJson: '{"apiVersion":"v1beta"}',
    });

    const loadedProvider = providers.get('gemini');
    expect(loadedProvider).toEqual({
      providerId: 'gemini',
      protocol: 'gemini',
      name: 'Google Gemini',
      icon: 'gemini',
      authType: 'api_key',
      apiKey: 'gem-1',
      baseUrl: 'https://generativelanguage.googleapis.com',
      headersJson: null,
      extraBodyJson: null,
      protocolParamsJson: '{"apiVersion":"v1beta"}',
    });
    expect(loadedProvider).not.toHaveProperty('createdAt');
    expect(loadedProvider).not.toHaveProperty('updatedAt');

    models.upsert({
      providerId: 'gemini',
      id: 'gemini-embedding-001',
      name: 'Gemini Embedding',
      enabled: true,
      dim: 768,
    });
    expect(models.get('gemini', 'gemini-embedding-001')).toEqual({
      providerId: 'gemini',
      id: 'gemini-embedding-001',
      name: 'Gemini Embedding',
      enabled: true,
      dim: 768,
    });

    nowSpy.mockReturnValue(2_500);
    models.upsert({
      providerId: 'gemini',
      id: 'gemini-embedding-001',
      name: 'Gemini Embedding Updated',
      enabled: false,
      dim: 1_536,
    });
    expect(models.get('gemini', 'gemini-embedding-001')?.dim).toBe(1_536);
    const auditRow = db.sqlite
      .prepare('SELECT created_at, updated_at FROM embed_models WHERE provider_id = ? AND id = ?')
      .get('gemini', 'gemini-embedding-001') as { created_at: number; updated_at: number };
    expect(auditRow).toEqual({ created_at: 1_000, updated_at: 2_500 });

    expect(() =>
      models.upsert({ providerId: 'gemini', id: 'bad', name: null, enabled: true, dim: 0 }),
    ).toThrow(/CHECK constraint failed/);
  });

  it('persists rerank providers/models cleanly without protocol or maxChunks columns', () => {
    const db = openProfileDb();
    const providers = new RerankProvidersRepo(db);
    const models = new RerankModelsRepo(db);

    providers.upsert({
      providerId: 'siliconflow',
      name: 'SiliconFlow',
      icon: 'siliconflow',
      authType: 'api_key',
      apiKey: 'sk-sf',
      baseUrl: 'https://api.siliconflow.cn/v1',
      headersJson: '{"X-App":"ema"}',
      extraBodyJson: null,
    });
    expect(providers.get('siliconflow')).toEqual({
      providerId: 'siliconflow',
      name: 'SiliconFlow',
      icon: 'siliconflow',
      authType: 'api_key',
      apiKey: 'sk-sf',
      baseUrl: 'https://api.siliconflow.cn/v1',
      headersJson: '{"X-App":"ema"}',
      extraBodyJson: null,
    });

    models.upsert({
      providerId: 'siliconflow',
      id: 'BAAI/bge-reranker-v2-m3',
      name: 'BGE Reranker v2 M3',
      enabled: true,
    });
    expect(models.setEnabled('siliconflow', 'BAAI/bge-reranker-v2-m3', false)).toBe(1);
    expect(models.get('siliconflow', 'BAAI/bge-reranker-v2-m3')).toEqual({
      providerId: 'siliconflow',
      id: 'BAAI/bge-reranker-v2-m3',
      name: 'BGE Reranker v2 M3',
      enabled: false,
    });

    expect(models.deleteByProvider('siliconflow')).toBe(1);
    expect(providers.delete('siliconflow')).toBe(1);
    expect(providers.listAll()).toEqual([]);
  });

  it('persists STT providers/models with explicit select, preserved createdAt, and delete cascades', () => {
    const db = openProfileDb();
    const providers = new STTProvidersRepo(db);
    const models = new STTModelsRepo(db);
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000);
    providers.upsert({
      providerId: 'groq',
      name: 'Groq',
      icon: 'groq',
      authType: 'api_key',
      apiKey: 'gsk-1',
      baseUrl: 'https://api.groq.com/openai/v1',
      headersJson: null,
      extraBodyJson: '{"temperature":0}',
    });

    const loaded = providers.get('groq');
    expect(loaded).toEqual({
      providerId: 'groq',
      name: 'Groq',
      icon: 'groq',
      authType: 'api_key',
      apiKey: 'gsk-1',
      baseUrl: 'https://api.groq.com/openai/v1',
      headersJson: null,
      extraBodyJson: '{"temperature":0}',
    });
    expect(loaded).not.toHaveProperty('createdAt');
    expect(loaded).not.toHaveProperty('updatedAt');

    nowSpy.mockReturnValue(2_000);
    providers.upsert({
      providerId: 'groq',
      name: 'Groq Fast',
      icon: 'groq',
      authType: 'api_key',
      apiKey: 'gsk-2',
      baseUrl: 'https://api.groq.com/openai/v1',
      headersJson: null,
      extraBodyJson: null,
    });
    const auditRow = db.sqlite
      .prepare('SELECT created_at, updated_at FROM stt_providers WHERE provider_id = ?')
      .get('groq') as { created_at: number; updated_at: number };
    expect(auditRow).toEqual({ created_at: 1_000, updated_at: 2_000 });

    models.upsert({
      providerId: 'groq',
      id: 'whisper-large-v3-turbo',
      name: 'Whisper Large v3 Turbo',
      enabled: true,
    });
    expect(models.setEnabled('groq', 'whisper-large-v3-turbo', false)).toBe(1);
    expect(models.get('groq', 'whisper-large-v3-turbo')).toEqual({
      providerId: 'groq',
      id: 'whisper-large-v3-turbo',
      name: 'Whisper Large v3 Turbo',
      enabled: false,
    });

    expect(models.deleteByProvider('groq')).toBe(1);
    expect(providers.delete('groq')).toBe(1);
    expect(providers.listAll()).toEqual([]);
  });
});
