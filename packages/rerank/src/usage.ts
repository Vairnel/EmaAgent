import type { RerankErrorCode } from './errors.js';

export type RerankCallStatus = 'completed' | 'failed' | 'cancelled';

/** Token usage reported by the rerank API (never derived from billed_units.search_units). */
export interface RerankTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens?: number;
}

/** Usage and outcome detail delivered once in finally to RerankRequest.onUsage. */
export interface RerankUsageDetail {
  readonly providerId: string;
  readonly modelId: string;
  readonly status: RerankCallStatus;
  readonly usage?: RerankTokenUsage;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly errorCode?: RerankErrorCode;
}
