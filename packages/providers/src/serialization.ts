import type { ProviderOAuthCredentialRow } from '@ema-agent/storage';
import type { ProviderAuth } from './types.js';

export function serializeOptionalJson(value: Readonly<Record<string, unknown>> | undefined): string | null {
  if (!value || Object.keys(value).length === 0) return null;
  return JSON.stringify(value);
}

export function parseJsonRecord(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore corrupted optional JSON fields rather than crashing provider hydration.
  }
  return undefined;
}

export function parseStringRecord(raw: string | null): Record<string, string> | undefined {
  const parsed = parseJsonRecord(raw);
  if (!parsed) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function deserializeProviderAuth(
  authType: 'none' | 'api_key' | 'oauth',
  apiKey: string | null,
  oauthRow: ProviderOAuthCredentialRow | undefined,
): ProviderAuth {
  switch (authType) {
    case 'none':
      return { type: 'none' };
    case 'api_key':
      return { type: 'api_key', apiKey: apiKey ?? '' };
    case 'oauth':
      return {
        type: 'oauth',
        accessToken: oauthRow?.accessToken ?? '',
        refreshToken: oauthRow?.refreshToken ?? '',
        expiresAt: oauthRow?.expiresAt ?? 0,
        ...(oauthRow?.accountId ? { accountId: oauthRow.accountId } : {}),
      };
  }
}
