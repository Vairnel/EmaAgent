# Rerank

[中文](README-zh.md)

`@ema-agent/rerank` is the low-level document reranking transport package for EmaAgent. It sends a query and candidate texts via native `fetch` to the standard `POST ${baseUrl}/rerank` API (used by Cohere, SiliconFlow, Jina, DashScope compatible endpoints, TEI, and vLLM) and returns scored original document indices sorted descending.

This package has no internal workspace dependencies and no external SDK dependencies. Requires Node >= 22.

## Usage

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
    // Runs once in finally with providerId, modelId, status, durationMs, errorCode, and usage.
  },
});
// Each item.index points back into the original request.documents array.
```

## Core Contracts

- **Single standard protocol**: Uses `POST ${baseUrl}/rerank` with `{ model, query, documents, top_n }` (merging optional `config.extraBody` last) and `Authorization: Bearer <apiKey>` when an API key is set.
- **Empty candidates and `topK`**: Rejects blank `query`. When `documents` is empty, returns `{ results: [] }` without making an HTTP call or invoking `onUsage`. `topK` defaults to `Math.min(5, documents.length)` and is capped at `documents.length`.
- **Score preservation and validation**: Accepts `relevance_score` or `score`, keeps the provider's raw score scale without per-batch rescaling, rejects out-of-range/duplicate indices, non-finite scores, or over-limit result counts, and breaks equal-score ties by original document index.
- **Token usage without `search_units`**: Reads `meta.tokens.input_tokens` (and optional `output_tokens`), falling back to `usage.total_tokens`. Never treats `meta.billed_units.search_units` as tokens.
- **Timeout, cancellation, and `onUsage`**: Enforces `RERANK_REQUEST_TIMEOUT_MS` (60,000 ms) combined with optional `request.signal` (`rerank/timeout` -> `'failed'`, caller abort -> `rerank/aborted` / `'cancelled'`). `request.onUsage` fires once in `finally` inside a `try/catch` so accounting failures never break rerank results.

## Verify

```sh
pnpm --filter @ema-agent/rerank build
pnpm --filter @ema-agent/rerank typecheck
pnpm --filter @ema-agent/rerank test
```

Tests mock `globalThis.fetch` and do not make live network or paid API calls.
