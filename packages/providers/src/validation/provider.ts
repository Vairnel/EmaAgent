import { ProviderError } from '../errors.js';

const MAX_PROVIDER_ID_LENGTH = 64;
const MAX_PROVIDER_NAME_LENGTH = 120;
const MAX_BASE_URL_LENGTH = 2_048;

/** Rejects IDs outside lowercase ASCII slugs so custom IDs cannot visually collide with built-in IDs. */
export function assertValidProviderId(id: string): void {
  if (!/^[a-z0-9][a-z0-9-_]{0,63}$/u.test(id) || id.length > MAX_PROVIDER_ID_LENGTH) {
    throw new ProviderError(
      'provider/invalid_config',
      'Provider id must start with a lowercase letter or digit and contain at most 64 lowercase letters, digits, hyphens, or underscores',
    );
  }
}

export function normalizeProviderName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PROVIDER_NAME_LENGTH) {
    throw new ProviderError('provider/invalid_config', 'Provider name must be non-empty and at most 120 characters');
  }
  return trimmed;
}

export function normalizeOptionalText(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function assertValidBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BASE_URL_LENGTH) {
    throw new ProviderError('provider/invalid_config', 'Provider baseUrl must be a non-empty HTTP(S) URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProviderError('provider/invalid_config', `Invalid provider baseUrl: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError('provider/invalid_config', 'Provider baseUrl must use http or https');
  }
  return trimmed;
}

export function normalizeHeaders(
  headers: Readonly<Record<string, string>> | null | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!headers) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      throw new ProviderError('provider/invalid_config', 'Custom header name cannot be empty');
    }
    normalized[trimmedKey] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeExtraBody(
  extraBody: Readonly<Record<string, unknown>> | null | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!extraBody) return undefined;
  return Object.keys(extraBody).length > 0 ? { ...extraBody } : undefined;
}

export function assertPositiveInteger(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ProviderError('provider/invalid_config', `${fieldName} must be a positive integer`);
  }
  return value;
}
