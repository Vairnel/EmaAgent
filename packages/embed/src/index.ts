import { EmbedError, getEmbedErrorCode, isAbortError } from './errors.js';
import { createGeminiEmbedProtocol } from './protocols/gemini.js';
import { createOpenAIEmbedProtocol } from './protocols/openai.js';
import type { Embed, EmbedConfig, EmbedResult } from './types.js';
import type { EmbedCallStatus, EmbedTokenUsage } from './usage.js';

export { EmbedError, getEmbedErrorCode, isAbortError } from './errors.js';
export type { EmbedErrorCode } from './errors.js';
export type {
  Embed,
  EmbedConfig,
  EmbedProtocol,
  EmbedProtocolType,
  EmbedRequest,
  EmbedResult,
} from './types.js';
export type { EmbedCallStatus, EmbedTokenUsage, EmbedUsageDetail } from './usage.js';

/** Default per-request timeout protecting callers that do not supply a tighter AbortSignal. */
export const EMBED_REQUEST_TIMEOUT_MS = 60_000;

/** Creates a reusable Embed handle bound to one static EmbedConfig. */
export function createEmbed(config: EmbedConfig): Embed {
  const modelId = config.modelId.trim();
  if (!modelId) {
    throw new EmbedError('embed/invalid_request', 'Embedding modelId must not be empty');
  }
  const frozenConfig: EmbedConfig = { ...config, modelId };
  const protocolCall = createProtocolEmbed(frozenConfig);

  return async (request) => {
    validateTexts(request.texts);
    if (request.texts.length === 0) {
      return { embeddings: [], dim: 0 };
    }

    const startedAt = Date.now();
    let status: EmbedCallStatus = 'completed';
    let errorCode: ReturnType<typeof getEmbedErrorCode> | undefined;
    let finalUsage: EmbedTokenUsage | undefined;

    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), EMBED_REQUEST_TIMEOUT_MS);
    const effectiveSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      request.signal?.throwIfAborted();
      const raw = await protocolCall(request.texts, effectiveSignal);
      validateResponse(request.texts.length, raw);
      finalUsage = raw.usage;
      return {
        embeddings: raw.embeddings.map(normalizeEmbedding),
        dim: raw.dim,
        ...(raw.usage ? { usage: raw.usage } : {}),
      };
    } catch (error) {
      let finalError: unknown = error;
      if (timeoutController.signal.aborted && !request.signal?.aborted) {
        finalError = new EmbedError(
          'embed/timeout',
          `Embedding request timed out after ${EMBED_REQUEST_TIMEOUT_MS}ms`,
          undefined,
          { cause: error },
        );
      }
      const aborted = isAbortError(finalError, request.signal);
      status = aborted ? 'cancelled' : 'failed';
      errorCode = getEmbedErrorCode(finalError, request.signal);
      throw finalError;
    } finally {
      clearTimeout(timeoutId);
      if (request.onUsage) {
        try {
          request.onUsage({
            providerId: frozenConfig.providerId,
            modelId: frozenConfig.modelId,
            protocol: frozenConfig.protocol.type,
            status,
            ...(finalUsage ? { usage: finalUsage } : {}),
            startedAt,
            durationMs: Date.now() - startedAt,
            ...(errorCode ? { errorCode } : {}),
          });
        } catch {
          // Accounting failures must never turn a completed embedding call into an error.
        }
      }
    }
  };
}

function createProtocolEmbed(
  config: EmbedConfig,
): (texts: readonly string[], signal: AbortSignal) => Promise<EmbedResult> {
  switch (config.protocol.type) {
    case 'openai':
      return createOpenAIEmbedProtocol({ ...config, protocol: config.protocol });
    case 'gemini':
      return createGeminiEmbedProtocol({ ...config, protocol: config.protocol });
  }
}

function validateTexts(texts: readonly string[]): void {
  if (texts.some((text) => text.length === 0)) {
    throw new EmbedError('embed/invalid_request', 'Embedding texts must not contain empty items');
  }
}

function validateResponse(expectedCount: number, result: EmbedResult): void {
  if (!Number.isSafeInteger(result.dim) || result.dim <= 0) {
    throw new EmbedError(
      'embed/invalid_response',
      `Embedding API returned invalid dimension ${result.dim}`,
    );
  }
  if (result.embeddings.length !== expectedCount) {
    throw new EmbedError(
      'embed/invalid_response',
      `Embedding API returned ${result.embeddings.length} vectors for ${expectedCount} texts`,
    );
  }
  for (const vector of result.embeddings) {
    if (vector.length !== result.dim || vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new EmbedError(
        'embed/invalid_response',
        `Embedding API returned malformed vector ${vector.length}/${result.dim}`,
      );
    }
  }
}

function normalizeEmbedding(vector: readonly number[]): number[] {
  let squared = 0;
  for (const value of vector) squared += value * value;
  const norm = Math.sqrt(squared);
  if (!Number.isFinite(norm) || norm === 0) return [...vector];
  return vector.map((value) => value / norm);
}
