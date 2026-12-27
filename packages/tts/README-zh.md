# TTS

[English](README.md)

`@ema-agent/tts` 是 EmaAgent 底层的文字转语音 (TTS) 传输包. 它负责基于本地参考音频准备角色音色, 并在显式枚举支持的克隆协议上流式输出经过帧对齐的 signed PCM16LE 音频事件 (`audio_started` 后接一段或多段 `audio_chunk`).

本包没有任何内部工作区依赖, 唯一的运行时依赖是 `ws` (Node 内置 WebSocket 不支持 DashScope 必需的自定义 `Authorization` 握手请求头). 运行要求 Node >= 22.

## 使用方式

```ts
import { createTTS, type TTSConfig, type TTSVoiceReference } from '@ema-agent/tts';

const config: TTSConfig = {
  providerId: 'gpt-sovits',
  modelId: 'local',
  protocol: 'gpt-sovits',
  baseUrl: 'http://127.0.0.1:9880',
};

const tts = createTTS(config);
const reference: TTSVoiceReference = {
  kind: 'reference',
  audioPath: '/path/to/voice.wav',
  promptText: 'Hello there',
  promptLanguage: 'en',
};

const voice = await tts.prepareVoice(reference, signal);
for await (const event of tts.speak({ text: 'Welcome back.', voice, signal, onUsage })) {
  // 依次消费 audio_started (采样率/声道数) 和完整帧 audio_chunk 字节块.
}
```

## 支持的协议

| 协议 | `prepareVoice` | `speak` |
| --- | --- | --- |
| `'siliconflow'` | `POST ${baseUrl}/uploads/audio/voice` (multipart 上传, 上限 25 MiB) -> 返回云端声音 URI | `POST ${baseUrl}/audio/speech` 流式拉取裸 PCM (默认 24 kHz 单声道) |
| `'dashscope'` (CosyVoice: `cosyvoice*`) | `POST ${httpBaseUrl}/api/v1/services/audio/tts/customization` (`voice-enrollment`) | Task WebSocket `${wsBaseUrl}/api-ws/v1/inference/` 接收二进制 PCM 帧 |
| `'dashscope'` (Qwen TTS: `qwen*tts*`) | `POST ${httpBaseUrl}/api/v1/services/audio/tts/customization` (`qwen-voice-enrollment`) | Realtime WebSocket `${wsBaseUrl}/api-ws/v1/realtime` 接收 base64 PCM |
| `'gpt-sovits'` | 原样返回本地 `TTSVoiceReference` | `POST ${baseUrl}/tts` 流式解析 RIFF WAV 头并拆成对齐的 PCM16LE 帧 |

## 核心约定

- **统一无状态句柄**: `createTTS(config)` 返回 `{ prepareVoice, speak }`. 每次 `speak()` 各自建立独立 HTTP / WebSocket 请求、不共享可变状态, 上层 (`@ema-agent/speech`) 可以按需串行或并发调用而不串台.
- **对齐的 PCM16LE 事件流**: 每条流先交付一次 `audio_started` (`sampleRate` 8,000-192,000 Hz, `channelCount` 为 1 或 2), 再交付一段或多段完整帧的 `audio_chunk` (单块上限 8 KiB, 单次合成总上限 16 MiB). 异步迭代正常结束即表示音频输出完成; 尾部残帧或空音频统一抛 `tts/invalid_response`.
- **云端失效音色识别**: 供应商明确返回注册音色不存在或已失效时, 归类为 `tts/voice_not_found`, 供上层持久化缓存清理失效 ID 并重传一次.
- **安全的 `extraBody` 与 `headers` 透传**: 自定义请求头同时透传到 HTTP 和 DashScope WebSocket 握手头 (如 `X-DashScope-WorkSpace`). `extraBody` 合并进各协议合成参数, 同时锁死用于解码的响应格式字段 (`response_format`, `format`, `media_type`); 若在裸 PCM 协议里通过 `extraBody.sample_rate` 覆盖采样率, `audio_started.sampleRate` 会同步更新避免变声.
- **超时, 取消与 `onUsage`**: 内置 `TTS_VOICE_PREPARE_TIMEOUT_MS` (60,000 ms) 与 `TTS_SYNTHESIS_TIMEOUT_MS` (120,000 ms), 与外部 `signal` 合并 (`tts/timeout` 记为 `'failed'`, 外部取消或消费方提前 `break` 记为 `tts/aborted` / `'cancelled'`). `request.onUsage` 在 `finally` 里带异常捕获执行一次, 汇报 `characterCount`, `audioBytes`, `audioDurationMs`, `firstByteMs`, `durationMs` 与 `errorCode`.
- **WAV 辅助函数**: 导出 `packPCMWav(chunks, format)` 与 `createPCMWavHeader(format, pcmByteSize)` 供上层归档和试听复用.

## 本地验证

```sh
pnpm --filter @ema-agent/tts build
pnpm --filter @ema-agent/tts typecheck
pnpm --filter @ema-agent/tts test
```

单元测试使用拦截 `fetch`、临时目录参考音频和本地随机端口 `WebSocketServer`, 不会发起真实付费 API 调用.
