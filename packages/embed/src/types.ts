import type { EmbedTokenUsage, EmbedUsageDetail } from './usage.js';

export type EmbedProtocolType = 'openai' | 'gemini';

/**
 * Protocol settings for an embedding endpoint.
 * - 'openai': POST ${baseUrl}/embeddings (used by OpenAI, SiliconFlow, Qwen, Zhipu, Ollama, OpenRouter, etc.)
 * - 'gemini': POST ${baseUrl}/${apiVersion}/models/${modelId}:batchEmbedContents (native Google Gemini API)
 */
export type EmbedProtocol =
  | {
      readonly type: 'openai';
      readonly baseUrl: string;
    }
  | {
      readonly type: 'gemini';
      readonly baseUrl: string;
      readonly apiVersion: 'v1beta' | 'v1';
    };

/** Static target and protocol settings fixed when creating an Embed handle. */
export interface EmbedConfig<TProtocol extends EmbedProtocol = EmbedProtocol> {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: TProtocol;
  /** API key or bearer token. Local endpoints such as Ollama may omit it. */
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Merged last onto the request payload (for example OpenAI Matryoshka dimensions or Gemini taskType). */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

export interface EmbedRequest {
  readonly texts: readonly string[];
  readonly signal?: AbortSignal;
  /**
   * Called once in finally after a non-empty batch completes, fails, or is cancelled.
   * Errors thrown inside this callback are caught so accounting failures never break embedding results.
   */
  readonly onUsage?: (detail: EmbedUsageDetail) => void;
}

export interface EmbedResult {
  /** Vectors in the exact order of request.texts, L2-normalized when the vector has a finite nonzero norm. */
  readonly embeddings: readonly (readonly number[])[];
  /** Zero for empty batches; every vector in a non-empty batch shares this positive dimension. */
  readonly dim: number;
  readonly usage?: EmbedTokenUsage;
}

/** Sends one batch of texts and returns ordered, L2-normalized embedding vectors. */
export type Embed = (request: EmbedRequest) => Promise<EmbedResult>;
