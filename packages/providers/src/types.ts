/** Authentication credentials attached to a provider across every protocol row it owns. */
export type ProviderAuth =
  | { readonly type: 'none' }
  | { readonly type: 'api_key'; readonly apiKey: string }
  | {
      readonly type: 'oauth';
      readonly accessToken: string;
      readonly refreshToken: string;
      readonly expiresAt: number;
      readonly accountId?: string;
    };

/**
 * Shared fields across every modality's model entries.
 * 'manual' models are user-created or user-edited and persisted in SQLite.
 * 'remote' models are discovered from the provider API (persisted only while enabled).
 */
export interface BaseModel {
  readonly id: string;
  readonly name?: string;
  readonly source: 'manual' | 'remote';
  readonly enabled: boolean;
}

/**
 * Shared provider fields across modalities.
 * Intentionally omits baseUrl (bound per protocol on multi-protocol modalities) and SQL-only timestamps.
 */
export interface BaseProvider<TModel extends BaseModel> {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  readonly auth: ProviderAuth;
  readonly headers?: Readonly<Record<string, string>>;
  readonly models: readonly TModel[];
}

/** Result returned by lightweight read-only provider validation probes. */
export interface ProviderValidationResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}
