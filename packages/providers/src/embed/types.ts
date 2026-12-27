import type { EmbedProtocol } from '@ema-agent/embed';
import type {
  BaseModel,
  BaseProvider,
  ProviderAuth,
  ProviderValidationResult,
} from '../types.js';

export interface EmbedModel extends BaseModel {
  readonly source: 'manual';
  /** Declared vector dimension checked by vector stores and validate(); not automatically sent as dimensions in HTTP bodies. */
  readonly dim: number;
}

export interface EmbedProvider extends BaseProvider<EmbedModel> {
  /** Built-in providers come from code defaults, are written to SQLite only when edited, and cannot be deleted. */
  readonly isBuiltin: boolean;
  readonly protocol: EmbedProtocol;
  /** Protocols this provider can switch between. */
  readonly supportedProtocols: readonly EmbedProtocol[];
  /** Custom JSON fields merged last onto embedding requests (for example OpenAI Matryoshka dimensions). */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Fields required to create a new custom embedding provider. */
export interface CreateEmbedProviderOptions {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  readonly auth: ProviderAuth;
  readonly protocol: EmbedProtocol;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Partial update for an existing embedding provider. Null clears optional fields; undefined leaves them unchanged. */
export interface UpdateEmbedProviderOptions {
  readonly name?: string;
  readonly icon?: string | null;
  readonly auth?: ProviderAuth;
  readonly protocol?: EmbedProtocol;
  readonly headers?: Readonly<Record<string, string>> | null;
  readonly extraBody?: Readonly<Record<string, unknown>> | null;
}

/** Fields required to manually add an embedding model under a provider. */
export interface CreateEmbedModelOptions {
  readonly id: string;
  readonly name?: string;
  /** Defaults to true when omitted. */
  readonly enabled?: boolean;
  readonly dim: number;
}

/** Partial update for an existing embedding model. */
export interface UpdateEmbedModelOptions {
  readonly name?: string | null;
  readonly enabled?: boolean;
  readonly dim?: number;
}

/** Result returned by EmbedProviderService.validate(), including the observed vector dimension when reachable. */
export interface EmbedValidationResult extends ProviderValidationResult {
  readonly actualDim?: number;
}
