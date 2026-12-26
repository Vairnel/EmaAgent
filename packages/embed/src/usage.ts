import type { EmbedErrorCode } from './errors.js';
import type { EmbedProtocolType } from './types.js';

export type EmbedCallStatus = 'completed' | 'failed' | 'cancelled';

/** Input token count reported by the embedding API (omitted when the API does not report usage). */
export interface EmbedTokenUsage {
  readonly inputTokens: number;
}

/** Usage and outcome detail delivered once in finally to EmbedRequest.onUsage. */
export interface EmbedUsageDetail {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: EmbedProtocolType;
  readonly status: EmbedCallStatus;
  readonly usage?: EmbedTokenUsage;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly errorCode?: EmbedErrorCode;
}
