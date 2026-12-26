import { getRerankErrorCode, isAbortError, RerankError } from './errors.js';
import type { Rerank, RerankConfig, RerankItem, RerankResult } from './types.js';
import type { RerankCallStatus, RerankTokenUsage } from './usage.js';

export { getRerankErrorCode, isAbortError, RerankError } from './errors.js';
export type { RerankErrorCode } from './errors.js';
export type {
  Rerank,
  RerankConfig,
  RerankItem,
  RerankRequest,
  RerankResult,
} from './types.js';
export type { RerankCallStatus, RerankTokenUsage, RerankUsageDetail } from './usage.js';

/** Default per-request timeout protecting callers that do not supply a tighter AbortSignal. */
export const RERANK_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_TOP_K = 5;

/**
 * Creates a reusable Rerank handle speaking the standard Cohere/SiliconFlow/Jina POST ${baseUrl}/rerank format.
 */
export function createRerank(config: RerankConfig): Rerank {
  const modelId = config.modelId.trim();
  if (!modelId) {
    throw new RerankError('rerank/invalid_request', 'Rerank modelId must not be empty');
  }
  const baseUrl = config.baseUrl.trim().replace(/\/+$/u, '');
  if (!baseUrl) {
    throw new RerankError('rerank/invalid_request', 'Rerank baseUrl must not be empty');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...config.headers,
  };
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }
  const extraBody = config.extraBody ? { ...config.extraBody } : undefined;

  return async (request) => {
    if (!request.query.trim()) {
      throw new RerankError('rerank/invalid_request', 'Rerank query must not be empty');
    }
    if (request.documents.length === 0) {
      return { results: [] };
    }
    const topK = resolveTopK(request.topK, request.documents.length);

    const startedAt = Date.now();
    let status: RerankCallStatus = 'completed';
    let errorCode: ReturnType<typeof getRerankErrorCode> | undefined;
    let finalUsage: RerankTokenUsage | undefined;

    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), RERANK_REQUEST_TIMEOUT_MS);
    const effectiveSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      request.signal?.throwIfAborted();
      const raw = await sendRerankRequest(
        `${baseUrl}/rerank`,
        headers,
        {
          model: modelId,
          query: request.query,
          documents: request.documents,
          top_n: topK,
          ...extraBody,
        },
        effectiveSignal,
      );
      validateResponse(raw, request.documents.length, topK);
      finalUsage = raw.usage;

      // Sort descending by score; break ties by original document index for deterministic output.
      return {
        results: [...raw.results]
          .sort((left, right) => right.score - left.score || left.index - right.index)
          .slice(0, topK),
        ...(raw.usage ? { usage: raw.usage } : {}),
      };
    } catch (error) {
      let finalError: unknown = error;
      if (timeoutController.signal.aborted && !request.signal?.aborted) {
        finalError = new RerankError(
          'rerank/timeout',
          `Rerank request timed out after ${RERANK_REQUEST_TIMEOUT_MS}ms`,
          undefined,
          { cause: error },
        );
      }
      const aborted = isAbortError(finalError, request.signal);
      status = aborted ? 'cancelled' : 'failed';
      errorCode = getRerankErrorCode(finalError, request.signal);
      throw finalError;
    } finally {
      clearTimeout(timeoutId);
      if (request.onUsage) {
        try {
          request.onUsage({
            providerId: config.providerId,
            modelId,
            status,
            ...(finalUsage ? { usage: finalUsage } : {}),
            startedAt,
            durationMs: Date.now() - startedAt,
            ...(errorCode ? { errorCode } : {}),
          });
        } catch {
          // Accounting failures must never turn a completed rerank call into an error.
        }
      }
    }
  };
}

async function sendRerankRequest(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<RerankResult> {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const excerpt = (await response.text().catch(() => '')).slice(0, 500);
    throw new RerankError(
      'rerank/http_error',
      `Rerank API returned HTTP ${response.status}${excerpt ? `: ${excerpt}` : ''}`,
      response.status,
    );
  }

  let payload: {
    results?: Array<{ index?: unknown; relevance_score?: unknown; score?: unknown }>;
    usage?: { total_tokens?: unknown };
    meta?: { tokens?: { input_tokens?: unknown; output_tokens?: unknown } };
  };
  try {
    payload = await response.json() as typeof payload;
  } catch (error) {
    throw new RerankError(
      'rerank/invalid_response',
      'Rerank API returned invalid JSON',
      response.status,
      { cause: error },
    );
  }

  if (!Array.isArray(payload.results)) {
    throw new RerankError('rerank/invalid_response', 'Rerank response is missing results array');
  }

  // Compatible endpoints may report usage.total_tokens instead of meta.tokens. Never treat search_units as tokens.
  const inputTokens = payload.meta?.tokens?.input_tokens ?? payload.usage?.total_tokens;
  const outputTokens = payload.meta?.tokens?.output_tokens;
  for (const tokens of [inputTokens, outputTokens]) {
    if (tokens !== undefined && (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 0)) {
      throw new RerankError('rerank/invalid_response', 'Rerank API returned invalid token usage');
    }
  }

  const results: RerankItem[] = payload.results.map((item) => {
    const score = item.relevance_score ?? item.score;
    if (typeof item.index !== 'number' || typeof score !== 'number') {
      throw new RerankError('rerank/invalid_response', 'Rerank result item is missing numeric index or score');
    }
    return { index: item.index, score };
  });

  return {
    results,
    ...(typeof inputTokens === 'number'
      ? {
          usage: {
            inputTokens,
            ...(typeof outputTokens === 'number' ? { outputTokens } : {}),
          },
        }
      : {}),
  };
}

function resolveTopK(topK: number | undefined, documentCount: number): number {
  if (topK === undefined) return Math.min(DEFAULT_TOP_K, documentCount);
  if (!Number.isSafeInteger(topK) || topK <= 0) {
    throw new RerankError('rerank/invalid_request', `Rerank topK must be a positive integer, got ${topK}`);
  }
  return Math.min(topK, documentCount);
}

function validateResponse(result: RerankResult, documentCount: number, topK: number): void {
  if (result.results.length > topK) {
    throw new RerankError(
      'rerank/invalid_response',
      `Rerank API returned ${result.results.length} results, limit is ${topK}`,
    );
  }
  const seen = new Set<number>();
  for (const item of result.results) {
    if (!Number.isSafeInteger(item.index) || item.index < 0 || item.index >= documentCount) {
      throw new RerankError(
        'rerank/invalid_response',
        `Rerank API returned out-of-range document index ${item.index}`,
      );
    }
    if (seen.has(item.index)) {
      throw new RerankError(
        'rerank/invalid_response',
        `Rerank API returned duplicate document index ${item.index}`,
      );
    }
    if (!Number.isFinite(item.score)) {
      throw new RerankError(
        'rerank/invalid_response',
        `Rerank API returned non-finite score ${item.score}`,
      );
    }
    seen.add(item.index);
  }
}
