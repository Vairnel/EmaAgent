import { Database } from '@ema-agent/storage';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EmbedProviderService,
  LLMProviderService,
  ModelBindingsService,
  RerankProviderService,
  STTProviderService,
  TTSProviderService,
  type ProviderEvent,
} from '../src/index.js';

const openDatabases: Database[] = [];

function openProfileDb(): Database {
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

describe('ProviderEvent emission across services', () => {
  it('emits incremental provider, model, toggle, and cascade unbind events across modalities', () => {
    const db = openProfileDb();
    const events: ProviderEvent[] = [];
    const emit = (event: ProviderEvent) => {
      events.push(event);
    };

    const llm = new LLMProviderService(db, { emit });
    const embed = new EmbedProviderService(db, { emit });
    const rerank = new RerankProviderService(db, { emit });
    const stt = new STTProviderService(db, { emit });
    const tts = new TTSProviderService(db, { emit });
    llm.init();
    embed.init();
    rerank.init();
    stt.init();
    tts.init();

    const bindings = new ModelBindingsService({ db, llm, embed, rerank, stt, tts, emit });

    // Create custom LLM provider and model, then bind both memory-llm and vision.
    const created = llm.create({
      id: 'my-llm',
      name: 'My LLM',
      auth: { type: 'api_key', apiKey: 'sk-test' },
      protocol: { type: 'completions', baseUrl: 'https://api.example.com/v1' },
    });
    expect(events).toEqual([{ type: 'provider_upserted', modality: 'llm', provider: created }]);
    events.length = 0;

    const model = llm.createModel('my-llm', {
      id: 'vision-1',
      contextWindow: 32_000,
      supportsImage: true,
    });
    expect(events).toEqual([
      { type: 'provider_model_upserted', modality: 'llm', providerId: 'my-llm', model },
    ]);
    events.length = 0;

    bindings.set('memory-llm', 'my-llm', 'vision-1');
    bindings.set('vision', 'my-llm', 'vision-1');
    expect(events).toEqual([
      {
        type: 'model_binding_updated',
        binding: { module: 'memory-llm', providerId: 'my-llm', modelId: 'vision-1' },
      },
      {
        type: 'model_binding_updated',
        binding: { module: 'vision', providerId: 'my-llm', modelId: 'vision-1' },
      },
    ]);
    events.length = 0;

    // Clearing supportsImage cascades only 'vision' and emits exact model_binding_deleted.
    const updatedModel = llm.updateModel('my-llm', 'vision-1', { supportsImage: false });
    expect(events).toEqual([
      { type: 'provider_model_upserted', modality: 'llm', providerId: 'my-llm', model: updatedModel },
      { type: 'model_binding_deleted', module: 'vision' },
    ]);
    events.length = 0;

    // Disabling the model emits provider_model_enabled_changed and cascades 'memory-llm'.
    llm.setModelEnabled('my-llm', 'vision-1', false);
    expect(events).toEqual([
      {
        type: 'provider_model_enabled_changed',
        modality: 'llm',
        providerId: 'my-llm',
        modelId: 'vision-1',
        enabled: false,
      },
      { type: 'model_binding_deleted', module: 'memory-llm' },
    ]);
    events.length = 0;

    // Deleting an already-empty binding is a no-op and emits nothing.
    bindings.delete('memory-llm');
    expect(events).toEqual([]);

    // Re-enabling, re-binding, and deleting the custom provider emits provider_deleted + cascade unbind.
    llm.setModelEnabled('my-llm', 'vision-1', true);
    bindings.set('memory-llm', 'my-llm', 'vision-1');
    events.length = 0;
    llm.delete('my-llm');
    expect(events).toEqual([
      { type: 'provider_deleted', modality: 'llm', providerId: 'my-llm' },
      { type: 'model_binding_deleted', module: 'memory-llm' },
    ]);
  });

  it('emits TTS voice upsert, delete, and character-clear events and isolates emit sink failures', async () => {
    const db = openProfileDb();
    const events: ProviderEvent[] = [];
    const tts = new TTSProviderService(db, { emit: (event) => events.push(event) });
    tts.init();

    const voice = tts.setManualVoice('ema', 'siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', 'speech:ema:1');
    expect(events).toEqual([{ type: 'tts_voice_upserted', voice }]);
    events.length = 0;

    await tts.deleteVoice({
      characterName: 'ema',
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
    });
    expect(events).toEqual([
      {
        type: 'tts_voice_deleted',
        characterName: 'ema',
        providerId: 'siliconflow',
        modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      },
    ]);
    events.length = 0;

    tts.setManualVoice('ema', 'siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', 'speech:ema:2');
    events.length = 0;
    tts.deleteVoicesByCharacter('ema');
    expect(events).toEqual([{ type: 'tts_voices_cleared', characterName: 'ema' }]);
    events.length = 0;
    // Second clear deletes 0 rows and emits nothing.
    tts.deleteVoicesByCharacter('ema');
    expect(events).toEqual([]);

    // Sink exceptions never break committed writes.
    const throwingEmbed = new EmbedProviderService(db, {
      emit: () => {
        throw new Error('sink error');
      },
    });
    throwingEmbed.init();
    const model = throwingEmbed.createModel('openai', { id: 'text-embedding-3-small', dim: 1536 });
    expect(model.id).toBe('text-embedding-3-small');
    expect(throwingEmbed.listModels('openai')).toHaveLength(1);
  });
});
