import type { STTTokenUsage, STTUsageDetail } from './usage.js';

/** Static target settings fixed when creating an STT handle (POST ${baseUrl}/audio/transcriptions). */
export interface STTConfig {
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl: string;
  /** API key or bearer token. Local servers such as whisper.cpp or Speaches may omit it. */
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Optional extra multipart form fields appended to POST /audio/transcriptions.
   * Protected fields ('file', 'model') and nullish values are ignored; arrays expand into repeated fields.
   */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

export interface STTRequest {
  /** Complete encoded audio bytes in memory (for example WAV, WebM, MP3, OGG, M4A, FLAC). */
  readonly audio: Uint8Array;
  /** Audio MIME type used for the multipart file part and fallback extension inference. */
  readonly mimeType: string;
  /** Optional original filename taking precedence over the extension inferred from mimeType. */
  readonly filename?: string;
  /** Optional ISO-639-1 language hint (for example 'zh', 'en', 'ja'). Omit for automatic detection. */
  readonly language?: string;
  /** Optional glossary or context hint (supported by OpenAI, Groq, whisper.cpp; ignored by SenseVoiceSmall). */
  readonly prompt?: string;
  readonly signal?: AbortSignal;
  /**
   * Called once in finally after a transcription request completes, fails, or is cancelled.
   * Errors thrown inside this callback are caught so accounting failures never break transcription results.
   */
  readonly onUsage?: (detail: STTUsageDetail) => void;
}

export interface STTSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface STTResult {
  readonly text: string;
  readonly segments?: readonly STTSegment[];
  /** Audio duration in seconds when reported by the provider response. */
  readonly durationSeconds?: number;
  /** Token usage when reported by token-metered models such as OpenAI gpt-4o-transcribe. */
  readonly usage?: STTTokenUsage;
}

/** Uploads one encoded audio clip and returns its transcribed text with optional segments and usage. */
export type STT = (request: STTRequest) => Promise<STTResult>;
