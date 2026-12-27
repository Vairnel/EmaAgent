export type SettingsErrorCode =
  | 'settings/not_registered'
  | 'settings/invalid_value'
  | 'settings/duplicate_key'
  | 'settings/serialization_failed';

/** Typed domain error raised when registering, looking up, validating, or serializing application settings. */
export class SettingsError extends Error {
  constructor(
    readonly code: SettingsErrorCode,
    readonly settingKey: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SettingsError';
  }
}

export function isSettingsError(error: unknown): error is SettingsError {
  return error instanceof SettingsError;
}
