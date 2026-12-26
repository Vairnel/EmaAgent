# STT

[English](README.md)

`@ema-agent/stt` 是 EmaAgent 底层的语音转文字 (STT) 传输包. 它直接通过 Node 原生 `fetch` (`multipart/form-data`) 调用兼容 OpenAI 的 `POST ${baseUrl}/audio/transcriptions` 接口 (覆盖 OpenAI, SiliconFlow, Groq, Fireworks, Together 以及本地 `whisper.cpp`, `faster-whisper-server`, Speaches), 返回转写文本以及可选的时间分段, 音频时长和 Token 用量.

本包没有任何内部工作区依赖和第三方 SDK 依赖. 运行要求 Node >= 22.

## 使用方式

```ts
import { createSTT, type STTConfig } from '@ema-agent/stt';

const config: STTConfig = {
  providerId: 'siliconflow',
  modelId: 'FunAudioLLM/SenseVoiceSmall',
  baseUrl: 'https://api.siliconflow.cn/v1',
  apiKey,
};

const transcribe = createSTT(config);
const result = await transcribe({
  audio: audioBytes,
  mimeType: 'audio/wav',
  filename: 'clip.wav',
  signal,
  onUsage: (detail) => {
    // 每次请求结束在 finally 里只触发一次, 含 providerId, modelId, status, audioBytes, audioSeconds, usage, durationMs 和 errorCode.
  },
});
```

## 核心约定

- **单一 OpenAI 兼容 multipart 协议**: 向 `POST ${baseUrl}/audio/transcriptions` 上传 `file` 和 `model` (以及可选 `language`, `prompt` 和 `config.extraBody` 表单字段). 自动剥离手动传入的 `Content-Type` 请求头以便 `fetch` 生成 multipart boundary, 且 `extraBody` 不会覆盖受保护的 `file` 和 `model`.
- **不强制指定 `response_format`**: OpenAI `gpt-4o-transcribe` 和 SiliconFlow `Qwen3-ASR` 都会对 `verbose_json` 返回 HTTP 400, 因此默认使用服务端原生 JSON 响应; 若响应包含 `segments`, `duration` 或 `usage`, 校验通过后原样透出.
- **MIME 清洗与文件名推导**: 自动剥离浏览器录音带的参数后缀 (如 `audio/webm;codecs=opus`), 优先使用调用方传入的 `filename`, 否则按 MIME 映射到常见音频后缀 (`wav`, `webm`, `mp3`, `ogg`, `flac`, `m4a`, `bin`).
- **同时兼容按秒和按 Token 记账**: 按 `usage.seconds` (`type: 'duration'`) -> 顶层 `duration` -> 最后一段 `segments` 结束时间的优先级提取 `audioSeconds`; 当 `gpt-4o-transcribe` 等模型返回 `usage.type === 'tokens'` 时同步提取 `STTTokenUsage`.
- **超时, 取消与 `onUsage`**: 内置默认超时 `STT_REQUEST_TIMEOUT_MS` (60,000 ms), 与外部 `request.signal` 合并 (`stt/timeout` 记为 `'failed'`, 调用方取消记为 `stt/aborted` / `'cancelled'`). HTTP 401/403 归类为 `stt/credentials`. `request.onUsage` 在 `finally` 中带异常捕获执行一次, 记账失败不影响转写结果.

## 本地验证

```sh
pnpm --filter @ema-agent/stt build
pnpm --filter @ema-agent/stt typecheck
pnpm --filter @ema-agent/stt test
```

单元测试通过拦截 `globalThis.fetch` 运行, 不会发起真实网络或付费 API 调用.
