export type ProviderErrorCode =
  | 'provider/not_found'
  | 'provider/already_exists'
  | 'provider/invalid_config'
  | 'provider/credential_missing'
  | 'provider/protocol_unsupported'
  | 'provider/unsupported_operation'
  | 'provider/model_not_found'
  | 'provider/builtin_protected'
  | 'provider/remote_fetch_failed'
  | 'provider/dev_models_fetch_failed';

/** Typed domain error raised by provider management, remote model discovery, and runtime creation. */
export class ProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProviderError';
  }
}
