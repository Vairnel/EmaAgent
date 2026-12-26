import type { LLMConfig } from '@ema-agent/llm';
import { Database } from '@ema-agent/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

const capturedStreamConfigs: LLMConfig[] = [];
const capturedCompletionConfigs: LLMConfig[] = [];

vi.mock('@ema-agent/llm', () => ({
  createLLMStream: vi.fn((config: LLMConfig) => {
    capturedStreamConfigs.push(config);
    return async function* () {
      // No-op mock stream handle; tests assert the LLMConfig assembled by LLMProviderService.
    };
  }),
  createLLMCompletion: vi.fn((config: LLMConfig) => {
    capturedCompletionConfigs.push(config);
    return async () => ({
      blocks: [],
      stopReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 },
    });
  }),
}));

import { LLMProviderService } from '../src/index.js';

const openDatabases: Database[] = [];

function createTestDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
  capturedStreamConfigs.length = 0;
  capturedCompletionConfigs.length = 0;
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
});

describe('LLMProviderService validate() and runtime LLMConfig assembly', () => {
  it('runs read-only validate() probes and reports structured ok/error outcomes without spending tokens', async () => {
    const db = createTestDb();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'http://localhost:11434/api/tags') {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      if (url === 'https://api.deepseek.com/v1/models') {
        return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 });
      }
      throw new Error('connect ECONNREFUSED');
    });

    const service = new LLMProviderService(db);
    service.init();

    // Missing API key returns ok: false before issuing any network request.
    const missingKey = await service.validate('openai');
    expect(missingKey.ok).toBe(false);
    expect(missingKey.error).toContain('missing an API key');

    // Ollama succeeds with auth.type === 'none'.
    const ollamaOk = await service.validate('ollama');
    expect(ollamaOk.ok).toBe(true);
    expect(ollamaOk.latencyMs).toBeGreaterThanOrEqual(0);

    // HTTP 401 extracts provider error message cleanly.
    service.update('deepseek', { auth: { type: 'api_key', apiKey: 'sk-bad' } });
    const dsUnauthorized = await service.validate('deepseek');
    expect(dsUnauthorized.ok).toBe(false);
    expect(dsUnauthorized.error).toBe('HTTP 401: Invalid API key');

    // Network failure returns ok: false with error reason.
    service.update('qwen', { auth: { type: 'api_key', apiKey: 'sk-qwen' } });
    const qwenDown = await service.validate('qwen');
    expect(qwenDown.ok).toBe(false);
    expect(qwenDown.error).toContain('ECONNREFUSED');

    // Unknown provider throws provider/not_found.
    await expect(service.validate('does-not-exist')).rejects.toThrow(
      expect.objectContaining({ code: 'provider/not_found' }),
    );
  });

  it('merges completions vendor thinking fields with user extraBody overrides and passes native protocols directly', () => {
    const db = createTestDb();
    const service = new LLMProviderService(db);
    service.init();

    // Missing API key fails fast before calling @ema-agent/llm.
    expect(() => service.createStream('deepseek', 'deepseek-reasoner', 'high')).toThrow(
      expect.objectContaining({ code: 'provider/credential_missing' }),
    );

    // 1. DeepSeek completions maps thinkingMode -> thinking: { type: 'enabled' }, works for ad-hoc model IDs not in SQLite.
    service.update('deepseek', {
      auth: { type: 'api_key', apiKey: 'sk-ds' },
      headers: { 'X-Client': 'ema' },
    });
    service.createStream('deepseek', 'ad-hoc-deepseek-model', 'high');
    expect(capturedStreamConfigs.at(-1)).toMatchObject({
      providerId: 'deepseek',
      modelId: 'ad-hoc-deepseek-model',
      apiKey: 'sk-ds',
      headers: { 'X-Client': 'ema' },
      extraBody: { thinking: { type: 'enabled' } },
    });

    // 2. User extraBody overrides vendor thinking fields on conflict while preserving additional keys.
    service.update('deepseek', {
      extraBody: { thinking: { type: 'disabled' }, top_p: 0.8 },
    });
    service.createCompletion('deepseek', 'deepseek-chat', 'high');
    expect(capturedCompletionConfigs.at(-1)?.extraBody).toEqual({
      thinking: { type: 'disabled' },
      top_p: 0.8,
    });

    // 3. Switching DeepSeek to anthropic skips completions buildThinkingBody and passes thinkingMode natively.
    service.update('deepseek', { extraBody: null });
    service.switchProtocol('deepseek', 'anthropic');
    service.createStream('deepseek', 'deepseek-reasoner', 'high');
    expect(capturedStreamConfigs.at(-1)?.protocol.type).toBe('anthropic');
    expect(capturedStreamConfigs.at(-1)?.thinkingMode).toBe('high');
    expect(capturedStreamConfigs.at(-1)?.extraBody).toBeUndefined();

    // 4. Qwen / OpenRouter / OpenAI completions / Ollama vendor thinking mappings.
    service.update('qwen', { auth: { type: 'api_key', apiKey: 'sk-qwen' } });
    service.createStream('qwen', 'qwen3-max', 'medium');
    expect(capturedStreamConfigs.at(-1)?.extraBody).toEqual({
      enable_thinking: true,
      thinking_budget: 8_192,
    });

    service.update('openrouter', { auth: { type: 'api_key', apiKey: 'sk-or' } });
    service.createStream('openrouter', 'anthropic/claude-sonnet-4.6', 'off');
    expect(capturedStreamConfigs.at(-1)?.extraBody).toEqual({
      reasoning: { enabled: false },
    });

    // Ollama works without apiKey and maps thinkingMode -> think boolean.
    service.createStream('ollama', 'qwen3:14b', 'low');
    expect(capturedStreamConfigs.at(-1)).toMatchObject({
      providerId: 'ollama',
      modelId: 'qwen3:14b',
      extraBody: { think: true },
    });
    expect(capturedStreamConfigs.at(-1)?.apiKey).toBeUndefined();

    // OpenAI on default responses protocol does not inject completions reasoning_effort into extraBody.
    service.update('openai', { auth: { type: 'api_key', apiKey: 'sk-oa' } });
    service.createStream('openai', 'gpt-5', 'xhigh');
    expect(capturedStreamConfigs.at(-1)?.protocol.type).toBe('responses');
    expect(capturedStreamConfigs.at(-1)?.thinkingMode).toBe('xhigh');
    expect(capturedStreamConfigs.at(-1)?.extraBody).toBeUndefined();

    // OpenAI switched to completions injects reasoning_effort.
    service.switchProtocol('openai', 'completions');
    service.createStream('openai', 'gpt-5', 'max');
    expect(capturedStreamConfigs.at(-1)?.extraBody).toEqual({ reasoning_effort: 'xhigh' });
  });
});
