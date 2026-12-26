# LLM

[中文](README-zh.md)

`@ema-agent/llm` is the low-level model transport package for EmaAgent. It sends shared messages and tool definitions through the OpenAI, Anthropic, and Google GenAI SDKs, returning either normalized stream events or an assembled completion result.

This package has no internal business dependencies and does not access storage. Callers (such as `@ema-agent/providers`) build an `LLMConfig` and pass it here. Requires Node >= 22.

## Usage

Create a reusable handle from a static `LLMConfig`, then invoke it per `LLMRequest`. Each invocation runs one model request.

```ts
import {
  createLLMCompletion,
  createLLMStream,
  type LLMConfig,
  type LLMRequest,
} from '@ema-agent/llm';

const config: LLMConfig = {
  providerId: 'openai',
  modelId: 'gpt-5',
  protocol: {
    type: 'responses',
    baseUrl: 'https://api.openai.com/v1',
    store: false,
    reasoningSummary: 'auto',
    webSearch: false,
  },
  thinkingMode: 'medium',
  apiKey,
};

const request: LLMRequest = {
  system: [{ content: 'You are a helpful assistant.' }],
  messages: [{ role: 'user', content: 'Hello' }],
  signal,
  onUsage: (detail) => {
    // Runs once in finally with status, durationMs, errorCode, and final usage.
  },
};

// Streaming output
const streamLLM = createLLMStream(config);
for await (const event of streamLLM(request)) {
  // text_delta, thinking_delta, thinking_completed, tool_call_delta, tool_call_completed, done
}

// Complete output (always streams underneath)
const completeLLM = createLLMCompletion(config);
const completion = await completeLLM(request);
// completion.blocks, completion.stopReason, completion.usage
```

## Protocol Comparison

The first two protocol names omit the `openai-` prefix for brevity (`completions` = OpenAI Chat Completions, `responses` = OpenAI Responses).

| Protocol | SDK | Thinking Control | Supported User Media | Tool-Result Images | Protocol Notes |
| --- | --- | --- | --- | --- | --- |
| `completions` | `openai` (`chat.completions`) | Caller maps vendor fields into `config.extraBody` | text, image, audio (`wav`/`mp3`) | Replaced inline with an explicit text placeholder | Uses `maxTokensField` and `includeStreamUsage`; no historical thinking replay |
| `responses` | `openai` (`responses`) | Native `config.thinkingMode` -> `reasoning.effort` + encrypted replay | text, image, file | Native inside `function_call_output.output` | Tools use `strict: false`; reads `cached_tokens` and `cache_write_tokens` |
| `anthropic` | `@anthropic-ai/sdk` (`messages.stream`) | Native `config.thinkingMode`: `adaptive` + `output_config.effort` (Claude 4.7+/5+), `budget_tokens` (3.7-4.6) | text, image (`jpeg`/`png`/`gif`/`webp`), file (`pdf`/`text/plain`) | Native inside `tool_result.content` | Requires `maxOutputTokens`; omits `temperature` on `apiVersion >= '2026-10-21'` (forces `1` on legacy thinking); merges adjacent user turns |
| `gemini` | `@google/genai` (`generateContentStream`) | Native `config.thinkingMode`: `thinkingLevel` (`MINIMAL`..`XHIGH`, Gemini 3+), `thinkingBudget` (2.5/2.0) | text, image, audio, video (`video_data`/`video_url`), file | Appended right after `functionResponse` with call-ID label | Strips `$schema` from tool schemas; rejects `/openai` base URLs |

## Core Contracts

- **Completion always streams underneath**: `createLLMCompletion` runs `createLLMStream` internally and assembles ordered `AssistantBlock`s by `blockIndex`. This avoids non-streaming timeout rejections on large outputs or extended thinking.
- **Lazy client reuse and zero SDK retries**: Both factories copy `config` at creation and initialize the SDK client lazily on the first request (concurrent first calls share one initialization promise). SDK built-in retries are disabled (`maxRetries: 0`) so callers control retries and avoid silent double-billing.
- **5-minute idle timeout vs caller cancellation**: `createLLMStream` enforces `STREAM_IDLE_TIMEOUT_MS` (300,000 ms) only while waiting for the next event from the model API, not while the caller handles a yielded event. Idle timeout throws `LLMIncompleteStreamError` (`status: 'failed'`); aborting `request.signal` or breaking out of `for await` early marks the call `status: 'cancelled'`.
- **Stop reasons**: `LLMStopReason` is `'stop' | 'tool_call' | 'max_tokens' | 'content_filter'`.
- **Usage delivery**: `LLMStreamEvent` reports cumulative `LLMTokenUsage` once on the terminal `'done'` event (there is no separate `'usage'` stream event). `request.onUsage` fires once in `finally` with `LLMUsageDetail` (`providerId`, `modelId`, `protocol`, optional `thinkingMode`, `status`, `startedAt`, `durationMs`, optional `errorCode`, and `usage` when `'done'` was reached). Errors thrown inside `onUsage` are caught so accounting failures never break a completed reply. `cacheReadInputTokens` and `cacheWriteInputTokens` are subsets of `inputTokens`.
- **Thinking replay**: Historical thinking blocks (`ThinkingReplay`) are replayed only when the message's `modelIdentity` matches the active `LLMConfig` (`providerId`, `modelId`, and `protocol.type`); otherwise thinking blocks are ignored while text and tool calls remain usable.

## Error Classification

| Error Class | `LLMErrorCode` | When Thrown / Caller Action |
| --- | --- | --- |
| `LLMInputUnsupportedError` | `llm/input_unsupported` | Pre-flight check before any network call; includes `messageIndex`, `blockIndex`, and a safe `inputPreview` (never raw base64) |
| `LLMContextWindowExceededError` | `llm/context_window_exceeded` | Total request input exceeded the model context window; caller may compact history and retry |
| `LLMRequestTooLargeError` | `llm/request_too_large` | HTTP 413 payload-size limit; distinct from context overflow so callers reduce attached media instead of compacting text |
| `LLMResponseError` | `llm/response_failed` | Model API explicitly reported an error in HTTP or SSE; preserves `rawErrorCode` and inferred `status` |
| `LLMToolArgumentsError` | `llm/tool_arguments_invalid_json` | Streamed tool call arguments failed `JSON.parse` |
| `LLMIncompleteStreamError` | `llm/incomplete_stream` | Stream ended without a terminal event or hit the 5-minute idle timeout |
| Abort error (`isAbortError`) | `llm/aborted` | Caller aborted via `request.signal` or exited iteration early |
| Any other error | `llm/server_error` | Unclassified SDK, network, or provider failure |

## Verify

```sh
pnpm --filter @ema-agent/llm build
pnpm --filter @ema-agent/llm typecheck
pnpm --filter @ema-agent/llm test
```

Tests run against mocked SDK clients and do not make live network or paid API calls.
