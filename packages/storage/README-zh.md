# Storage

[English](README.md)

`@ema-agent/storage` 是 EmaAgent 的 SQLite 持久化包, 基于 `better-sqlite3` 和 `drizzle-orm` 实现. 它负责数据库连接管理, 编号 SQL 迁移, 升级前备份工具, Drizzle 表结构定义以及纯单表仓库 (Repository).

本包没有任何内部工作区依赖. 整个仓库的 SQL 语句都收口在这里; 跨表一致性校验和级联删除由上层业务 store 在 `db.transaction(...)` 里显式完成. 运行要求 Node >= 22.

## 使用方式

打开 `Database` 后先检查是否有待执行的迁移; 对已有文件库升级前先做备份, 再同步执行迁移, 迁移提交后再清理旧备份.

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
  // 备份失败时直接中断启动, 不要在没有退路的情况下继续迁移.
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

## 当前表结构与仓库

| 数据库 | 表名 | 仓库类 | 主键与约束 | 说明 |
| --- | --- | --- | --- | --- |
| `profile` | `llm_providers` | `LLMProvidersRepo` | `(provider_id, protocol)`; 部分唯一索引 `idx_llm_providers_one_active` (`WHERE is_active = 1`) | 非激活行保留该协议下的 URL 与参数; `setActiveProtocol` 在事务内先清除旧激活标记再激活目标行 |
| `profile` | `llm_models` | `LLMModelsRepo` | `(provider_id, id)`; `context_window > 0`, `source IN ('manual', 'remote')` | 只持久化手填/编辑过的模型和用户开启的远端模型; 布尔能力列覆盖 `tools`, `image`, `audio`, `video`, `thinking`, `temperature` |
| `profile` | `embed_providers` | `EmbedProvidersRepo` | `provider_id`; `protocol IN ('openai', 'gemini')` | 每个改过或自定义的向量供应商占一行 (未改过的内置默认值不入库) |
| `profile` | `embed_models` | `EmbedModelsRepo` | `(provider_id, id)`; `dim > 0` | 手填的向量模型及其声明维度 |
| `profile` | `rerank_providers` | `RerankProvidersRepo` | `provider_id` | 每个改过或自定义的重排供应商占一行 (单一 `POST /rerank` 协议, 无 `protocol` 列) |
| `profile` | `rerank_models` | `RerankModelsRepo` | `(provider_id, id)` | 手填的重排模型 |
| `profile` | `stt_providers` | `STTProvidersRepo` | `provider_id` | 每个改过或自定义的 STT 供应商占一行 (单一 OpenAI 兼容 `POST /audio/transcriptions` 协议, 无 `protocol` 列) |
| `profile` | `stt_models` | `STTModelsRepo` | `(provider_id, id)` | 手填的 STT 模型 |
| `profile` | `tts_providers` | `TTSProvidersRepo` | `provider_id`; `protocol IN ('siliconflow', 'dashscope', 'gpt-sovits')` | 每个改过的内置 TTS 供应商占一行 (未改过的内置默认值不入库) |
| `profile` | `tts_models` | `TTSModelsRepo` | `(provider_id, id)` | 手填的 TTS 模型 |
| `profile` | `tts_voices` | `TTSVoicesRepo` | `(character_name, provider_id, model_id)`; `source IN ('auto', 'manual')` | 每个角色在指定 TTS 供应商和模型下的唯一云端音色 ID (自动上传或手动填写) |
| `profile` | `provider_oauth_credentials` | `ProviderOAuthCredentialsRepo` | `provider_id` | 单独存储每个供应商的 OAuth 访问与刷新凭证 |
| `profile` | `model_bindings` | `ModelBindingsRepo` | `module`; `module IN ('memory-llm', 'narrative-llm', 'vision', 'narrative-embed', 'narrative-rerank', 'tts', 'stt')` | 将每个业务模块槽位绑定到 `(provider_id, model_id)`; 所属模态由 `module` 静态决定 |
| `profile` | `settings` | `SettingsRepo` | `key` | 以原始 JSON 字符串保存用户设置覆盖值; 表中不存在的键回退到代码默认值 |
| `profile` | `skills` | `SkillsRepo` | `dir_name`; `market_source IS NULL OR market_source IN ('skillhub', 'clawhub')` | 按可移植的目录名保存全局技能开关与可选市场安装来源; 磁盘 `SKILL.md` 拥有元信息与正文 |

## 核心约定

- **SQLite PRAGMA 与只读安全**: 可写连接开启 `journal_mode = WAL` 和 `synchronous = NORMAL`; `readonly: true` 连接跳过这两项, 避免只读打开非 WAL 文件 (如独立备份文件) 时触发 `SQLITE_READONLY`. 所有连接统一设置 `foreign_keys = OFF`, `busy_timeout = 5000`, `cache_size = -20000` (约 20 MB), `temp_store = MEMORY`; 非内存文件库额外开启 `mmap_size = 268435456` (256 MB 虚拟映射).
- **不使用 SQL 外键**: 所有表故意不写 `FOREIGN KEY` / `REFERENCES ... ON DELETE CASCADE`. 跨表依赖和级联删除统一在业务 store 的 `db.transaction(...)` 中显式执行.
- **显式字段查询与内部时间戳**: 所有仓库禁止裸 `.select()`, 必须显式列举业务需要的字段并省略只留给 SQL 的 `created_at` / `updated_at`. 所有写方法内部用 `Date.now()` 自动填充时间戳 (`upsert` 更新时保留原 `created_at`).
- **分页边界**: `profile` 中的小规模配置表直接返回全量列表, 不强加分页; 后续加入 `data` 和 `narrative` 的持续增长表必须做受限分页查询 (追加型表优先用游标 + `limit`).
- **同步编号迁移**: `migrations/<kind>/` 下的 SQL 文件遵循 `<version>_<name>.sql` (约定 4 位补零如 `0001_initial.sql`, 代码按第一个 `_` 切出整数版本, 无位数上限). `db.migrate()` 同步按单文件单事务执行并更新 `PRAGMA user_version`, 拒绝降级, 跳号, 重复版本号与非法文件名.
- **迁移与备份解耦**: `db.migrate()` 本身不碰任何备份文件. `createPreMigrationBackup()` 通过 SQLite 在线备份写入 `.tmp` 文件并切为 `journal_mode = DELETE` 单文件后原子重命名; `prunePreMigrationBackups()` 只在 `db.migrate()` 成功提交后调用, 保留最新 3 份且绝不删目录内用户自放的文件.
- **构建产物自带迁移文件**: `build` 脚本会在编译后将 `migrations/` 复制到 `dist/migrations/`, 确保编译和打包产物都能从 `dist/engine/` 同级找到 SQL 文件.

## 本地验证

```sh
pnpm --filter @ema-agent/storage build
pnpm --filter @ema-agent/storage typecheck
pnpm --filter @ema-agent/storage test
```

测试全部使用内存库和临时目录文件库, 不会触碰真实用户数据.
