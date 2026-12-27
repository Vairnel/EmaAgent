# TTS

[中文](README-zh.md)

`@ema-agent/tts` is the low-level text-to-speech transport package for EmaAgent. It prepares a character voice from a local reference audio clip and streams frame-aligned signed PCM16LE audio events (`audio_started` followed by `audio_chunk` events) across explicitly supported cloning protocols.

This package has no internal workspace dependencies. Its only runtime dependency is `ws` because Node's built-in WebSocket client does not support custom HTTP `Authorization` handshake headers required by DashScope. Requires Node >= 22.

## Usage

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
  // Consume audio_started (sampleRate, channelCount) followed by aligned audio_chunk bytes.
}
```

## Supported Protocols

| Protocol | `prepareVoice` | `speak` |
| --- | --- | --- |
| `'siliconflow'` | `POST ${baseUrl}/uploads/audio/voice` (multipart upload, max 25 MiB) -> returns cloud voice URI | `POST ${baseUrl}/audio/speech` streaming raw PCM (24 kHz mono by default) |
| `'dashscope'` (CosyVoice: `cosyvoice*`) | `POST ${httpBaseUrl}/api/v1/services/audio/tts/customization` (`voice-enrollment`) | Task WebSocket `${wsBaseUrl}/api-ws/v1/inference/` streaming binary PCM |
| `'dashscope'` (Qwen TTS: `qwen*tts*`) | `POST ${httpBaseUrl}/api/v1/services/audio/tts/customization` (`qwen-voice-enrollment`) | Realtime WebSocket `${wsBaseUrl}/api-ws/v1/realtime` streaming base64 PCM |
| `'gpt-sovits'` | Returns local `TTSVoiceReference` unchanged | `POST ${baseUrl}/tts` streaming RIFF WAV parsed into aligned PCM16LE frames |

## Core Contracts

- **Unified stateless handle**: `createTTS(config)` returns `{ prepareVoice, speak }`. Every `speak()` call creates its own HTTP/WebSocket request with zero shared mutable state, so callers (such as `@ema-agent/speech`) can run speech streams serially or concurrently without interference.
- **Aligned PCM16LE event contract**: Every stream emits one `audio_started` (`sampleRate` 8,000-192,000 Hz, `channelCount` 1 or 2) followed by one or more complete PCM16LE frame chunks (up to 8 KiB each, capped at 16 MiB total per call). Normal completion of the async iterable signals end of audio; incomplete trailing bytes or empty audio fail with `tts/invalid_response`.
- **Expired/missing cloud voice detection**: Explicit provider errors indicating a deleted or invalid registered voice ID classify as `tts/voice_not_found`, allowing higher-level persistent caches to drop the stale ID and re-enroll once.
- **Safe `extraBody` and `headers` forwarding**: Custom headers are forwarded to both HTTP requests and DashScope WebSocket handshakes (for example `X-DashScope-WorkSpace`). `extraBody` merges onto protocol synthesis parameters while keeping wire format fields (`response_format`, `format`, `media_type`) locked to PCM/WAV so audio parsing never breaks; if `extraBody.sample_rate` is overridden on raw-PCM protocols, `audio_started.sampleRate` stays synchronized.
- **Timeouts, cancellation, and `onUsage`**: Enforces `TTS_VOICE_PREPARE_TIMEOUT_MS` (60,000 ms) and `TTS_SYNTHESIS_TIMEOUT_MS` (120,000 ms) combined with caller `signal` (`tts/timeout` -> `'failed'`, caller abort or early `break` -> `tts/aborted` / `'cancelled'`). `request.onUsage` runs once in `finally` inside a `try/catch` with `characterCount`, `audioBytes`, `audioDurationMs`, `firstByteMs`, `durationMs`, and `errorCode`.
- **WAV helpers**: Exports `packPCMWav(chunks, format)` and `createPCMWavHeader(format, pcmByteSize)` for higher-level archiving and previews.

## Verify

```sh
pnpm --filter @ema-agent/tts build
pnpm --filter @ema-agent/tts typecheck
pnpm --filter @ema-agent/tts test
```

Tests run against mocked `fetch`, temporary local reference files, and a local ephemeral `WebSocketServer`; they do not call live paid APIs.
