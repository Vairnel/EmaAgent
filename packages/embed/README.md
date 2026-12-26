# Embed

[中文](README-zh.md)

`@ema-agent/embed` is the low-level text embedding transport package for EmaAgent. It sends text batches via native `fetch` to OpenAI-compatible or Google Gemini embedding endpoints and returns ordered, L2-normalized vectors.

This package has no internal workspace dependencies and no external SDK dependencies. Callers (such as `@ema-agent/providers`) construct an `EmbedConfig` and pass it here. Requires Node >= 22.

## Usage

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
    // Runs once in finally with providerId, modelId, protocol, status, durationMs, errorCode, and usage.
  },
});
// result.embeddings[0] corresponds to texts[0]; result.dim is the shared vector dimension.
```

## Protocols

| Protocol | Endpoint | Auth Header | Notes |
| --- | --- | --- | --- |
| `openai` | `POST ${baseUrl}/embeddings` | `Authorization: Bearer <apiKey>` | Restores input order by `item.index`; merges `config.extraBody` last onto the request body; reads `usage.prompt_tokens` |
| `gemini` | `POST ${baseUrl}/${apiVersion}/models/${modelId}:batchEmbedContents` | `x-goog-api-key: <apiKey>` | Merges `config.extraBody` onto each `requests[i]` entry (for example `taskType` or `outputDimensionality`) |

## Core Contracts

- **Empty batch short-circuit**: `texts: []` returns `{ embeddings: [], dim: 0 }` without making an HTTP call or invoking `onUsage`. Empty strings inside a non-empty batch throw `EmbedError('embed/invalid_request')`.
- **Dimension check and L2 normalization**: Every vector in a non-empty response must share the same positive dimension and contain only finite numbers. Vectors with a finite nonzero L2 norm are normalized; zero vectors are left unchanged.
- **Timeout and cancellation**: Enforces `EMBED_REQUEST_TIMEOUT_MS` (60,000 ms) combined with optional `request.signal`. Timeouts raise `embed/timeout` (`status: 'failed'`); caller aborts raise `embed/aborted` (`status: 'cancelled'`).
- **Usage delivery**: `request.onUsage` fires once in `finally` with `EmbedUsageDetail` (`providerId`, `modelId`, `protocol`, `status`, `startedAt`, `durationMs`, optional `errorCode`, optional `usage`). Errors thrown inside `onUsage` are caught so accounting never fails a completed call.

## Verify

```sh
pnpm --filter @ema-agent/embed build
pnpm --filter @ema-agent/embed typecheck
pnpm --filter @ema-agent/embed test
```

Tests mock `globalThis.fetch` and do not make live network or paid API calls.
