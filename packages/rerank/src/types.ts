import type { RerankTokenUsage, RerankUsageDetail } from './usage.js';

/** Static target settings fixed when creating a Rerank handle (POST ${baseUrl}/rerank). */
export interface RerankConfig {
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl: string;
  /** API key or bearer token. Local servers such as TEI or vLLM may omit it. */
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Merged last onto the POST /rerank JSON body. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

export interface RerankRequest {
  readonly query: string;
  readonly documents: readonly string[];
  /** Defaults to Math.min(5, documents.length) and is capped at documents.length. */
  readonly topK?: number;
  readonly signal?: AbortSignal;
  /**
   * Called once in finally after a non-empty rerank request completes, fails, or is cancelled.
   * Errors thrown inside this callback are caught so accounting failures never break rerank results.
   */
  readonly onUsage?: (detail: RerankUsageDetail) => void;
}

export interface RerankItem {
  /** Original index into request.documents, not the sorted rank position. */
  readonly index: number;
  /** Raw provider relevance score kept on its original scale without per-batch rescaling. */
  readonly score: number;
}

export interface RerankResult {
  readonly results: readonly RerankItem[];
  readonly usage?: RerankTokenUsage;
}

/** Reranks candidate documents against a query and returns scored original indices sorted descending. */
export type Rerank = (request: RerankRequest) => Promise<RerankResult>;
