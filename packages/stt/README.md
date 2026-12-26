# STT

[中文](README-zh.md)

`@ema-agent/stt` is the low-level speech-to-text transport package for EmaAgent. It uploads an encoded audio clip via native `fetch` (`multipart/form-data`) to the OpenAI-compatible `POST ${baseUrl}/audio/transcriptions` API (used by OpenAI, SiliconFlow, Groq, Fireworks, Together, `whisper.cpp`, `faster-whisper-server`, and Speaches) and returns transcribed text with optional segments, audio duration, and token usage.

This package has no internal workspace dependencies and no external SDK dependencies. Requires Node >= 22.

## Usage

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
    // Runs once in finally with providerId, modelId, status, audioBytes, audioSeconds, usage, durationMs, and errorCode.
  },
});
```

## Core Contracts

- **Single OpenAI-compatible multipart protocol**: Posts `file` and `model` (plus optional `language`, `prompt`, and `config.extraBody` form fields) to `POST ${baseUrl}/audio/transcriptions`. Manual `Content-Type` headers are omitted so `fetch` generates the multipart boundary, and `extraBody` cannot overwrite `file` or `model`.
- **No forced `response_format`**: Leaves `response_format` unset by default because models such as OpenAI `gpt-4o-transcribe` and SiliconFlow `Qwen3-ASR` reject `verbose_json` with HTTP 400. When a provider returns `segments`, `duration`, or `usage`, they are validated and surfaced cleanly.
- **MIME normalization and filename inference**: Strips codec suffixes (such as `audio/webm;codecs=opus`) for the uploaded `Blob`, prefers explicit `request.filename` when provided, and otherwise infers an extension (`wav`, `webm`, `mp3`, `ogg`, `flac`, `m4a`, `bin`).
- **Dual usage accounting (duration and tokens)**: Extracts `audioSeconds` from `usage.seconds` (`type: 'duration'`), top-level `duration`, or the last segment end time, and extracts `STTTokenUsage` when token-metered models (such as `gpt-4o-transcribe`) return `usage.type === 'tokens'`.
- **Timeout, cancellation, and `onUsage`**: Enforces `STT_REQUEST_TIMEOUT_MS` (60,000 ms) combined with optional `request.signal` (`stt/timeout` -> `'failed'`, caller abort -> `stt/aborted` / `'cancelled'`). HTTP 401/403 maps to `stt/credentials`. `request.onUsage` fires once in `finally` inside a `try/catch` so accounting failures never break transcription results.

## Verify

```sh
pnpm --filter @ema-agent/stt build
pnpm --filter @ema-agent/stt typecheck
pnpm --filter @ema-agent/stt test
```

Tests mock `globalThis.fetch` and do not make live network or paid API calls.
