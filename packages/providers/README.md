# Providers

[中文](README-zh.md)

`@ema-agent/providers` manages model providers, credentials, protocol settings, configured models, cloud TTS voice bindings, and module-to-model bindings across all five modalities (`llm`, `embed`, `rerank`, `stt`, `tts`), then builds ready-to-call handles (`LLMStream`, `LLMComplete`, `Embed`, `Rerank`, `STT`, `TTS`).

All SQL persistence runs exclusively through `@ema-agent/storage` repositories against `profile.db`. Requires Node >= 22.

## Usage

Pass a migrated `profile` `Database` from `@ema-agent/storage`, call `init()` on each modality service once at startup, and wire `ModelBindingsService` with all five modality services.

```ts
import { Database } from '@ema-agent/storage';
import {
  EmbedProviderService,
  LLMProviderService,
  ModelBindingsService,
  RerankProviderService,
  STTProviderService,
  TTSProviderService,
} from '@ema-agent/providers';

const db = new Database({ kind: 'profile', path: profileDbPath });
db.migrate();

const llm = new LLMProviderService(db, { devModelsFilePath: devModelsCachePath, emit });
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

llm.update('siliconflow', { auth: { type: 'api_key', apiKey: 'sk-...' } });
llm.createModel('siliconflow', {
  id: 'Qwen/Qwen2.5-VL-72B-Instruct',
  contextWindow: 32_768,
  supportsImage: true,
});
bindings.set('vision', 'siliconflow', 'Qwen/Qwen2.5-VL-72B-Instruct');

const visionComplete = llm.createCompletion('siliconflow', 'Qwen/Qwen2.5-VL-72B-Instruct', 'off');
```

## Services and Stored Tables

| Service | Built-in Providers | Key Operations | `profile.db` Tables |
| --- | --- | --- | --- |
| `LLMProviderService` | 10 (`openai`, `anthropic`, `gemini`, `deepseek`, `kimi`, `zhipu`, `qwen`, `siliconflow`, `openrouter`, `ollama`) + custom | CRUD, `switchProtocol`, `fetchDevModels`, `fetchRemoteModels`, `validate`, `createStream`, `createCompletion` | `llm_providers`, `llm_models`, `provider_oauth_credentials` |
| `EmbedProviderService` | 6 (`openai`, `siliconflow`, `qwen`, `zhipu`, `gemini`, `ollama`) + custom | CRUD, `validate` (returns `actualDim`), `createEmbed` | `embed_providers`, `embed_models`, `provider_oauth_credentials` |
| `RerankProviderService` | 3 (`siliconflow`, `cohere`, `jina`) + custom | CRUD, `validate`, `createRerank` | `rerank_providers`, `rerank_models`, `provider_oauth_credentials` |
| `STTProviderService` | 3 (`openai`, `siliconflow`, `groq`) + custom | CRUD, `validate` (0.5 s silent WAV probe), `createSTT` | `stt_providers`, `stt_models`, `provider_oauth_credentials` |
| `TTSProviderService` | 3 (`siliconflow`, `dashscope`, `gpt-sovits`), built-in only | `update`, model CRUD, cloud voice CRUD/`prepareVoice`/`refreshVoice`, `validate`, `createTTS` | `tts_providers`, `tts_models`, `tts_voices`, `provider_oauth_credentials` |
| `ModelBindingsService` | N/A | `get`, `list`, `set`, `delete` across 7 module slots | `model_bindings` |

## Core Contracts

### Lazy built-in persistence

Built-in provider definitions live in code. `init()` loads them into memory and overlays only the rows that exist in SQLite; untouched built-ins are never pre-seeded into `profile.db`. Editing a built-in provider (or switching its LLM protocol) persists it lazily on demand. Built-in providers cannot be deleted (`provider/builtin_protected`), and custom providers cannot reuse a built-in ID (`provider/already_exists`).

### LLM protocols, remote discovery, and `models.dev` cache

- **Multi-protocol switching**: An LLM provider can support multiple protocols (`completions`, `responses`, `anthropic`, `gemini`). `switchProtocol()` switches the active protocol in one transaction while keeping inactive protocol rows in SQLite so custom `baseUrl` and protocol switches survive round-trips. `update()` rejects changing `protocol.type` directly.
- **Scheme A model persistence**: Hand-added or edited models (`source: 'manual'`) always stay in SQLite whether enabled or disabled so user edits are never lost. Remote models (`source: 'remote'`) discovered via `fetchRemoteModels()` persist in SQLite only while `enabled: true`; disabling a remote model deletes its SQLite row while keeping it visible in memory as disabled for the current session.
- **Shared `models.dev` cache**: `loadDevModelsFromFile()` hydrates the module-level `devModelsCache` from a local JSON file; `fetchDevModels()` refreshes it from `models.dev/api.json` with single-flight deduplication, a 30 s response-header timeout, and an 8 MiB payload cap, then atomically writes the cache file and re-enriches remote LLM models without overwriting `'manual'` models.
- **Vendor thinking hook**: `LLMProvider.buildThinkingBody` is a backend-only method (dropped automatically by `JSON.stringify()`) used to translate `ThinkingMode` into vendor-specific body fields on Chat Completions; user `extraBody` fields merge last and take precedence.

### Manual modalities (`embed`, `rerank`, `stt`, `tts`)

- Models in `embed`, `rerank`, `stt`, and `tts` are always `source: 'manual'` (no remote model listing).
- `validate()` requires an explicit `modelId` on these four modalities because they probe real endpoints (`embed` checks reachability and returns `actualDim`; `rerank` runs a minimal rerank request; `stt` sends an in-memory 0.5 s silent 16 kHz mono WAV; `tts` synthesizes a short sample).
- `TTSProviderService` exposes only the three explicitly implemented cloning-capable built-in protocols (`siliconflow`, `dashscope`, `gpt-sovits`); users edit credentials, `baseUrl`, headers, `extraBody`, and models on those built-ins rather than creating arbitrary custom TTS providers.

### Cloud TTS voices (`tts_voices`)

- At most one persisted `TTSCloudVoice` exists per `(characterName, providerId, modelId)` with `source: 'auto' | 'manual'`. Local GPT-SoVITS voices are never stored in SQLite.
- Vendor voice upload/deletion hooks (`uploadVoice`, `deleteVoice`) live directly on `TTSProvider` as backend-only methods (omitted on `gpt-sovits` and ignored by `JSON.stringify()`).
- `prepareVoice()` returns a local `TTSLocalVoice` directly on local protocols, returns any persisted cloud voice immediately on cloud protocols (even if the local reference clip was deleted or omitted), or single-flight uploads the local clip via `provider.uploadVoice()` and stores the resulting ID as `'auto'`.
- `refreshVoice()` uploads and saves the new voice ID before best-effort deleting a replaced `'auto'` remote voice ID. `setManualVoice()` overwrites the single slot with `source: 'manual'`. `invalidateAutoVoice()` clears only `'auto'` rows so manual cloud IDs are never wiped automatically.
- Updating a TTS provider's API key does not delete `tts_voices` rows (rotating a key within the same account/workspace keeps cloud voices valid). If an account or region change causes `tts/voice_not_found`, callers clear `'auto'` voices and retry once while `'manual'` voices surface the error directly.

### Module bindings (`model_bindings`) and Vision

- `ModelBindingsService` manages 7 fixed slots mapped statically to the 5 modalities via `MODEL_BINDING_MODALITIES`:
  - `llm`: `'memory-llm'`, `'narrative-llm'`, `'vision'`
  - `embed`: `'narrative-embed'`
  - `rerank`: `'narrative-rerank'`
  - `stt`: `'stt'`
  - `tts`: `'tts'`
- Vision reuses `LLMProviderService` directly rather than duplicating providers and models: `bindings.set('vision', providerId, modelId)` requires an enabled LLM model with `supportsImage === true`.
- `ModelBindingsService` reads `model_bindings` directly without an in-memory cache (at most 7 rows). Each modality store clears matching bindings in the same SQLite transaction whenever a custom provider is deleted, a model is deleted or disabled, or an LLM model has `supportsImage` turned off (which clears only `'vision'`).

### Incremental change events (`ProviderEvent`)

All six services accept an optional `emit?: (event: ProviderEvent) => void` callback (`LLMProviderServiceOptions`, `ProviderServiceOptions`, `ModelBindingsServiceOptions`). Every mutating operation emits incremental `ProviderEvent` payloads only after SQLite commits and memory updates complete (`provider_upserted`, `provider_deleted`, `provider_model_upserted`, `provider_model_enabled_changed`, `provider_model_deleted`, `provider_models_replaced`, `tts_voice_upserted`, `tts_voice_deleted`, `tts_voices_cleared`, `model_binding_updated`, `model_binding_deleted` including cascade unbinds). Listener errors are isolated and never roll back saved rows.

## Verify

```sh
pnpm --filter "@ema-agent/providers..." build
pnpm --filter "@ema-agent/providers..." typecheck
pnpm --filter "@ema-agent/providers..." test
```

All tests run against in-memory SQLite databases and mocked HTTP/WebSocket boundaries without touching user data or paid APIs.
