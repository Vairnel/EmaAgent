# LLM

[English](README.md)

`@ema-agent/llm` 是 EmaAgent 最底层的模型协议传输包. 它负责把统一的消息和工具定义通过 OpenAI, Anthropic 和 Google GenAI 官方 SDK 发给模型 API, 输出归一化的流事件或组装好的完整结果.

本包没有任何内部业务依赖, 不读写数据库. 由调用方 (如 `@ema-agent/providers`) 组装 `LLMConfig` 后调用本包. 运行要求 Node >= 22.

## 使用方式

先根据静态的 `LLMConfig` 创建可复用的调用函数, 再在每次请求时传入 `LLMRequest`. 每次调用发出一次模型请求.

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
    // 每次调用结束时在 finally 里只触发一次, 包含 status, durationMs, errorCode 和最终 usage.
  },
};

// 流式输出
const streamLLM = createLLMStream(config);
for await (const event of streamLLM(request)) {
  // text_delta, thinking_delta, thinking_completed, tool_call_delta, tool_call_completed, done
}

// 完整输出 (底层同样走流式收集)
const completeLLM = createLLMCompletion(config);
const completion = await completeLLM(request);
// completion.blocks, completion.stopReason, completion.usage
```

## 四协议对照

前两个协议名省去了 `openai-` 前缀 (`completions` 对应 OpenAI Chat Completions, `responses` 对应 OpenAI Responses).

| 协议 | 底层 SDK | 思考参数控制 | 支持的用户媒体 | 工具返回图片处理 | 协议注意点 |
| --- | --- | --- | --- | --- | --- |
| `completions` | `openai` (`chat.completions`) | 由调用方按供应商映射后塞进 `config.extraBody` | 文本, 图片, 音频 (`wav`/`mp3`) | 原地替换为明确的文字占位说明 | 按 `maxTokensField` 和 `includeStreamUsage` 发参; 无历史思考重放凭证 |
| `responses` | `openai` (`responses`) | 原生读取 `config.thinkingMode` -> `reasoning.effort` + 加密重放 | 文本, 图片, 文件 | 原生放入 `function_call_output.output` | 工具 schema 固定 `strict: false`; 同时读取 `cached_tokens` 和 `cache_write_tokens` |
| `anthropic` | `@anthropic-ai/sdk` (`messages.stream`) | 原生读取 `config.thinkingMode`: Claude 4.7+/5+ 走 `adaptive` + `output_config.effort`, 3.7-4.6 走 `budget_tokens` | 文本, 图片 (`jpeg`/`png`/`gif`/`webp`), 文件 (`pdf`/`text/plain`) | 原生放入 `tool_result.content` | 必须传 `maxOutputTokens`; `apiVersion >= '2026-10-21'` 省略 `temperature` (老版本开思考时固定 `1`); 自动合并相邻 user 消息 |
| `gemini` | `@google/genai` (`generateContentStream`) | 原生读取 `config.thinkingMode`: Gemini 3+ 走 `thinkingLevel` (`MINIMAL`..`XHIGH`), 2.5/2.0 走 `thinkingBudget` | 文本, 图片, 音频, 视频 (`video_data`/`video_url`), 文件 | 在 `functionResponse` 之后追加带调用 ID 标签的图片 | 自动剥离工具 schema 中的 `$schema`; 拒绝 `/openai` 兼容地址 |

## 核心约定

- **完整输出底层永远走流式**: `createLLMCompletion` 内部复用 `createLLMStream` 并按 `blockIndex` 拼出有序的 `AssistantBlock`. 这样可以避免大输出预算或长思考触发非流式超时拒收.
- **懒初始化, 客户端复用与零重试**: 工厂创建时浅拷贝 `config`, 首次请求才按需动态加载对应协议 SDK 并复用客户端 (并发首次请求共用同一次初始化). SDK 内置重试全部关闭 (`maxRetries: 0`), 重试策略交由调用方控制, 避免静默双倍扣费.
- **5 分钟空闲超时与用户取消分离**: `createLLMStream` 统一维护 `STREAM_IDLE_TIMEOUT_MS` (300,000 ms), 只在等待模型 API 吐出下一事件期间计时, 不算调用方处理事件的耗时. 超时抛出 `LLMIncompleteStreamError` (`status: 'failed'`); 触发 `request.signal` 或提前 `break` 退出迭代记为 `status: 'cancelled'`.
- **结束原因**: `LLMStopReason` 固定为 `'stop' | 'tool_call' | 'max_tokens' | 'content_filter'`.
- **用量上报**: 流事件只在终态 `'done'` 上带一次最终累计的 `LLMTokenUsage` (不再有独立的 `'usage'` 流事件). `request.onUsage` 在 `finally` 中只调用一次并交付 `LLMUsageDetail` (含 `providerId`, `modelId`, `protocol`, 可选 `thinkingMode`, `status`, `startedAt`, `durationMs`, 可选 `errorCode`, 走到 `'done'` 时含 `usage`). 回调内抛出的异常会被捕获, 不影响已完成的回复. `cacheReadInputTokens` 和 `cacheWriteInputTokens` 是 `inputTokens` 的子集.
- **历史思考块重放**: 只有当历史助手消息的 `modelIdentity` 与当前 `LLMConfig` 的 `providerId`, `modelId`, `protocol.type` 完全一致时, 才会重放 `ThinkingReplay`; 否则忽略思考块, 正文和工具调用照常保留.

## 错误分类

| 错误类 | `LLMErrorCode` | 触发时机与调用方处理建议 |
| --- | --- | --- |
| `LLMInputUnsupportedError` | `llm/input_unsupported` | 发请求前的本地预校验失败; 带 `messageIndex`, `blockIndex` 和安全摘要 `inputPreview` (不暴露 base64 原文) |
| `LLMContextWindowExceededError` | `llm/context_window_exceeded` | 本次请求总输入超过模型上下文窗口上限; 调用方可据此触发历史压缩后重试 |
| `LLMRequestTooLargeError` | `llm/request_too_large` | HTTP 413 请求体过大; 与上下文窗口超限严格区分, 应提示减少附件而不是压缩文本 |
| `LLMResponseError` | `llm/response_failed` | 模型 API 在 HTTP 或 SSE 中显式返回失败; 保留原样错误码 `rawErrorCode` 和推断的 `status` |
| `LLMToolArgumentsError` | `llm/tool_arguments_invalid_json` | 流式工具调用参数无法通过 `JSON.parse` 解析 |
| `LLMIncompleteStreamError` | `llm/incomplete_stream` | 流未收到终态事件即断开, 或触发 5 分钟空闲超时 |
| 取消错误 (`isAbortError`) | `llm/aborted` | 调用方触发 `request.signal` 或提前终止流迭代 |
| 其他错误 | `llm/server_error` | 未归类的 SDK, 网络或供应商异常 |

## 本地验证

```sh
pnpm --filter @ema-agent/llm build
pnpm --filter @ema-agent/llm typecheck
pnpm --filter @ema-agent/llm test
```

单元测试全部基于本地 SDK mock, 不会发起真实网络请求或付费 API 调用.
