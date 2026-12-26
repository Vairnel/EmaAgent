import { z } from 'zod';
import { ProviderError } from '../errors.js';
import type { ProviderValidationResult } from '../types.js';
import type { LLMProvider } from './types.js';

const REMOTE_MODELS_TIMEOUT_MS = 15_000;
const VALIDATE_TIMEOUT_MS = 10_000;

/** Raw model metadata returned directly by a provider's remote model listing endpoint. */
export interface RemoteModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxOutput?: number;
}

const openAIModelsResponseSchema = z.looseObject({
  data: z.array(
    z.looseObject({
      id: z.string().min(1),
      name: z.string().min(1).optional(),
    }),
  ),
});

const anthropicModelsResponseSchema = z.looseObject({
  data: z.array(
    z.looseObject({
      id: z.string().min(1),
      display_name: z.string().min(1).optional(),
    }),
  ),
});

const geminiModelsResponseSchema = z.looseObject({
  models: z
    .array(
      z.looseObject({
        name: z.string().min(1),
        displayName: z.string().min(1).optional(),
        inputTokenLimit: z.number().positive().optional(),
        outputTokenLimit: z.number().positive().optional(),
        supportedGenerationMethods: z.array(z.string()).optional(),
      }),
    )
    .default([]),
});

const ollamaTagsResponseSchema = z.looseObject({
  models: z
    .array(
      z.looseObject({
        name: z.string().min(1),
      }),
    )
    .default([]),
});

interface EndpointRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly kind: 'openai' | 'anthropic' | 'gemini' | 'ollama';
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/u, '');
}

/** Extracts the bearer/API token required for network calls. Returns undefined only when auth.type === 'none'. */
export function resolveProviderSecret(provider: LLMProvider): string | undefined {
  switch (provider.auth.type) {
    case 'none':
      return undefined;
    case 'api_key': {
      const token = provider.auth.apiKey.trim();
      if (!token) {
        throw new ProviderError('provider/credential_missing', `Provider "${provider.id}" is missing an API key`);
      }
      return token;
    }
    case 'oauth': {
      const token = provider.auth.accessToken.trim();
      if (!token) {
        throw new ProviderError('provider/credential_missing', `Provider "${provider.id}" is missing an OAuth access token`);
      }
      return token;
    }
  }
}

function buildModelsEndpoint(provider: LLMProvider): EndpointRequest {
  const secret = resolveProviderSecret(provider);
  const customHeaders = provider.headers ? { ...provider.headers } : {};
  const baseUrl = stripTrailingSlashes(provider.protocol.baseUrl);

  // Ollama exposes its native installed-model list on /api/tags at the server root (outside /v1).
  if (provider.id === 'ollama') {
    const ollamaRoot = baseUrl.endsWith('/v1') ? baseUrl.slice(0, -3) : baseUrl;
    return {
      url: `${ollamaRoot}/api/tags`,
      headers: { Accept: 'application/json', ...customHeaders },
      kind: 'ollama',
    };
  }

  switch (provider.protocol.type) {
    case 'completions':
    case 'responses': {
      const headers: Record<string, string> = { Accept: 'application/json', ...customHeaders };
      if (secret) {
        headers['Authorization'] = `Bearer ${secret}`;
      }
      return {
        url: `${baseUrl}/models`,
        headers,
        kind: 'openai',
      };
    }

    case 'anthropic': {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'anthropic-version': provider.protocol.apiVersion,
        ...customHeaders,
      };
      if (secret) {
        headers['x-api-key'] = secret;
      }
      const modelsUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
      return {
        url: modelsUrl,
        headers,
        kind: 'anthropic',
      };
    }

    case 'gemini': {
      const headers: Record<string, string> = { Accept: 'application/json', ...customHeaders };
      if (secret) {
        // Send the API key in the header instead of query string so URLs in logs never leak credentials.
        headers['x-goog-api-key'] = secret;
      }
      const versionSuffix = `/${provider.protocol.apiVersion}`;
      const modelsUrl = baseUrl.endsWith(versionSuffix)
        ? `${baseUrl}/models`
        : `${baseUrl}${versionSuffix}/models`;
      return {
        url: modelsUrl,
        headers,
        kind: 'gemini',
      };
    }
  }
}

async function readHttpErrorDetail(response: Response): Promise<string> {
  const statusPrefix = `HTTP ${response.status}`;
  try {
    const raw = (await response.text()).trim();
    if (!raw) return statusPrefix;
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: unknown }; message?: unknown };
      const message = typeof parsed.error?.message === 'string'
        ? parsed.error.message
        : typeof parsed.message === 'string'
          ? parsed.message
          : undefined;
      if (message && message.trim().length > 0) {
        return `${statusPrefix}: ${message.trim()}`;
      }
    } catch {
      // Plain-text error response; fall back to bounded raw text below.
    }
    const compact = raw.length > 300 ? `${raw.slice(0, 300)}...` : raw;
    return `${statusPrefix}: ${compact}`;
  } catch {
    return statusPrefix;
  }
}

function parseRemoteModels(kind: EndpointRequest['kind'], payload: unknown): RemoteModel[] {
  switch (kind) {
    case 'openai': {
      const parsed = openAIModelsResponseSchema.safeParse(payload);
      if (!parsed.success) {
        throw new ProviderError('provider/remote_fetch_failed', 'Provider /models response did not match OpenAI schema');
      }
      return parsed.data.data.map((item) => ({
        id: item.id,
        ...(item.name !== undefined ? { name: item.name } : {}),
      }));
    }

    case 'anthropic': {
      const parsed = anthropicModelsResponseSchema.safeParse(payload);
      if (!parsed.success) {
        throw new ProviderError('provider/remote_fetch_failed', 'Provider /v1/models response did not match Anthropic schema');
      }
      return parsed.data.data.map((item) => ({
        id: item.id,
        ...(item.display_name !== undefined ? { name: item.display_name } : {}),
      }));
    }

    case 'gemini': {
      const parsed = geminiModelsResponseSchema.safeParse(payload);
      if (!parsed.success) {
        throw new ProviderError('provider/remote_fetch_failed', 'Provider /models response did not match Gemini schema');
      }
      return parsed.data.models
        .filter((item) =>
          !item.supportedGenerationMethods
          || item.supportedGenerationMethods.includes('generateContent'),
        )
        .map((item) => {
          const id = item.name.startsWith('models/') ? item.name.slice('models/'.length) : item.name;
          return {
            id,
            ...(item.displayName !== undefined ? { name: item.displayName } : {}),
            ...(item.inputTokenLimit !== undefined ? { contextWindow: Math.floor(item.inputTokenLimit) } : {}),
            ...(item.outputTokenLimit !== undefined ? { maxOutput: Math.floor(item.outputTokenLimit) } : {}),
          };
        });
    }

    case 'ollama': {
      const parsed = ollamaTagsResponseSchema.safeParse(payload);
      if (!parsed.success) {
        throw new ProviderError('provider/remote_fetch_failed', 'Ollama /api/tags response did not match expected schema');
      }
      return parsed.data.models.map((item) => ({ id: item.name }));
    }
  }
}

/** Fetches the current model list from the provider's remote API endpoint and validates the payload with Zod. */
export async function fetchRemoteModels(provider: LLMProvider): Promise<RemoteModel[]> {
  const endpoint = buildModelsEndpoint(provider);

  let response: Response;
  try {
    response = await fetch(endpoint.url, {
      method: 'GET',
      headers: endpoint.headers,
      signal: AbortSignal.timeout(REMOTE_MODELS_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ProviderError(
      'provider/remote_fetch_failed',
      `Failed to fetch remote models for "${provider.id}": ${reason}`,
      { cause: error },
    );
  }

  if (!response.ok) {
    const detail = await readHttpErrorDetail(response);
    throw new ProviderError(
      'provider/remote_fetch_failed',
      `Failed to fetch remote models for "${provider.id}" (${detail})`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new ProviderError(
      'provider/remote_fetch_failed',
      `Remote models endpoint for "${provider.id}" returned invalid JSON`,
      { cause: error },
    );
  }

  return parseRemoteModels(endpoint.kind, payload);
}

/**
 * Runs a lightweight read-only connectivity and credential probe against the provider's model listing endpoint.
 * Consumes zero model tokens and enforces a 10-second timeout.
 */
export async function validateLLMProvider(provider: LLMProvider): Promise<ProviderValidationResult> {
  const startedAt = Date.now();
  let endpoint: EndpointRequest;
  try {
    endpoint = buildModelsEndpoint(provider);
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const response = await fetch(endpoint.url, {
      method: 'GET',
      headers: endpoint.headers,
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      return {
        ok: false,
        latencyMs,
        error: await readHttpErrorDetail(response),
      };
    }
    return { ok: true, latencyMs };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
