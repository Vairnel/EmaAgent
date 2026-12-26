import {
  Database,
  LLMModelsRepo,
  LLMProvidersRepo,
  ProviderOAuthCredentialsRepo,
} from '@ema-agent/storage';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_LLM_PROVIDERS,
  LLMProviderService,
  ProviderError,
} from '../src/index.js';

const openDatabases: Database[] = [];

function createTestDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
});

describe('LLMProviderService provider lifecycle and protocol switching', () => {
  it('seeds built-in providers idempotently, preserves customized protocol URLs on switch, and mirrors shared fields', () => {
    const db = createTestDb();
    const service = new LLMProviderService(db);
    service.init();

    const initialList = service.list();
    expect(initialList).toHaveLength(BUILTIN_LLM_PROVIDERS.length);
    expect(initialList.every((provider) => provider.isBuiltin)).toBe(true);
    expect(initialList.find((provider) => provider.id === 'custom')).toBeUndefined();

    // Untouched built-in providers stay in memory from code defaults without writing blank rows to SQLite.
    expect(new LLMProvidersRepo(db).listAll()).toEqual([]);

    // Built-in IDs and uppercase variants cannot be created as custom providers.
    expect(() =>
      service.create({
        id: 'openai',
        name: 'Duplicate OpenAI',
        auth: { type: 'api_key', apiKey: 'sk-x' },
        protocol: {
          type: 'completions',
          baseUrl: 'https://example.com/v1',
          maxTokensField: 'max_tokens',
          includeStreamUsage: true,
        },
      }),
    ).toThrow(expect.objectContaining({ code: 'provider/already_exists' }));
    expect(() =>
      service.create({
        id: 'OpenAI',
        name: 'Uppercase OpenAI',
        auth: { type: 'api_key', apiKey: 'sk-x' },
        protocol: {
          type: 'completions',
          baseUrl: 'https://example.com/v1',
          maxTokensField: 'max_tokens',
          includeStreamUsage: true,
        },
      }),
    ).toThrow(expect.objectContaining({ code: 'provider/invalid_config' }));

    // Customize DeepSeek on completions (lazily inserts its first SQLite row), then switch to anthropic.
    service.update('deepseek', {
      auth: { type: 'api_key', apiKey: 'sk-ds-1' },
      headers: { 'X-Team': 'ema' },
      extraBody: { top_p: 0.9 },
      protocol: {
        type: 'completions',
        baseUrl: 'https://proxy.example/deepseek/v1',
        maxTokensField: 'max_completion_tokens',
        includeStreamUsage: false,
      },
    });
    expect(new LLMProvidersRepo(db).listAll().map((row) => row.providerId)).toEqual(['deepseek']);

    // Changing protocol.type through update() is rejected so callers always use switchProtocol().
    expect(() => {
      service.update('deepseek', {
        protocol: {
          type: 'anthropic',
          baseUrl: 'https://api.deepseek.com/anthropic',
          promptCaching: false,
          apiVersion: '2023-06-01',
        },
      });
    }).toThrow(ProviderError);

    const switchedToAnthropic = service.switchProtocol('deepseek', 'anthropic');
    expect(switchedToAnthropic.protocol).toEqual({
      type: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      promptCaching: false,
      apiVersion: '2023-06-01',
    });

    service.update('deepseek', {
      auth: { type: 'api_key', apiKey: 'sk-ds-2' },
      protocol: {
        type: 'anthropic',
        baseUrl: 'https://proxy.example/deepseek/anthropic',
        promptCaching: true,
        apiVersion: '2023-06-01',
      },
    });

    // Switching back restores the customized completions URL/options AND keeps the latest shared apiKey.
    const switchedBack = service.switchProtocol('deepseek', 'completions');
    expect(switchedBack.protocol).toEqual({
      type: 'completions',
      baseUrl: 'https://proxy.example/deepseek/v1',
      maxTokensField: 'max_completion_tokens',
      includeStreamUsage: false,
    });
    expect(switchedBack.auth).toEqual({ type: 'api_key', apiKey: 'sk-ds-2' });

    // Unsupported protocol throws provider/protocol_unsupported.
    expect(() => service.switchProtocol('deepseek', 'gemini')).toThrow(
      expect.objectContaining({ code: 'provider/protocol_unsupported' }),
    );

    // Re-initializing a fresh service instance against the same DB preserves state and does not duplicate built-ins.
    const reloaded = new LLMProviderService(db);
    reloaded.init();
    expect(reloaded.list()).toHaveLength(BUILTIN_LLM_PROVIDERS.length);
    const deepseekAfterRestart = reloaded.get('deepseek');
    expect(deepseekAfterRestart.protocol.baseUrl).toBe('https://proxy.example/deepseek/v1');
    expect(deepseekAfterRestart.auth).toEqual({ type: 'api_key', apiKey: 'sk-ds-2' });
    expect(deepseekAfterRestart.headers).toEqual({ 'X-Team': 'ema' });
    expect(deepseekAfterRestart.extraBody).toEqual({ top_p: 0.9 });

    // Switching to anthropic after restart still restores the customized anthropic URL.
    expect(reloaded.switchProtocol('deepseek', 'anthropic').protocol.baseUrl).toBe(
      'https://proxy.example/deepseek/anthropic',
    );
  });

  it('creates custom providers with all 4 protocols, protects built-ins, and cascades deletes explicitly', () => {
    const db = createTestDb();
    const service = new LLMProviderService(db);
    service.init();

    // Built-in providers cannot be deleted.
    expect(() => service.delete('openai')).toThrow(
      expect.objectContaining({ code: 'provider/builtin_protected' }),
    );

    const created = service.create({
      id: 'my-gateway',
      name: 'My Gateway',
      icon: 'custom',
      devId: 'openai',
      auth: {
        type: 'oauth',
        accessToken: 'oauth-access',
        refreshToken: 'oauth-refresh',
        expiresAt: 1_900_000_000_000,
        accountId: 'acct-42',
      },
      protocol: {
        type: 'completions',
        baseUrl: 'https://gateway.internal/v1',
        maxTokensField: 'max_tokens',
        includeStreamUsage: true,
      },
    });
    expect(created.isBuiltin).toBe(false);
    expect(created.supportedProtocols.map((protocol) => protocol.type)).toEqual([
      'completions',
      'responses',
      'anthropic',
      'gemini',
    ]);

    // Custom provider can switch across all 4 protocols and persist models + OAuth credentials.
    service.switchProtocol('my-gateway', 'gemini');
    service.createModel('my-gateway', {
      id: 'gateway-model',
      contextWindow: 64_000,
      maxOutput: 8_192,
      supportsImage: true,
      supportsVideo: true,
    });

    const reloaded = new LLMProviderService(db);
    reloaded.init();
    const loadedGateway = reloaded.get('my-gateway');
    expect(loadedGateway.protocol.type).toBe('gemini');
    expect(loadedGateway.auth).toEqual({
      type: 'oauth',
      accessToken: 'oauth-access',
      refreshToken: 'oauth-refresh',
      expiresAt: 1_900_000_000_000,
      accountId: 'acct-42',
    });
    expect(loadedGateway.models).toHaveLength(1);

    // Deleting the custom provider removes rows from all three profile tables in one transaction.
    reloaded.delete('my-gateway');
    expect(() => reloaded.get('my-gateway')).toThrow(
      expect.objectContaining({ code: 'provider/not_found' }),
    );
    expect(new LLMProvidersRepo(db).listByProvider('my-gateway')).toEqual([]);
    expect(new LLMModelsRepo(db).listByProvider('my-gateway')).toEqual([]);
    expect(new ProviderOAuthCredentialsRepo(db).get('my-gateway')).toBeUndefined();
  });
});
