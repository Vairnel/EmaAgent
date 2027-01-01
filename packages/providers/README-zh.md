# Providers

[English](README.md)

`@ema-agent/providers` 负责管理五个模态 (`llm`, `embed`, `rerank`, `stt`, `tts`) 的模型供应商, 凭证, 协议设置, 模型列表, 云端 TTS 音色绑定以及各业务模块的模型绑定, 并构造可直接调用的运行句柄 (`LLMStream`, `LLMComplete`, `Embed`, `Rerank`, `STT`, `TTS`).

所有 SQL 读写都通过 `@ema-agent/storage` 的仓库类操作 `profile.db`. 运行要求 Node >= 22.

## 使用方式

传入已经完成迁移的 `@ema-agent/storage` profile `Database`, 启动时对每个模态服务调用一次 `init()`, 再把五个模态服务组装给 `ModelBindingsService`.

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

## 服务入口与持久化表

| 服务类 | 内置供应商 | 核心操作 | `profile.db` 表 |
| --- | --- | --- | --- |
| `LLMProviderService` | 10 家 (`openai`, `anthropic`, `gemini`, `deepseek`, `kimi`, `zhipu`, `qwen`, `siliconflow`, `openrouter`, `ollama`) + 自定义 | 增删改查, `switchProtocol`, `fetchDevModels`, `fetchRemoteModels`, `validate`, `createStream`, `createCompletion` | `llm_providers`, `llm_models`, `provider_oauth_credentials` |
| `EmbedProviderService` | 6 家 (`openai`, `siliconflow`, `qwen`, `zhipu`, `gemini`, `ollama`) + 自定义 | 增删改查, `validate` (返回 `actualDim`), `createEmbed` | `embed_providers`, `embed_models`, `provider_oauth_credentials` |
| `RerankProviderService` | 3 家 (`siliconflow`, `cohere`, `jina`) + 自定义 | 增删改查, `validate`, `createRerank` | `rerank_providers`, `rerank_models`, `provider_oauth_credentials` |
| `STTProviderService` | 3 家 (`openai`, `siliconflow`, `groq`) + 自定义 | 增删改查, `validate` (0.5 秒静音 WAV 探活), `createSTT` | `stt_providers`, `stt_models`, `provider_oauth_credentials` |
| `TTSProviderService` | 3 家 (`siliconflow`, `dashscope`, `gpt-sovits`), 仅限内置 | `update`, 模型增删改查, 云端音色管理/`prepareVoice`/`refreshVoice`, `validate`, `createTTS` | `tts_providers`, `tts_models`, `tts_voices`, `provider_oauth_credentials` |
| `ModelBindingsService` | 无 | 7 个业务槽位的 `get`, `list`, `set`, `delete` | `model_bindings` |

## 核心约定

### 内置供应商懒入库

内置供应商的默认配置直接写在代码里. `init()` 将内置默认值加载到内存, 并用 SQLite 中实际存在的行覆盖它们; 从未修改过的内置供应商不会预先写入 `profile.db`. 只有当用户首次编辑内置供应商或切换其 LLM 协议时, 才按需落库. 内置供应商禁止删除 (`provider/builtin_protected`), 自定义供应商也不能复用内置 ID (`provider/already_exists`).

### LLM 协议切换, 远端模型发现与 `models.dev` 缓存

- **多协议切换**: 单个 LLM 供应商可支持多种协议 (`completions`, `responses`, `anthropic`, `gemini`). `switchProtocol()` 在单事务中切换当前激活协议, 同时保留非激活协议行, 切回时保留用户改过的 `baseUrl` 和协议开关. `update()` 不允许直接修改 `protocol.type`.
- **方案 A 模型持久化**: 手动添加或编辑过的模型 (`source: 'manual'`) 无论启用或禁用都会保留在 SQLite 中, 避免丢失手填参数. 通过 `fetchRemoteModels()` 发现的远端模型 (`source: 'remote'`) 仅在 `enabled: true` 时落库; 禁用远端模型时会删除 SQLite 行, 本次运行期内保留在内存中显示为禁用状态.
- **共享 `models.dev` 缓存**: `loadDevModelsFromFile()` 从本地 JSON 文件加载模块级 `devModelsCache`; `fetchDevModels()` 从 `models.dev/api.json` 拉取更新, 具备并发单飞复用, 30 秒响应头超时与 8 MiB 体积上限, 原子落盘后为远端 LLM 模型补全上下文与能力字段, 且绝不覆盖 `'manual'` 模型.
- **厂商思考字段钩子**: `LLMProvider.buildThinkingBody` 是仅后端使用的钩子 (`JSON.stringify()` 序列化给前端时会自动忽略), 用于在 Chat Completions 协议上把 `ThinkingMode` 映射为各家请求体字段; 用户填写的 `extraBody` 最后合并, 优先级最高.

### 手填模型模态 (`embed`, `rerank`, `stt`, `tts`)

- `embed`, `rerank`, `stt`, `tts` 的模型全部为 `source: 'manual'`, 不拉取远端模型列表.
- 这四个模态的 `validate()` 必须显式传入 `modelId` 发起真实探活 (`embed` 检测连通性并返回 `actualDim`; `rerank` 发起最小重排请求; `stt` 发送内存构造的 0.5 秒 16 kHz 单声道静音 WAV; `tts` 合成短句验证音频流出).
- `TTSProviderService` 只提供三个显式实现且支持参考音频音色克隆的内置协议 (`siliconflow`, `dashscope`, `gpt-sovits`); 用户直接编辑它们的凭证, `baseUrl`, 请求头, `extraBody` 和模型列表, 不支持新建任意自定义 TTS 供应商.

### 云端 TTS 音色管理 (`tts_voices`)

- 每个 `(characterName, providerId, modelId)` 最多持久化一条 `TTSCloudVoice` (`source: 'auto' | 'manual'`). 本地 GPT-SoVITS 不入库.
- 各厂商的音色上传与删除钩子 (`uploadVoice`, `deleteVoice`) 直接挂在 `TTSProvider` 上, 仅后端调用 (`gpt-sovits` 省略, `JSON.stringify()` 自动忽略).
- `prepareVoice()` 在本地协议直接返回 `TTSLocalVoice`; 在云端协议中, 若已有持久化记录则直接复用 (即使本地参考音频已删除或未传), 否则单飞调用 `provider.uploadVoice()` 上传并存为 `'auto'`.
- `refreshVoice()` 先上传并保存新 ID, 再尽力删除被替换的旧 `'auto'` 远端音色. `setManualVoice()` 用 `source: 'manual'` 覆盖该槽位. `invalidateAutoVoice()` 只清理 `'auto'` 行, 不会误删用户手填的云端音色 ID.
- 修改 TTS 供应商 API Key 不会清空 `tts_voices` (同账号/工作区轮换 Key 时已有云端音色依然有效). 若切换账号或地域导致 `tts/voice_not_found`, 调用方清理 `'auto'` 记录并重试一次, `'manual'` 记录则直接把错误暴露给用户.

### 业务模块绑定 (`model_bindings`) 与 Vision

- `ModelBindingsService` 管理 7 个固定业务槽位, 通过 `MODEL_BINDING_MODALITIES` 静态映射到 5 个模态:
  - `llm`: `'memory-llm'`, `'narrative-llm'`, `'vision'`
  - `embed`: `'narrative-embed'`
  - `rerank`: `'narrative-rerank'`
  - `stt`: `'stt'`
  - `tts`: `'tts'`
- Vision 直接复用 `LLMProviderService`, 不再重复维护独立供应商与模型表: `bindings.set('vision', providerId, modelId)` 要求目标 LLM 模型已启用且 `supportsImage === true`.
- `ModelBindingsService` 直接读库不做内存缓存 (表内最多 7 行). 各模态 store 在删除自定义供应商, 删除或禁用模型, 以及把 LLM 模型的 `supportsImage` 改为 `false` (仅解绑 `'vision'`) 时, 会在同一个 SQLite 事务里同步清除受影响的绑定行.

### 增量变更事件 (`ProviderEvent`)

全部六个服务都支持传入可选的 `emit?: (event: ProviderEvent) => void` 回调 (`LLMProviderServiceOptions`, `ProviderServiceOptions`, `ModelBindingsServiceOptions`). 每次写操作仅在 SQLite 提交且内存更新完成后推送对应的增量事件 (`provider_upserted`, `provider_deleted`, `provider_model_upserted`, `provider_model_enabled_changed`, `provider_model_deleted`, `provider_models_replaced`, `tts_voice_upserted`, `tts_voice_deleted`, `tts_voices_cleared`, `model_binding_updated`, 以及含连带解绑在内的 `model_binding_deleted`). 回调内部抛错会被隔离, 不会回滚已落库的数据.

## 本地验证

```sh
pnpm --filter "@ema-agent/providers..." build
pnpm --filter "@ema-agent/providers..." typecheck
pnpm --filter "@ema-agent/providers..." test
```

所有测试都使用内存 SQLite 和模拟 HTTP/WebSocket 边界, 不会触碰真实用户数据或产生真实 API 费用.
