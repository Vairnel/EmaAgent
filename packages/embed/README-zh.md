# Embed

[English](README.md)

`@ema-agent/embed` 是 EmaAgent 底层的文本向量 (Embedding) 传输包. 它直接通过 Node 原生 `fetch` 调用 OpenAI 兼容或 Google Gemini 向量接口, 返回按输入顺序排列并做过 L2 归一化的向量.

本包没有任何内部工作区依赖和第三方 SDK 依赖, 由调用方 (如 `@ema-agent/providers`) 组装 `EmbedConfig` 后调用. 运行要求 Node >= 22.

## 使用方式

```ts
import { createEmbed, type EmbedConfig } from '@ema-agent/embed';

const config: EmbedConfig = {
  providerId: 'openai',
  modelId: 'text-embedding-3-small',
  protocol: {
    type: 'openai',
    baseUrl: 'https://api.openai.com/v1',
  },
  apiKey,
};

const embed = createEmbed(config);
const result = await embed({
  texts: ['First passage', 'Second passage'],
  signal,
  onUsage: (detail) => {
    // 每次非空请求结束时在 finally 里只触发一次, 含 providerId, modelId, protocol, status, durationMs, errorCode 和 usage.
  },
});
// result.embeddings[0] 对应 texts[0]; result.dim 为所有向量统一的维度.
```

## 协议对照

| 协议 | 请求端点 | 认证请求头 | 说明 |
| --- | --- | --- | --- |
| `openai` | `POST ${baseUrl}/embeddings` | `Authorization: Bearer <apiKey>` | 按响应 `item.index` 还原输入顺序; 将 `config.extraBody` 最后合入请求体; 读取 `usage.prompt_tokens` |
| `gemini` | `POST ${baseUrl}/${apiVersion}/models/${modelId}:batchEmbedContents` | `x-goog-api-key: <apiKey>` | 将 `config.extraBody` 合入每个 `requests[i]` 条目 (如 `taskType` 或 `outputDimensionality`) |

## 核心约定

- **空批次短路**: `texts: []` 直接返回 `{ embeddings: [], dim: 0 }`, 不发 HTTP 请求也不触发 `onUsage`. 非空批次内包含空字符串会抛出 `EmbedError('embed/invalid_request')`.
- **维度校验与 L2 归一化**: 校验返回向量数与输入数一致, 所有向量拥有相同正维度且全为有限数; 有限非零范数向量做 L2 归一化, 零向量保持原样.
- **超时与取消分离**: 内置默认超时 `EMBED_REQUEST_TIMEOUT_MS` (60,000 ms), 与外部 `request.signal` 合并. 超时归类为 `embed/timeout` (`status: 'failed'`), 调用方取消归类为 `embed/aborted` (`status: 'cancelled'`).
- **用量回调**: `request.onUsage` 在 `finally` 中只调用一次并交付 `EmbedUsageDetail` (`providerId`, `modelId`, `protocol`, `status`, `startedAt`, `durationMs`, 可选 `errorCode`, 可选 `usage`). 回调内抛出的异常会被捕获, 不影响已完成的调用结果.

## 本地验证

```sh
pnpm --filter @ema-agent/embed build
pnpm --filter @ema-agent/embed typecheck
pnpm --filter @ema-agent/embed test
```

单元测试通过拦截 `globalThis.fetch` 运行, 不会发起真实网络或付费 API 调用.
