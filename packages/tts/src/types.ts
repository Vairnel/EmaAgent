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

/** Local reference audio sample and transcript used by local synthesis or cloud voice enrollment. */
export interface TTSVoiceReference {
  readonly kind: 'reference';
  readonly audioPath: string;
  readonly promptText: string;
  readonly promptLanguage: string;
  /** Optional cloud registration slug (for example SiliconFlow customName); defaults to a random UUID. */
  readonly registrationName?: string;
}

/** Cloud-registered voice identifier bound to a specific provider and target model. */
export interface TTSProviderVoice {
  readonly kind: 'provider';
  readonly id: string;
}

export type TTSVoice = TTSVoiceReference | TTSProviderVoice;

/** Single text-to-speech synthesis request. Cloud voice enrollment is performed via TTS.prepareVoice(). */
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
 * Events yielded by TTS.speak().
 * Normal completion of the async iterable signals end of audio; totals and latency are reported to onUsage.
 */
export type TTSEvent =
  | ({ readonly type: 'audio_started' } & PCMAudioFormat)
  | {
      readonly type: 'audio_chunk';
      readonly bytes: Uint8Array<ArrayBufferLike>;
    };

/**
 * Reusable stateless TTS handle bound to one provider, protocol, and model.
 * Concurrent speak() calls are isolated and share no mutable connection state.
 */
export interface TTS {
  /** Uploads a local reference clip on cloud protocols, or returns it directly on local GPT-SoVITS. */
  prepareVoice(reference: TTSVoiceReference, signal?: AbortSignal): Promise<TTSVoice>;
  /** Streams frame-aligned signed PCM16LE events (one audio_started followed by one or more audio_chunk events). */
  speak(request: TTSRequest): AsyncIterable<TTSEvent>;
}
