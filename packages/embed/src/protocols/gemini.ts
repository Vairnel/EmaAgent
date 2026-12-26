import { EmbedError } from '../errors.js';
import type { EmbedConfig, EmbedProtocol, EmbedResult } from '../types.js';

type GeminiEmbedConfig = EmbedConfig<Extract<EmbedProtocol, { type: 'gemini' }>>;

export function createGeminiEmbedProtocol(
  config: GeminiEmbedConfig,
): (texts: readonly string[], signal: AbortSignal) => Promise<EmbedResult> {
  const baseUrl = config.protocol.baseUrl.replace(/\/+$/u, '');
  const versionSuffix = `/${config.protocol.apiVersion}`;
  const versionedBase = baseUrl.endsWith(versionSuffix) ? baseUrl : `${baseUrl}${versionSuffix}`;
  const modelName = config.modelId.startsWith('models/')
    ? config.modelId.slice('models/'.length)
    : config.modelId;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...config.headers,
  };
  if (config.apiKey) {
    headers['x-goog-api-key'] = config.apiKey;
  }

  return async (texts, signal) => {
    // Gemini batchEmbedContents places per-item options (such as outputDimensionality or taskType) inside each request entry.
    const body = {
      requests: texts.map((text) => ({
        model: `models/${modelName}`,
        content: { parts: [{ text }] },
        ...config.extraBody,
      })),
    };

    const response = await fetch(`${versionedBase}/models/${encodeURIComponent(modelName)}:batchEmbedContents`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      const excerpt = (await response.text().catch(() => '')).slice(0, 500);
      throw new EmbedError(
        'embed/http_error',
        `gemini embedding API returned HTTP ${response.status}${excerpt ? `: ${excerpt}` : ''}`,
        response.status,
      );
    }

    let payload: { embeddings?: Array<{ values?: unknown }> };
    try {
      payload = await response.json() as { embeddings?: Array<{ values?: unknown }> };
    } catch (error) {
      throw new EmbedError(
        'embed/invalid_response',
        'gemini embedding API returned invalid JSON',
        response.status,
        { cause: error },
      );
    }

    if (!Array.isArray(payload.embeddings)) {
      throw new EmbedError('embed/invalid_response', 'Gemini embedding response is missing embeddings array');
    }

    const embeddings = payload.embeddings.map((item, index) => {
      if (!Array.isArray(item.values)) {
        throw new EmbedError(
          'embed/invalid_response',
          `Gemini embedding response at index ${index} is missing values array`,
        );
      }
      return item.values as number[];
    });

    return {
      embeddings,
      dim: embeddings[0]?.length ?? 0,
    };
  };
}
