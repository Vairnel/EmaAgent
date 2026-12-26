import type { LLMErrorCode } from './errors.js';
import type { LLMProtocolType, ThinkingMode } from './types.js';

/** Execution outcome of one model call, tracked separately from LLMStopReason. */
export type LLMCallStatus = 'completed' | 'failed' | 'cancelled';

/** Cumulative token counts for one request. Cache read and write counts are subsets of inputTokens. */
export interface LLMTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
}

/** Full usage and outcome detail delivered to LLMRequest.onUsage once a model call terminates. */
export interface LLMUsageDetail {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: LLMProtocolType;
  readonly thinkingMode?: ThinkingMode;
  readonly status: LLMCallStatus;
  readonly usage?: LLMTokenUsage;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly errorCode?: LLMErrorCode;
}

export function createLLMTokenUsage(counts: {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens?: number | null;
  readonly cacheWriteInputTokens?: number | null;
}): LLMTokenUsage {
  const cacheReadInputTokens = optionalNonNegative(counts.cacheReadInputTokens);
  const cacheWriteInputTokens = optionalNonNegative(counts.cacheWriteInputTokens);
  return {
    inputTokens: nonNegative(counts.inputTokens),
    outputTokens: nonNegative(counts.outputTokens),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
  };
}

/**
 * Merges a newly reported cumulative usage frame into the known total and returns the non-negative delta.
 * Keeping the maximum prevents double-counting or negative deltas when a model API repeats or lowers counts.
 */
export function mergeLLMTokenUsage(
  current: LLMTokenUsage,
  reported: LLMTokenUsage,
): { usage: LLMTokenUsage; delta: LLMTokenUsage } {
  const currentInput = nonNegative(current.inputTokens);
  const currentOutput = nonNegative(current.outputTokens);
  const inputTokens = Math.max(currentInput, nonNegative(reported.inputTokens));
  const outputTokens = Math.max(currentOutput, nonNegative(reported.outputTokens));
  const cacheReadInputTokens = maxOptional(current.cacheReadInputTokens, reported.cacheReadInputTokens);
  const cacheWriteInputTokens = maxOptional(current.cacheWriteInputTokens, reported.cacheWriteInputTokens);

  return {
    usage: {
      inputTokens,
      outputTokens,
      ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
      ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    },
    delta: {
      inputTokens: inputTokens - currentInput,
      outputTokens: outputTokens - currentOutput,
      ...(cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: cacheReadInputTokens - nonNegative(current.cacheReadInputTokens ?? 0) }
        : {}),
      ...(cacheWriteInputTokens !== undefined
        ? { cacheWriteInputTokens: cacheWriteInputTokens - nonNegative(current.cacheWriteInputTokens ?? 0) }
        : {}),
    },
  };
}

export function hasLLMTokenUsage(usage: LLMTokenUsage): boolean {
  return usage.inputTokens > 0
    || usage.outputTokens > 0
    || (usage.cacheReadInputTokens ?? 0) > 0
    || (usage.cacheWriteInputTokens ?? 0) > 0;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function optionalNonNegative(value: number | null | undefined): number | undefined {
  return value === null || value === undefined ? undefined : nonNegative(value);
}

function maxOptional(
  current: number | undefined,
  reported: number | undefined,
): number | undefined {
  if (current === undefined && reported === undefined) return undefined;
  return Math.max(nonNegative(current ?? 0), nonNegative(reported ?? 0));
}
