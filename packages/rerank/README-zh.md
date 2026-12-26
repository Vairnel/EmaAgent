# Rerank

[English](README.md)

`@ema-agent/rerank` 是 EmaAgent 底层的文档重排 (Rerank) 传输包. 它直接通过 Node 原生 `fetch` 调用通用的 `POST ${baseUrl}/rerank` 接口 (兼容 Cohere, SiliconFlow, Jina, DashScope 兼容端点, TEI 和 vLLM), 返回按分数降序排列的候选文档原始下标与得分.

本包没有任何内部工作区依赖和第三方 SDK 依赖. 运行要求 Node >= 22.

## 使用方式

```ts
import { createRerank, type RerankConfig } from '@ema-agent/rerank';

const config: RerankConfig = {
  providerId: 'siliconflow',
  modelId: 'BAAI/bge-reranker-v2-m3',
  baseUrl: 'https://api.siliconflow.cn/v1',
  apiKey,
};

const rerank = createRerank(config);
const result = await rerank({
  query: 'How does the story end?',
  documents: ['First candidate', 'Second candidate'],
  topK: 2,
  signal,
  onUsage: (detail) => {
    // 每次非空请求结束时在 finally 里只触发一次, 含 providerId, modelId, status, durationMs, errorCode 和 usage.
  },
});
// 每个 item.index 指向原始 request.documents 数组的下标.
```

## 核心约定

- **单一通用协议**: 固定发 `POST ${baseUrl}/rerank` (`{ model, query, documents, top_n }`, 最后合入可选 `config.extraBody`), 配置了 `apiKey` 时附带 `Authorization: Bearer <apiKey>`.
- **空文档与 `topK`**: 拒绝空白 `query`. `documents` 为空时直接返回 `{ results: [] }`, 不发 HTTP 请求也不触发 `onUsage`. `topK` 默认取 `Math.min(5, documents.length)` 且不超过文档数量.
- **保留原始分数与严格校验**: 同时兼容 `relevance_score` 和 `score`, 保持供应商原始分数尺度不做批内归一化; 拒绝越界/重复下标, 非有限分数或超出上限的条数; 同分时按原文档下标顺序稳定排列.
- **Token 用量与 `search_units` 隔离**: 读取 `meta.tokens.input_tokens` (及可选 `output_tokens`), 缺失时回退到 `usage.total_tokens`, 绝不将 `meta.billed_units.search_units` 当作 Token 数.
- **超时, 取消与 `onUsage`**: 内置默认超时 `RERANK_REQUEST_TIMEOUT_MS` (60,000 ms), 与外部 `request.signal` 合并 (`rerank/timeout` 记为 `'failed'`, 调用方取消记为 `rerank/aborted` / `'cancelled'`). `request.onUsage` 在 `finally` 中带异常捕获执行一次, 记账失败不影响重排结果.

## 本地验证

```sh
pnpm --filter @ema-agent/rerank build
pnpm --filter @ema-agent/rerank typecheck
pnpm --filter @ema-agent/rerank test
```

单元测试通过拦截 `globalThis.fetch` 运行, 不会发起真实网络或付费 API 调用.
