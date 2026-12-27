# TTS

[English](README.md)

`@ema-agent/tts` 是 EmaAgent 底层的文字转语音 (TTS) 传输包. 它接收已经准备好的 `TTSVoice` (`TTSLocalVoice` 或 `TTSProviderVoice`), 在显式枚举支持的协议上流式输出经过帧对齐的 signed PCM16LE 音频事件 (`audio_started` 后接一段或多段 `audio_chunk`). 云端音色的上传, 缓存和删除统一由 `@ema-agent/providers` 负责.

本包没有任何内部工作区依赖, 唯一的运行时依赖是 `ws` (Node 内置 WebSocket 不支持 DashScope 必需的自定义 `Authorization` 握手请求头). 运行要求 Node >= 22.

## 使用方式

```ts
import { createTTS, type TTSConfig, type TTSLocalVoice } from '@ema-agent/tts';

const config: TTSConfig = {
  providerId: 'gpt-sovits',
  modelId: 'local',
  protocol: 'gpt-sovits',
  baseUrl: 'http://127.0.0.1:9880',
};

const tts = createTTS(config);
const voice: TTSLocalVoice = {
  kind: 'local',
  audioPath: '/path/to/voice.wav',
  promptText: 'Hello there',
  promptLanguage: 'en',
};

for await (const event of tts({ text: 'Welcome back.', voice, signal, onUsage })) {
  // 依次消费 audio_started (采样率/声道数) 和完整帧 audio_chunk 字节块.
}
```

## 支持的协议

| 协议 | 音色类型 | 传输方式 |
| --- | --- | --- |
| `'siliconflow'` | `TTSProviderVoice` (`kind: 'provider'`) | `POST ${baseUrl}/audio/speech` 流式拉取裸 PCM (默认 24 kHz 单声道) |
| `'dashscope'` (CosyVoice: `cosyvoice*`) | `TTSProviderVoice` (`kind: 'provider'`) | Task WebSocket `${wsBaseUrl}/api-ws/v1/inference/` 接收二进制 PCM 帧 |
| `'dashscope'` (Qwen TTS: `qwen*tts*`) | `TTSProviderVoice` (`kind: 'provider'`) | Realtime WebSocket `${wsBaseUrl}/api-ws/v1/realtime` 接收 base64 PCM |
| `'gpt-sovits'` | `TTSLocalVoice` (`kind: 'local'`) | `POST ${baseUrl}/tts` 流式解析 RIFF WAV 头并拆成对齐的 PCM16LE 帧 |

## 核心约定

- **单一无状态生成函数**: `createTTS(config)` 直接返回 `TTS = (request: TTSRequest) => AsyncIterable<TTSEvent>`. 每次调用各自建立独立 HTTP / WebSocket 请求、不共享可变状态, 上层 (`@ema-agent/speech`) 可以按需串行或并发调用而不串台.
- **对齐的 PCM16LE 事件流**: 每条流先交付一次 `audio_started` (`sampleRate` 8,000-192,000 Hz, `channelCount` 为 1 或 2), 再交付一段或多段完整帧的 `audio_chunk` (单块上限 8 KiB, 单次合成总上限 16 MiB). 异步迭代正常结束即表示音频输出完成; 尾部残帧或空音频统一抛 `tts/invalid_response`.
- **云端失效音色识别**: 供应商明确返回注册音色不存在或已失效时, 归类为 `tts/voice_not_found` (报错信息附带 `voice.source` 与 `voice.id`), 供 `@ema-agent/providers` 里的持久化缓存清理失效的 `'auto'` 记录并重传一次, 同时让 `'manual'` 绑定直接暴露错误.
- **安全的 `extraBody` 与 `headers` 透传**: 自定义请求头同时透传到 HTTP 和 DashScope WebSocket 握手头 (如 `X-DashScope-WorkSpace`). `extraBody` 合并进各协议合成参数, 同时锁死用于解码的响应格式字段 (`response_format`, `format`, `media_type`); 若在裸 PCM 协议里通过 `extraBody.sample_rate` 覆盖采样率, `audio_started.sampleRate` 会同步更新避免变声.
- **超时, 取消与 `onUsage`**: 内置 `TTS_SYNTHESIS_TIMEOUT_MS` (120,000 ms), 与外部 `signal` 合并 (`tts/timeout` 记为 `'failed'`, 外部取消或消费方提前 `break` 记为 `tts/aborted` / `'cancelled'`). `request.onUsage` 在 `finally` 里带异常捕获执行一次, 汇报 `characterCount`, `audioBytes`, `audioDurationMs`, `firstByteMs`, `durationMs` 与 `errorCode`.
- **WAV 辅助函数**: 导出 `packPCMWav(chunks, format)` 与 `createPCMWavHeader(format, pcmByteSize)` 供上层归档和试听复用.

## 本地验证

```sh
pnpm --filter @ema-agent/tts build
pnpm --filter @ema-agent/tts typecheck
pnpm --filter @ema-agent/tts test
```

单元测试使用拦截 `fetch` 和本地随机端口 `WebSocketServer`, 不会发起真实付费 API 调用.
