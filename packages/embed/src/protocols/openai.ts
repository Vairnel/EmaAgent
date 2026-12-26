import { EmbedError } from '../errors.js';
import type { EmbedConfig, EmbedProtocol, EmbedResult } from '../types.js';

type OpenAIEmbedConfig = EmbedConfig<Extract<EmbedProtocol, { type: 'openai' }>>;

export function createOpenAIEmbedProtocol(
  config: OpenAIEmbedConfig,
): (texts: readonly string[], signal: AbortSignal) => Promise<EmbedResult> {
  const baseUrl = config.protocol.baseUrl.replace(/\/+$/u, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...config.headers,
  };
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  return async (texts, signal) => {
    const body = {
      model: config.modelId,
      input: texts,
      encoding_format: 'float',
      ...config.extraBody,
    };

    const response = await fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      throw await createHttpError('openai', response);
    }

    const payload = await readJson(response, 'openai') as {
      data?: Array<{ embedding?: unknown; index?: unknown }>;
      usage?: { prompt_tokens?: unknown };
    };
    if (!Array.isArray(payload.data)) {
      throw new EmbedError('embed/invalid_response', 'OpenAI embedding response is missing data array');
    }

    // Embedding servers may return vectors out of order; restore input order strictly via item.index.
    const ordered: Array<number[] | undefined> = new Array(texts.length);
    for (const item of payload.data) {
      if (
        typeof item.index !== 'number'
        || !Number.isSafeInteger(item.index)
        || item.index < 0
        || item.index >= texts.length
        || ordered[item.index] !== undefined
      ) {
        throw new EmbedError(
          'embed/invalid_response',
          `OpenAI embedding response returned invalid vector index ${String(item.index)}`,
        );
      }
      if (!Array.isArray(item.embedding)) {
        throw new EmbedError(
          'embed/invalid_response',
          `OpenAI embedding response at index ${item.index} is missing embedding array`,
        );
      }
      ordered[item.index] = item.embedding as number[];
    }

    const embeddings = ordered.map((vector, index) => {
      if (vector === undefined) {
        throw new EmbedError(
          'embed/invalid_response',
          `OpenAI embedding response is missing vector index ${index}`,
        );
      }
      return vector;
    });

    const promptTokens = payload.usage?.prompt_tokens;
    return {
      embeddings,
      dim: embeddings[0]?.length ?? 0,
      ...(typeof promptTokens === 'number' && Number.isFinite(promptTokens) && promptTokens >= 0
        ? { usage: { inputTokens: promptTokens } }
        : {}),
    };
  };
}

async function createHttpError(protocol: string, response: Response): Promise<EmbedError> {
  const excerpt = (await response.text().catch(() => '')).slice(0, 500);
  return new EmbedError(
    'embed/http_error',
    `${protocol} embedding API returned HTTP ${response.status}${excerpt ? `: ${excerpt}` : ''}`,
    response.status,
  );
}

async function readJson(response: Response, protocol: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    throw new EmbedError(
      'embed/invalid_response',
      `${protocol} embedding API returned invalid JSON`,
      response.status,
      { cause: error },
    );
  }
}
