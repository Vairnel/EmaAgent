import type { BaseModel, BaseProvider, ProviderAuth } from '../types.js';

export interface STTModel extends BaseModel {
  readonly source: 'manual';
}

export interface STTProvider extends BaseProvider<STTModel> {
  /** Built-in providers come from code defaults, are written to SQLite only when edited, and cannot be deleted. */
  readonly isBuiltin: boolean;
  /** Standard OpenAI-compatible POST ${baseUrl}/audio/transcriptions base URL (single protocol, so no protocol field is needed). */
  readonly baseUrl: string;
  /** Optional extra multipart form fields appended to POST /audio/transcriptions requests. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Fields required to create a new custom STT provider. */
export interface CreateSTTProviderOptions {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  readonly auth: ProviderAuth;
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Partial update for an existing STT provider. Null clears optional fields; undefined leaves them unchanged. */
export interface UpdateSTTProviderOptions {
  readonly name?: string;
  readonly icon?: string | null;
  readonly auth?: ProviderAuth;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>> | null;
  readonly extraBody?: Readonly<Record<string, unknown>> | null;
}

/** Fields required to manually add an STT model under a provider. */
export interface CreateSTTModelOptions {
  readonly id: string;
  readonly name?: string;
  /** Defaults to true when omitted. */
  readonly enabled?: boolean;
}

/** Partial update for an existing STT model. */
export interface UpdateSTTModelOptions {
  readonly name?: string | null;
  readonly enabled?: boolean;
}
