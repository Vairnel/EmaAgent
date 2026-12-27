import type { TTSErrorCode } from './errors.js';
import type { TTSProtocol } from './types.js';

export type TTSCallStatus = 'completed' | 'failed' | 'cancelled';

/** Usage and outcome detail delivered once in finally to TTSRequest.onUsage. */
export interface TTSUsageDetail {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: TTSProtocol;
  readonly status: TTSCallStatus;
  /** Number of UTF-16 code units in request.text submitted for synthesis. */
  readonly characterCount: number;
  /** Delivered raw PCM16LE bytes excluding any WAV container headers. */
  readonly audioBytes: number;
  /** Synthesized audio duration in milliseconds derived from audioBytes and PCM format when available. */
  readonly audioDurationMs?: number;
  /** Elapsed milliseconds from synthesis start until the first PCM byte arrived. */
  readonly firstByteMs?: number;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly errorCode?: TTSErrorCode;
}
