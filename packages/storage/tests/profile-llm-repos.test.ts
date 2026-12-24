import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Database,
  LLMModelsRepo,
  LLMProvidersRepo,
  ProviderOAuthCredentialsRepo,
  type NewLLMModelRow,
  type NewLLMProviderRow,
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

function makeProviderRow(overrides: Partial<NewLLMProviderRow> = {}): NewLLMProviderRow {
  return {
    providerId: 'deepseek',
    protocol: 'completions',
    isActive: true,
    name: 'DeepSeek',
    icon: 'deepseek',
    devId: 'deepseek',
    authType: 'api_key',
    apiKey: 'sk-deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    headersJson: null,
    extraBodyJson: null,
    protocolParamsJson: '{"maxTokensField":"max_tokens","includeStreamUsage":true}',
    ...overrides,
  };
}

function makeModelRow(overrides: Partial<NewLLMModelRow> = {}): NewLLMModelRow {
  return {
    providerId: 'deepseek',
    id: 'deepseek-chat',
    name: 'DeepSeek Chat',
    source: 'manual',
    enabled: true,
    contextWindow: 128_000,
    maxOutput: 8_192,
    supportsTools: true,
    supportsImage: false,
    supportsAudio: false,
    supportsVideo: false,
    supportsThinking: true,
    supportsTemperature: true,
    ...overrides,
  };
}

describe('profile LLM repositories', () => {
  it('enforces single active protocol per provider, switches cleanly, and updates shared fields across protocol rows', () => {
    const db = openProfileDb();
    const repo = new LLMProvidersRepo(db);

    expect(repo.insertIfAbsent(makeProviderRow())).toBe(true);
    // Second insertIfAbsent is a no-op.
    expect(repo.insertIfAbsent(makeProviderRow({ name: 'Changed' }))).toBe(false);

    const initialActive = repo.getActive('deepseek');
    expect(initialActive?.name).toBe('DeepSeek');
    // Explicit column selection excludes SQL-only audit timestamps.
    expect(initialActive).not.toHaveProperty('createdAt');
    expect(initialActive).not.toHaveProperty('updatedAt');

    // Partial unique index rejects inserting a second active row for the same providerId.
    expect(() => {
      repo.upsert(makeProviderRow({
        protocol: 'anthropic',
        isActive: true,
        baseUrl: 'https://api.deepseek.com/anthropic',
        protocolParamsJson: '{"promptCaching":false,"apiVersion":"2023-06-01"}',
      }));
    }).toThrow(/UNIQUE constraint failed/);

    // Insert inactive protocol row with customized URL, then switch atomically.
    repo.upsert(makeProviderRow({
      protocol: 'anthropic',
      isActive: false,
      baseUrl: 'https://custom-proxy.example/anthropic',
      protocolParamsJson: '{"promptCaching":true,"apiVersion":"2023-06-01"}',
    }));
    expect(repo.setActiveProtocol('deepseek', 'anthropic')).toBe(1);

    const active = repo.getActive('deepseek');
    expect(active?.protocol).toBe('anthropic');
    expect(active?.baseUrl).toBe('https://custom-proxy.example/anthropic');

    // Original completions row preserved its URL and switched to inactive.
    const oldRow = repo.getByProtocol('deepseek', 'completions');
    expect(oldRow?.isActive).toBe(false);
    expect(oldRow?.baseUrl).toBe('https://api.deepseek.com/v1');

    // Add a second provider to verify updateSharedFields scopes strictly to target providerId.
    repo.insertIfAbsent(makeProviderRow({
      providerId: 'openai',
      protocol: 'responses',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      protocolParamsJson: '{"store":false,"reasoningSummary":"auto","webSearch":false}',
    }));

    const changed = repo.updateSharedFields('deepseek', {
      name: 'DeepSeek Custom',
      icon: 'deepseek',
      devId: 'deepseek',
      authType: 'api_key',
      apiKey: 'sk-new-key',
      headersJson: '{"X-Org":"ema"}',
      extraBodyJson: '{"top_p":0.9}',
    });
    expect(changed).toBe(2);

    for (const row of repo.listByProvider('deepseek')) {
      expect(row.name).toBe('DeepSeek Custom');
      expect(row.apiKey).toBe('sk-new-key');
      expect(row.headersJson).toBe('{"X-Org":"ema"}');
    }
    expect(repo.getActive('openai')?.apiKey).toBe('sk-deepseek');
  });

  it('persists model booleans including audio/video, manages SQL timestamps internally, and enforces positive contextWindow', () => {
    const db = openProfileDb();
    const models = new LLMModelsRepo(db);
    const oauth = new ProviderOAuthCredentialsRepo(db);
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000);
    // Without SQL foreign keys, model and OAuth rows can be inserted/deleted in any order inside transactions.
    models.upsert(makeModelRow({
      providerId: 'gemini',
      id: 'gemini-3-pro',
      name: 'Gemini 3 Pro',
      source: 'remote',
      enabled: true,
      supportsImage: true,
      supportsAudio: true,
      supportsVideo: true,
      supportsThinking: true,
    }));

    const loaded = models.get('gemini', 'gemini-3-pro');
    expect(loaded).toEqual({
      providerId: 'gemini',
      id: 'gemini-3-pro',
      name: 'Gemini 3 Pro',
      source: 'remote',
      enabled: true,
      contextWindow: 128_000,
      maxOutput: 8_192,
      supportsTools: true,
      supportsImage: true,
      supportsAudio: true,
      supportsVideo: true,
      supportsThinking: true,
      supportsTemperature: true,
    });

    // Upsert preserves original SQL created_at while advancing updated_at via internal Date.now().
    nowSpy.mockReturnValue(2_500);
    models.upsert(makeModelRow({
      providerId: 'gemini',
      id: 'gemini-3-pro',
      name: 'Gemini 3 Pro Edited',
      source: 'manual',
      enabled: false,
      contextWindow: 1_000_000,
    }));
    const updated = models.get('gemini', 'gemini-3-pro');
    expect(updated?.source).toBe('manual');
    expect(updated?.enabled).toBe(false);
    expect(updated?.contextWindow).toBe(1_000_000);

    const auditRow = db.sqlite
      .prepare('SELECT created_at, updated_at FROM llm_models WHERE provider_id = ? AND id = ?')
      .get('gemini', 'gemini-3-pro') as { created_at: number; updated_at: number };
    expect(auditRow).toEqual({ created_at: 1_000, updated_at: 2_500 });

    expect(models.setEnabled('gemini', 'gemini-3-pro', true)).toBe(1);
    expect(models.get('gemini', 'gemini-3-pro')?.enabled).toBe(true);

    expect(() => models.upsert(makeModelRow({ id: 'bad', contextWindow: 0 }))).toThrow(/CHECK constraint failed/);

    oauth.upsert({
      providerId: 'openai',
      accessToken: 'acc-1',
      refreshToken: 'ref-1',
      expiresAt: 10_000,
      accountId: 'acct-1',
    });
    expect(oauth.get('openai')).toEqual({
      providerId: 'openai',
      accessToken: 'acc-1',
      refreshToken: 'ref-1',
      expiresAt: 10_000,
      accountId: 'acct-1',
    });

    oauth.upsert({
      providerId: 'openai',
      accessToken: 'acc-2',
      refreshToken: 'ref-2',
      expiresAt: 20_000,
      accountId: null,
    });
    expect(oauth.get('openai')).toEqual({
      providerId: 'openai',
      accessToken: 'acc-2',
      refreshToken: 'ref-2',
      expiresAt: 20_000,
      accountId: null,
    });
    expect(oauth.delete('openai')).toBe(1);
    expect(oauth.get('openai')).toBeUndefined();
  });
});
