import type { UsageCapabilityColumn, UsageRecordStatusColumn } from '@ema-agent/storage';

export type UsageCapability = UsageCapabilityColumn;

export type UsageRecordStatus = UsageRecordStatusColumn;

export interface UsageRecord {
  id: string;
  sessionId: string | null;
  turnId: string | null;
  providerId: string;
  modelId: string;
  capability: UsageCapability;
  /** Outcome when the request ended; failed or cancelled calls may still have reported usage. */
  status: UsageRecordStatus;
  /** Total provider-reported input tokens (already includes cache read/write); rerank query+document tokens. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** Input tokens read from prompt cache; already included in inputTokens and must not be added again. */
  cacheReadInputTokens: number | null;
  /** Input tokens written to prompt cache; already included in inputTokens and must not be added again. */
  cacheWriteInputTokens: number | null;
  /**
   * Non-token usage paired with unit (never cost or wall-clock call latency).
   * TTS and STT record audio duration in seconds; null means unreported or not applicable, not zero or free.
   */
  quantity: number | null;
  /** Unit for quantity (for example 'second' for TTS/STT audio duration); null when unreported or not applicable. */
  unit: string | null;
  /** Wall-clock milliseconds from request start until response, stream completion, or error. */
  durationMs: number;
  errorCode: string | null;
  /** Request start Unix timestamp in milliseconds; persisted after completion and used for ordering. */
  createdAt: number;
}
