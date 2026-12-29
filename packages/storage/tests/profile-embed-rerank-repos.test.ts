import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Database,
  EmbedModelsRepo,
  EmbedProvidersRepo,
  ModelBindingsRepo,
  RerankModelsRepo,
  RerankProvidersRepo,
  SettingsRepo,
  SkillsRepo,
  STTModelsRepo,
  STTProvidersRepo,
  TTSModelsRepo,
  TTSProvidersRepo,
  TTSVoicesRepo,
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

  it('persists TTS providers/models with protocol CHECK constraint, explicit select, and preserved createdAt', () => {
    const db = openProfileDb();
    const providers = new TTSProvidersRepo(db);
    const models = new TTSModelsRepo(db);
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000);
    providers.upsert({
      providerId: 'dashscope',
      protocol: 'dashscope',
      name: 'DashScope (Alibaba Cloud)',
      icon: 'dashscope',
      authType: 'api_key',
      apiKey: 'ds-1',
      baseUrl: 'https://dashscope.aliyuncs.com',
      headersJson: '{"X-DashScope-WorkSpace":"ws-1"}',
      extraBodyJson: null,
    });

    const loaded = providers.get('dashscope');
    expect(loaded).toEqual({
      providerId: 'dashscope',
      protocol: 'dashscope',
      name: 'DashScope (Alibaba Cloud)',
      icon: 'dashscope',
      authType: 'api_key',
      apiKey: 'ds-1',
      baseUrl: 'https://dashscope.aliyuncs.com',
      headersJson: '{"X-DashScope-WorkSpace":"ws-1"}',
      extraBodyJson: null,
    });
    expect(loaded).not.toHaveProperty('createdAt');
    expect(loaded).not.toHaveProperty('updatedAt');

    nowSpy.mockReturnValue(3_000);
    providers.upsert({
      providerId: 'dashscope',
      protocol: 'dashscope',
      name: 'DashScope Intl',
      icon: 'dashscope',
      authType: 'api_key',
      apiKey: 'ds-2',
      baseUrl: 'https://dashscope-intl.aliyuncs.com',
      headersJson: null,
      extraBodyJson: null,
    });
    const auditRow = db.sqlite
      .prepare('SELECT created_at, updated_at FROM tts_providers WHERE provider_id = ?')
      .get('dashscope') as { created_at: number; updated_at: number };
    expect(auditRow).toEqual({ created_at: 1_000, updated_at: 3_000 });

    models.upsert({
      providerId: 'dashscope',
      id: 'cosyvoice-v2',
      name: 'CosyVoice v2',
      enabled: true,
    });
    expect(models.setEnabled('dashscope', 'cosyvoice-v2', false)).toBe(1);
    expect(models.get('dashscope', 'cosyvoice-v2')).toEqual({
      providerId: 'dashscope',
      id: 'cosyvoice-v2',
      name: 'CosyVoice v2',
      enabled: false,
    });

    expect(() =>
      db.sqlite
        .prepare(
          'INSERT INTO tts_providers (provider_id, protocol, name, auth_type, base_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)',
        )
        .run('bad', 'unknown-proto', 'Bad', 'none', 'http://localhost'),
    ).toThrow(/CHECK constraint failed/);

    expect(models.deleteByProvider('dashscope')).toBe(1);
    expect(providers.delete('dashscope')).toBe(1);
    expect(providers.listAll()).toEqual([]);

    // TTS voices: one cloud voice binding per (character_name, provider_id, model_id).
    const voices = new TTSVoicesRepo(db);
    nowSpy.mockReturnValue(4_000);
    voices.upsert({
      characterName: 'ema',
      providerId: 'dashscope',
      modelId: 'cosyvoice-v2',
      source: 'auto',
      voiceId: 'cosyvoice-v2-ema-1',
    });

    expect(voices.listAll()).toHaveLength(1);
    expect(voices.get('ema', 'dashscope', 'cosyvoice-v2')).toEqual({
      characterName: 'ema',
      providerId: 'dashscope',
      modelId: 'cosyvoice-v2',
      source: 'auto',
      voiceId: 'cosyvoice-v2-ema-1',
    });

    // Overwriting with a manual voice ID replaces the single row and preserves created_at.
    nowSpy.mockReturnValue(5_000);
    voices.upsert({
      characterName: 'ema',
      providerId: 'dashscope',
      modelId: 'cosyvoice-v2',
      source: 'manual',
      voiceId: 'longanyang',
    });
    expect(voices.get('ema', 'dashscope', 'cosyvoice-v2')).toEqual({
      characterName: 'ema',
      providerId: 'dashscope',
      modelId: 'cosyvoice-v2',
      source: 'manual',
      voiceId: 'longanyang',
    });
    const voiceAudit = db.sqlite
      .prepare(
        'SELECT created_at, updated_at FROM tts_voices WHERE character_name = ? AND provider_id = ? AND model_id = ?',
      )
      .get('ema', 'dashscope', 'cosyvoice-v2') as { created_at: number; updated_at: number };
    expect(voiceAudit).toEqual({ created_at: 4_000, updated_at: 5_000 });

    // Deleting by character removes all bindings for that character.
    expect(voices.deleteByCharacter('ema')).toBe(1);
    expect(voices.listAll()).toEqual([]);
  });

  it('persists model_bindings with module CHECK constraint and scoped deleteByProvider/deleteByModel', () => {
    const db = openProfileDb();
    const bindings = new ModelBindingsRepo(db);
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000);
    bindings.upsert({ module: 'memory-llm', providerId: 'siliconflow', modelId: 'deepseek-v3' });
    bindings.upsert({ module: 'vision', providerId: 'siliconflow', modelId: 'qwen-vl' });
    bindings.upsert({ module: 'tts', providerId: 'siliconflow', modelId: 'cosyvoice' });

    expect(bindings.get('vision')).toEqual({
      module: 'vision',
      providerId: 'siliconflow',
      modelId: 'qwen-vl',
    });
    expect(bindings.get('vision')).not.toHaveProperty('updatedAt');
    expect(bindings.listAll().map((row) => row.module)).toEqual(['memory-llm', 'tts', 'vision']);

    nowSpy.mockReturnValue(2_000);
    bindings.upsert({ module: 'vision', providerId: 'openai', modelId: 'gpt-4o' });
    const auditRow = db.sqlite
      .prepare('SELECT updated_at FROM model_bindings WHERE module = ?')
      .get('vision') as { updated_at: number };
    expect(auditRow).toEqual({ updated_at: 2_000 });

    // Deleting LLM bindings for siliconflow must not touch the tts binding sharing providerId 'siliconflow'.
    expect(bindings.deleteByProvider(['memory-llm', 'narrative-llm', 'vision'], 'siliconflow')).toBe(1);
    expect(bindings.get('memory-llm')).toBeUndefined();
    expect(bindings.get('tts')?.providerId).toBe('siliconflow');

    expect(bindings.deleteByModel(['vision'], 'openai', 'gpt-4o')).toBe(1);
    expect(bindings.get('vision')).toBeUndefined();

    expect(bindings.delete('tts')).toBe(1);
    expect(bindings.listAll()).toEqual([]);

    expect(() =>
      db.sqlite
        .prepare('INSERT INTO model_bindings (module, provider_id, model_id, updated_at) VALUES (?, ?, ?, 1)')
        .run('unknown-slot', 'openai', 'gpt-4o'),
    ).toThrow(/CHECK constraint failed/);
  });

  it('persists profile settings via explicit projection and atomic upsertMany', () => {
    const db = openProfileDb();
    const settings = new SettingsRepo(db);
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000);
    settings.upsert({ key: 'theme', valueJson: '{"mode":"dark"}' });
    expect(settings.get('theme')).toEqual({ key: 'theme', valueJson: '{"mode":"dark"}' });
    expect(settings.get('theme')).not.toHaveProperty('updatedAt');

    nowSpy.mockReturnValue(2_000);
    settings.upsertMany([
      { key: 'theme', valueJson: '{"mode":"light"}' },
      { key: 'agent.maxIterations', valueJson: '25' },
    ]);
    expect(settings.listAll()).toEqual([
      { key: 'agent.maxIterations', valueJson: '25' },
      { key: 'theme', valueJson: '{"mode":"light"}' },
    ]);
    const auditRow = db.sqlite
      .prepare('SELECT updated_at FROM settings WHERE key = ?')
      .get('theme') as { updated_at: number };
    expect(auditRow).toEqual({ updated_at: 2_000 });

    expect(settings.delete('theme')).toBe(1);
    expect(settings.get('theme')).toBeUndefined();
  });

  it('persists profile skills keyed by dir_name with market_source CHECK constraint and explicit projection', () => {
    const db = openProfileDb();
    const skills = new SkillsRepo(db);
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000);
    skills.upsert({ dirName: 'code-review', enabled: true, marketSource: 'clawhub' });
    skills.upsert({ dirName: 'local-helper', enabled: false, marketSource: null });

    const loaded = skills.get('code-review');
    expect(loaded).toEqual({
      dirName: 'code-review',
      enabled: true,
      marketSource: 'clawhub',
    });
    expect(loaded).not.toHaveProperty('updatedAt');

    expect(skills.listAll()).toEqual([
      { dirName: 'code-review', enabled: true, marketSource: 'clawhub' },
      { dirName: 'local-helper', enabled: false, marketSource: null },
    ]);

    nowSpy.mockReturnValue(2_000);
    skills.upsert({ dirName: 'code-review', enabled: false, marketSource: 'clawhub' });
    expect(skills.get('code-review')?.enabled).toBe(false);
    const auditRow = db.sqlite
      .prepare('SELECT updated_at FROM skills WHERE dir_name = ?')
      .get('code-review') as { updated_at: number };
    expect(auditRow).toEqual({ updated_at: 2_000 });

    expect(() =>
      db.sqlite
        .prepare('INSERT INTO skills (dir_name, enabled, market_source, updated_at) VALUES (?, 1, ?, 1)')
        .run('bad-source', 'unknown-market'),
    ).toThrow(/CHECK constraint failed/);

    expect(skills.delete('code-review')).toBe(1);
    expect(skills.get('code-review')).toBeUndefined();
  });
});
