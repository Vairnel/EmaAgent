import type { STTErrorCode } from './errors.js';

export type STTCallStatus = 'completed' | 'failed' | 'cancelled';

/** Token usage reported by multimodal transcription models such as OpenAI gpt-4o-transcribe. */
export interface STTTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens?: number;
  readonly audioInputTokens?: number;
  readonly textInputTokens?: number;
}

/** Usage and outcome detail delivered once in finally to STTRequest.onUsage. */
export interface STTUsageDetail {
  readonly providerId: string;
  readonly modelId: string;
  readonly status: STTCallStatus;
  /** Size of the uploaded audio payload in bytes. */
  readonly audioBytes: number;
  /** Audio duration in seconds when reported by the provider response (usage.seconds, duration, or segments). */
  readonly audioSeconds?: number;
  /** Present when the provider bills transcription by tokens (for example OpenAI gpt-4o-transcribe). */
  readonly usage?: STTTokenUsage;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly errorCode?: STTErrorCode;
}
