import type { TTSUsageDetail } from './usage.js';

/** Explicitly supported TTS transport protocols with reference-audio voice cloning support. */
export type TTSProtocol = 'siliconflow' | 'dashscope' | 'gpt-sovits';

/** Static target and protocol settings fixed when creating a TTS handle. */
export interface TTSConfig {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: TTSProtocol;
  readonly baseUrl: string;
  /** API key or bearer token. Local GPT-SoVITS may omit it. */
  readonly apiKey?: string;
  /** Custom HTTP headers forwarded to both HTTP requests and DashScope WebSocket handshakes. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Optional protocol synthesis overrides merged onto the outgoing request body or WS parameters.
   * Locked wire format fields (response_format/format/media_type) remain protected so PCM/WAV parsing stays intact.
   */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Interleaved signed PCM16LE audio stream format without any container header. */
export interface PCMAudioFormat {
  /** Samples per second per channel in Hz (8,000 to 192,000). */
  readonly sampleRate: number;
  /** 1 for mono, 2 for interleaved stereo (left then right per frame). */
  readonly channelCount: 1 | 2;
}

/** Origin of a cloud provider voice ID so errors and retry logic can distinguish auto uploads from manual IDs. */
export type TTSVoiceSource = 'auto' | 'manual';

/** Local voice clip and transcript passed directly to local synthesis protocols (such as GPT-SoVITS). */
export interface TTSLocalVoice {
  readonly kind: 'local';
  readonly audioPath: string;
  readonly promptText: string;
  readonly promptLanguage: string;
}

/** Cloud-registered voice identifier bound to a specific provider and target model. */
export interface TTSProviderVoice {
  readonly kind: 'provider';
  readonly id: string;
  /** 'auto' = uploaded from local reference audio; 'manual' = user-entered cloud voice ID. */
  readonly source: TTSVoiceSource;
}

export type TTSVoice = TTSLocalVoice | TTSProviderVoice;

/** Single text-to-speech synthesis request. Cloud voice upload and management live in @ema-agent/providers. */
export interface TTSRequest {
  readonly text: string;
  readonly voice: TTSVoice;
  readonly speed?: number;
  readonly signal?: AbortSignal;
  /**
   * Called once in finally after synthesis completes, fails, or is cancelled.
   * Errors thrown inside this callback are caught so accounting failures never break audio delivery.
   */
  readonly onUsage?: (detail: TTSUsageDetail) => void;
}

/**
 * Events yielded by a TTS handle.
 * Normal completion of the async iterable signals end of audio; totals and latency are reported to onUsage.
 */
export type TTSEvent =
  | ({ readonly type: 'audio_started' } & PCMAudioFormat)
  | {
      readonly type: 'audio_chunk';
      readonly bytes: Uint8Array<ArrayBufferLike>;
    };

/**
 * Reusable stateless TTS function bound to one provider, protocol, and model.
 * Streams frame-aligned signed PCM16LE events (one audio_started followed by one or more audio_chunk events).
 * Concurrent calls are isolated and share no mutable connection state.
 */
export type TTS = (request: TTSRequest) => AsyncIterable<TTSEvent>;
