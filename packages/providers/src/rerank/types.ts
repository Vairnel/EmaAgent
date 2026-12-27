import type { BaseModel, BaseProvider, ProviderAuth } from '../types.js';

export interface RerankModel extends BaseModel {
  readonly source: 'manual';
}

export interface RerankProvider extends BaseProvider<RerankModel> {
  /** Built-in providers come from code defaults, are written to SQLite only when edited, and cannot be deleted. */
  readonly isBuiltin: boolean;
  /** Standard POST ${baseUrl}/rerank base URL (single protocol, so no protocol field is needed). */
  readonly baseUrl: string;
  /** Custom JSON fields merged last onto POST /rerank requests. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Fields required to create a new custom rerank provider. */
export interface CreateRerankProviderOptions {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  readonly auth: ProviderAuth;
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Partial update for an existing rerank provider. Null clears optional fields; undefined leaves them unchanged. */
export interface UpdateRerankProviderOptions {
  readonly name?: string;
  readonly icon?: string | null;
  readonly auth?: ProviderAuth;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>> | null;
  readonly extraBody?: Readonly<Record<string, unknown>> | null;
}

/** Fields required to manually add a rerank model under a provider. */
export interface CreateRerankModelOptions {
  readonly id: string;
  readonly name?: string;
  /** Defaults to true when omitted. */
  readonly enabled?: boolean;
}

/** Partial update for an existing rerank model. */
export interface UpdateRerankModelOptions {
  readonly name?: string | null;
  readonly enabled?: boolean;
}
