# Storage

[中文](README-zh.md)

`@ema-agent/storage` is the SQLite persistence layer for EmaAgent, built on `better-sqlite3` and `drizzle-orm`. It owns database connections, numbered SQL migrations, pre-migration backup helpers, Drizzle table schemas, and single-table repositories.

This package has no internal workspace dependencies. Every SQL query in the repository belongs here; business stores coordinate cross-table rules and cascading deletes inside `db.transaction(...)`. Requires Node >= 22.

## Usage

Open a `Database`, check for pending migrations, run pre-migration backups before upgrading an existing file database, and pass `db` to repositories.

```ts
import {
  createPreMigrationBackup,
  Database,
  LLMModelsRepo,
  LLMProvidersRepo,
  prunePreMigrationBackups,
} from '@ema-agent/storage';

const db = new Database({ kind: 'profile', path: profileDbPath });

const pending = db.pendingMigrations();
if (pending && pending.fromVersion > 0) {
  // Abort startup if backup fails rather than migrating without a fallback copy.
  await createPreMigrationBackup(db, {
    directory: backupDir,
    fromVersion: pending.fromVersion,
    toVersion: pending.toVersion,
    onWarn,
  });
}

db.migrate();

if (pending && pending.fromVersion > 0) {
  await prunePreMigrationBackups(backupDir, 'profile', onWarn);
}

const providers = new LLMProvidersRepo(db);
const models = new LLMModelsRepo(db);

db.transaction(() => {
  models.deleteByProvider('custom-1');
  providers.deleteByProvider('custom-1');
});

db.close();
```

## Current Schemas and Repositories

| Database | Table | Repository | Primary Key / Constraints | Notes |
| --- | --- | --- | --- | --- |
| `profile` | `llm_providers` | `LLMProvidersRepo` | `(provider_id, protocol)`; partial unique index `idx_llm_providers_one_active` (`WHERE is_active = 1`) | Inactive rows preserve per-protocol URLs and parameters; `setActiveProtocol` clears the old active row first in a transaction |
| `profile` | `llm_models` | `LLMModelsRepo` | `(provider_id, id)`; `context_window > 0`, `source IN ('manual', 'remote')` | Stores manually added/edited models and user-enabled remote models; booleans cover `tools`, `image`, `audio`, `video`, `thinking`, `temperature` |
| `profile` | `embed_providers` | `EmbedProvidersRepo` | `provider_id`; `protocol IN ('openai', 'gemini')` | Single row per saved embedding provider (untouched built-ins stay in code defaults) |
| `profile` | `embed_models` | `EmbedModelsRepo` | `(provider_id, id)`; `dim > 0` | Manually configured embedding models with declared vector dimension |
| `profile` | `rerank_providers` | `RerankProvidersRepo` | `provider_id` | Single row per saved rerank provider (single `POST /rerank` protocol, no `protocol` column) |
| `profile` | `rerank_models` | `RerankModelsRepo` | `(provider_id, id)` | Manually configured rerank models |
| `profile` | `stt_providers` | `STTProvidersRepo` | `provider_id` | Single row per saved STT provider (single OpenAI-compatible `POST /audio/transcriptions` protocol, no `protocol` column) |
| `profile` | `stt_models` | `STTModelsRepo` | `(provider_id, id)` | Manually configured STT models |
| `profile` | `tts_providers` | `TTSProvidersRepo` | `provider_id`; `protocol IN ('siliconflow', 'dashscope', 'gpt-sovits')` | Single row per saved built-in TTS provider override (untouched built-ins stay in code defaults) |
| `profile` | `tts_models` | `TTSModelsRepo` | `(provider_id, id)` | Manually configured TTS models |
| `profile` | `tts_voices` | `TTSVoicesRepo` | `(character_name, provider_id, model_id)`; `source IN ('auto', 'manual')` | One persisted cloud TTS voice ID per character under a provider and model (auto-uploaded or manually entered) |
| `profile` | `provider_oauth_credentials` | `ProviderOAuthCredentialsRepo` | `provider_id` | Stores OAuth access/refresh tokens separately from provider protocol rows |
| `profile` | `model_bindings` | `ModelBindingsRepo` | `module`; `module IN ('memory-llm', 'narrative-llm', 'vision', 'narrative-embed', 'narrative-rerank', 'tts', 'stt')` | Maps each application module slot to a `(provider_id, model_id)` pair; modality is derived statically from `module` |
| `profile` | `settings` | `SettingsRepo` | `key` | Stores user setting overrides as raw JSON payloads; missing keys fall back to code defaults |
| `profile` | `skills` | `SkillsRepo` | `dir_name`; `market_source IS NULL OR market_source IN ('skillhub', 'clawhub')` | Stores global skill enablement and optional market install source keyed by portable folder name; disk `SKILL.md` owns metadata and content |

## Core Contracts

- **SQLite PRAGMAs and readonly safety**: Writable connections enable `journal_mode = WAL` and `synchronous = NORMAL`; readonly connections skip both so opening a non-WAL file (such as a standalone backup) does not fail with `SQLITE_READONLY`. Every connection sets `foreign_keys = OFF`, `busy_timeout = 5000`, `cache_size = -20000` (~20 MB), `temp_store = MEMORY`, and `mmap_size = 268435456` (256 MB virtual map, file databases only).
- **No SQL foreign keys**: Tables intentionally omit `FOREIGN KEY` / `REFERENCES ... ON DELETE CASCADE`. Business stores enforce cross-table invariants and cascading deletes explicitly inside `db.transaction(...)`.
- **Explicit column selection and internal timestamps**: Repositories never call bare `.select()`. Every query lists its required business columns and omits SQL-only `created_at` / `updated_at`. All write methods populate `createdAt` and `updatedAt` internally with `Date.now()` (`upsert` preserves the original `created_at`).
- **Pagination boundary**: Bounded configuration tables in `profile` return full lists without pagination. Unbounded growing tables added later in `data` and `narrative` must require bounded queries (prefer cursor + `limit` for append-heavy tables).
- **Synchronous numbered migrations**: SQL files under `migrations/<kind>/` follow `<version>_<name>.sql` (conventionally 4-digit zero-padded like `0001_initial.sql`, parsed by splitting on the first `_` with no digit ceiling). `db.migrate()` applies each file and its `PRAGMA user_version` update synchronously in one transaction, rejecting downgrades, version gaps, duplicate versions, and invalid filenames.
- **Separated backup orchestration**: `db.migrate()` never reads or writes backup files. `createPreMigrationBackup()` writes via SQLite online backup to a `.tmp` file, switches the copy to `journal_mode = DELETE` (single standalone file), and renames atomically; `prunePreMigrationBackups()` runs only after `db.migrate()` commits, keeping the 3 newest copies while ignoring unrelated files in the directory.
- **Build output includes migrations**: `build` copies `migrations/` into `dist/migrations/` so compiled and packaged builds locate SQL files beside `dist/engine/`.

## Verify

```sh
pnpm --filter @ema-agent/storage build
pnpm --filter @ema-agent/storage typecheck
pnpm --filter @ema-agent/storage test
```

Tests run against in-memory and temporary-directory SQLite databases and never touch user profiles.
