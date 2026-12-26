import { ProviderError } from '../errors.js';
import type { ProviderAuth } from '../types.js';

export function normalizeProviderAuth(auth: ProviderAuth): ProviderAuth {
  switch (auth.type) {
    case 'none':
      return { type: 'none' };
    case 'api_key':
      return { type: 'api_key', apiKey: auth.apiKey.trim() };
    case 'oauth':
      return {
        type: 'oauth',
        accessToken: auth.accessToken.trim(),
        refreshToken: auth.refreshToken.trim(),
        expiresAt: auth.expiresAt,
        ...(auth.accountId?.trim() ? { accountId: auth.accountId.trim() } : {}),
      };
  }
}

/** Extracts the bearer/API secret required for outbound requests; returns undefined only when auth.type === 'none'. */
export function resolveAuthSecret(providerId: string, auth: ProviderAuth): string | undefined {
  switch (auth.type) {
    case 'none':
      return undefined;
    case 'api_key': {
      const token = auth.apiKey.trim();
      if (!token) {
        throw new ProviderError('provider/credential_missing', `Provider "${providerId}" is missing an API key`);
      }
      return token;
    }
    case 'oauth': {
      const token = auth.accessToken.trim();
      if (!token) {
        throw new ProviderError('provider/credential_missing', `Provider "${providerId}" is missing an OAuth access token`);
      }
      return token;
    }
  }
}
