import { Database } from '@ema-agent/storage';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EmbedProviderService,
  LLMProviderService,
  ModelBindingsService,
  ProviderError,
  RerankProviderService,
  STTProviderService,
  TTSProviderService,
} from '../src/index.js';

const openDatabases: Database[] = [];

function createFixture() {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();

  const llm = new LLMProviderService(db);
  const embed = new EmbedProviderService(db);
  const rerank = new RerankProviderService(db);
  const stt = new STTProviderService(db);
  const tts = new TTSProviderService(db);

  llm.init();
  embed.init();
  rerank.init();
  stt.init();
  tts.init();

  const bindings = new ModelBindingsService({ db, llm, embed, rerank, stt, tts });
  return { db, llm, embed, rerank, stt, tts, bindings };
}

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
});

describe('ModelBindingsService', () => {
  it('validates provider, model, enabled state, and vision supportsImage before persisting', () => {
    const { llm, embed, rerank, stt, tts, bindings } = createFixture();

    llm.createModel('siliconflow', {
      id: 'deepseek-v3',
      contextWindow: 128_000,
      supportsImage: false,
    });
    llm.createModel('siliconflow', {
      id: 'qwen-vl',
      contextWindow: 32_000,
      supportsImage: true,
    });
    llm.createModel('siliconflow', {
      id: 'disabled-vl',
      contextWindow: 32_000,
      supportsImage: true,
      enabled: false,
    });
    embed.createModel('siliconflow', { id: 'bge-m3', dim: 1024 });
    rerank.createModel('siliconflow', { id: 'bge-reranker' });
    stt.createModel('groq', { id: 'whisper-large-v3-turbo' });
    tts.createModel('siliconflow', { id: 'FunAudioLLM/CosyVoice2-0.5B' });

    expect(() => bindings.set('memory-llm', 'missing-provider', 'deepseek-v3')).toThrowError(ProviderError);
    expect(() => bindings.set('memory-llm', 'siliconflow', 'missing-model')).toThrowError(
      /was not found/,
    );
    expect(() => bindings.set('vision', 'siliconflow', 'deepseek-v3')).toThrowError(
      /supportsImage is false/,
    );
    expect(() => bindings.set('vision', 'siliconflow', 'disabled-vl')).toThrowError(
      /Cannot bind disabled/,
    );

    expect(bindings.set('memory-llm', 'siliconflow', 'deepseek-v3')).toEqual({
      module: 'memory-llm',
      providerId: 'siliconflow',
      modelId: 'deepseek-v3',
    });
    expect(bindings.set('vision', 'siliconflow', 'qwen-vl')).toEqual({
      module: 'vision',
      providerId: 'siliconflow',
      modelId: 'qwen-vl',
    });
    bindings.set('narrative-embed', 'siliconflow', 'bge-m3');
    bindings.set('narrative-rerank', 'siliconflow', 'bge-reranker');
    bindings.set('stt', 'groq', 'whisper-large-v3-turbo');
    bindings.set('tts', 'siliconflow', 'FunAudioLLM/CosyVoice2-0.5B');

    expect(bindings.get('vision')).toEqual({
      module: 'vision',
      providerId: 'siliconflow',
      modelId: 'qwen-vl',
    });
    expect(bindings.list().map((entry) => entry.module)).toEqual([
      'memory-llm',
      'narrative-embed',
      'narrative-rerank',
      'stt',
      'tts',
      'vision',
    ]);

    bindings.delete('stt');
    expect(bindings.get('stt')).toBeUndefined();
  });

  it('atomically clears affected bindings on model disable, supportsImage removal, model deletion, and provider deletion', () => {
    const { llm, embed, rerank, stt, tts, bindings } = createFixture();

    // 1. Turning off supportsImage on a bound LLM model clears only 'vision' and keeps 'memory-llm'.
    llm.createModel('openai', {
      id: 'gpt-4o',
      contextWindow: 128_000,
      supportsImage: true,
    });
    bindings.set('memory-llm', 'openai', 'gpt-4o');
    bindings.set('vision', 'openai', 'gpt-4o');

    llm.updateModel('openai', 'gpt-4o', { supportsImage: false });
    expect(bindings.get('vision')).toBeUndefined();
    expect(bindings.get('memory-llm')).toEqual({
      module: 'memory-llm',
      providerId: 'openai',
      modelId: 'gpt-4o',
    });

    // 2. Disabling a bound model clears its binding across modalities.
    llm.setModelEnabled('openai', 'gpt-4o', false);
    expect(bindings.get('memory-llm')).toBeUndefined();

    tts.createModel('dashscope', { id: 'cosyvoice-v2' });
    bindings.set('tts', 'dashscope', 'cosyvoice-v2');
    tts.setModelEnabled('dashscope', 'cosyvoice-v2', false);
    expect(bindings.get('tts')).toBeUndefined();

    // 3. Deleting a bound model clears its binding.
    rerank.createModel('siliconflow', { id: 'bge-reranker' });
    bindings.set('narrative-rerank', 'siliconflow', 'bge-reranker');
    rerank.deleteModel('siliconflow', 'bge-reranker');
    expect(bindings.get('narrative-rerank')).toBeUndefined();

    // 4. Deleting a custom provider in one modality clears only that modality's bindings even if another modality shares the same providerId.
    llm.create({
      id: 'my-gateway',
      name: 'My Gateway',
      auth: { type: 'none' },
      protocol: {
        type: 'completions',
        baseUrl: 'http://localhost:8000/v1',
        maxTokensField: 'max_tokens',
        includeStreamUsage: true,
      },
    });
    llm.createModel('my-gateway', { id: 'gateway-llm', contextWindow: 64_000, supportsImage: true });
    embed.create({
      id: 'my-gateway',
      name: 'My Embed Gateway',
      auth: { type: 'none' },
      protocol: { type: 'openai', baseUrl: 'http://localhost:8000/v1' },
    });
    embed.createModel('my-gateway', { id: 'gateway-embed', dim: 768 });
    stt.create({
      id: 'my-gateway',
      name: 'My STT Gateway',
      auth: { type: 'none' },
      baseUrl: 'http://localhost:8000/v1',
    });
    stt.createModel('my-gateway', { id: 'gateway-stt' });

    bindings.set('narrative-llm', 'my-gateway', 'gateway-llm');
    bindings.set('vision', 'my-gateway', 'gateway-llm');
    bindings.set('narrative-embed', 'my-gateway', 'gateway-embed');
    bindings.set('stt', 'my-gateway', 'gateway-stt');

    llm.delete('my-gateway');
    expect(bindings.get('narrative-llm')).toBeUndefined();
    expect(bindings.get('vision')).toBeUndefined();
    expect(bindings.get('narrative-embed')?.modelId).toBe('gateway-embed');
    expect(bindings.get('stt')?.modelId).toBe('gateway-stt');

    embed.delete('my-gateway');
    expect(bindings.get('narrative-embed')).toBeUndefined();
    expect(bindings.get('stt')?.modelId).toBe('gateway-stt');

    stt.delete('my-gateway');
    expect(bindings.get('stt')).toBeUndefined();
  });
});
