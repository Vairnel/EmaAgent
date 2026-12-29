import { SkillError } from '../errors.js';
import type { MarketSourceId } from './types.js';

const REQUEST_TIMEOUT_MS = 10_000;

function responseTooLargeError(
  source: MarketSourceId,
  label: string,
  maxBytes: number,
): SkillError {
  return new SkillError(
    'skill/market_bad_response',
    `${source} ${label} exceeded size limit (${maxBytes} bytes)`,
    { marketSource: source },
  );
}

function cancelledRequestError(
  source: MarketSourceId,
  label: string,
  cause?: unknown,
): SkillError {
  return new SkillError(
    'skill/market_install_cancelled',
    `${source} ${label} was cancelled`,
    { ...(cause !== undefined ? { cause } : {}), marketSource: source },
  );
}

/**
 * Reads a streaming response body as UTF-8 while enforcing maxBytes on both Content-Length
 * and actual received bytes so misbehaving upstreams cannot exhaust memory.
 */
export async function readResponseTextWithLimit(
  source: MarketSourceId,
  response: Response,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<{ content: string; sizeBytes: number }> {
  if (signal?.aborted) {
    throw cancelledRequestError(source, label);
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw responseTooLargeError(source, label, maxBytes);
  }
  if (!response.body) {
    return { content: '', sizeBytes: 0 };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw cancelledRequestError(source, label);
      }
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw responseTooLargeError(source, label, maxBytes);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return { content: chunks.join(''), sizeBytes: totalBytes };
  } catch (error) {
    if (signal?.aborted) {
      throw cancelledRequestError(source, label, error);
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function fetchWithTimeout(url: string, signal?: AbortSignal): Promise<Response> {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);
  const requestSignal = signal
    ? AbortSignal.any([timeoutController.signal, signal])
    : timeoutController.signal;
  try {
    return await fetch(url, {
      headers: { Accept: 'application/json, text/plain, */*' },
      redirect: 'follow',
      signal: requestSignal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Performs a GET request with a 10s timeout and one retry on HTTP 429, 5xx, or transient network failure.
 * Aborts immediately without retry when the caller's AbortSignal fires.
 */
export async function fetchMarket(
  source: MarketSourceId,
  url: string,
  signal?: AbortSignal,
): Promise<Response> {
  let lastError: SkillError | undefined;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) {
      throw cancelledRequestError(source, 'request');
    }
    try {
      const response = await fetchWithTimeout(url, signal);
      if (response.status === 429 || response.status >= 500) {
        lastError = new SkillError(
          'skill/market_upstream_error',
          `${source} returned HTTP ${response.status}`,
          { marketSource: source },
        );
        continue;
      }
      return response;
    } catch (error) {
      if (signal?.aborted) {
        throw cancelledRequestError(source, 'request', error);
      }
      const isTimeout = error instanceof Error && error.name === 'AbortError';
      lastError = new SkillError(
        isTimeout ? 'skill/market_upstream_timeout' : 'skill/market_upstream_error',
        isTimeout
          ? `${source} request timed out after ${REQUEST_TIMEOUT_MS}ms`
          : `${source} request failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, marketSource: source },
      );
    }
  }

  throw (
    lastError
    ?? new SkillError('skill/market_upstream_error', `${source} request failed`, {
      marketSource: source,
    })
  );
}

/** Fetches and parses a JSON payload from an online skill market. */
export async function fetchMarketJson<T>(
  source: MarketSourceId,
  url: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetchMarket(source, url, signal);
  if (!response.ok) {
    throw new SkillError(
      'skill/market_upstream_error',
      `${source} returned HTTP ${response.status}: ${new URL(url).pathname}`,
      { marketSource: source },
    );
  }

  const rawText = await response.text();
  try {
    return JSON.parse(rawText) as T;
  } catch (error) {
    throw new SkillError(
      'skill/market_bad_response',
      `${source} returned invalid JSON`,
      { cause: error, marketSource: source },
    );
  }
}
