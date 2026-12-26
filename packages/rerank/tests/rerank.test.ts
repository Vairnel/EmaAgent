import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRerank,
  RERANK_REQUEST_TIMEOUT_MS,
  RerankError,
  type RerankUsageDetail,
} from '../src/index.js';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('@ema-agent/rerank', () => {
  it('sorts scores descending with deterministic tie-breaking, keeps raw scores, and parses token usage without search_units', async () => {
    const seen: Array<{ url: string; headers: Headers; body: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (seen.length === 1) {
        return jsonResponse({
          results: [
            { index: 2, relevance_score: 0.5 },
            { index: 1, relevance_score: 0.92 },
            { index: 0, score: 0.5 },
          ],
          meta: { tokens: { input_tokens: 42, output_tokens: 3 } },
        });
      }
      // Search units must never be treated as token usage when tokens are absent.
      return jsonResponse({
        results: [{ index: 0, relevance_score: 0.4 }],
        meta: { billed_units: { search_units: 1 } },
      });
    });

    const rerank = createRerank({
      providerId: 'cohere',
      modelId: 'rerank-v3.5',
      baseUrl: 'https://api.cohere.com/v2/',
      apiKey: 'sk-cohere',
      headers: { 'X-Client': 'ema' },
      extraBody: { return_documents: false },
    });

    // Empty documents skips network without calling onUsage.
    const emptyUsage: RerankUsageDetail[] = [];
    expect(await rerank({ query: 'test', documents: [], onUsage: (d) => emptyUsage.push(d) })).toEqual({
      results: [],
    });
    expect(seen).toHaveLength(0);
    expect(emptyUsage).toHaveLength(0);

    // 1. Score sorting, tie-break by original index, raw score preserved, topK capped at document count.
    const details: RerankUsageDetail[] = [];
    const first = await rerank({
      query: 'capital of France',
      documents: ['doc0', 'doc1', 'doc2'],
      topK: 10,
      onUsage: (d) => details.push(d),
    });
    expect(first).toEqual({
      results: [
        { index: 1, score: 0.92 },
        { index: 0, score: 0.5 },
        { index: 2, score: 0.5 },
      ],
      usage: { inputTokens: 42, outputTokens: 3 },
    });
    expect(seen[0]?.url).toBe('https://api.cohere.com/v2/rerank');
    expect(seen[0]?.headers.get('Authorization')).toBe('Bearer sk-cohere');
    expect(seen[0]?.headers.get('X-Client')).toBe('ema');
    expect(seen[0]?.body).toEqual({
      model: 'rerank-v3.5',
      query: 'capital of France',
      documents: ['doc0', 'doc1', 'doc2'],
      top_n: 3,
      return_documents: false,
    });
    expect(details[0]).toMatchObject({
      providerId: 'cohere',
      modelId: 'rerank-v3.5',
      status: 'completed',
      usage: { inputTokens: 42, outputTokens: 3 },
    });

    // 2. billed_units.search_units is ignored.
    const second = await rerank({ query: 'q', documents: ['a'] });
    expect(second.usage).toBeUndefined();
  });

  it('rejects invalid inputs, malformed/duplicate responses, HTTP errors, aborts, and timeouts while isolating onUsage', async () => {
    expect(() => createRerank({ providerId: 'jina', modelId: ' ', baseUrl: 'https://api.jina.ai/v1' })).toThrow(RerankError);
    expect(() => createRerank({ providerId: 'jina', modelId: 'm', baseUrl: ' ' })).toThrow(RerankError);

    const rerank = createRerank({
      providerId: 'siliconflow',
      modelId: 'BAAI/bge-reranker-v2-m3',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-sf',
    });

    await expect(rerank({ query: '   ', documents: ['a'] })).rejects.toThrow(
      expect.objectContaining({ code: 'rerank/invalid_request' }),
    );
    await expect(rerank({ query: 'q', documents: ['a'], topK: 0 })).rejects.toThrow(
      expect.objectContaining({ code: 'rerank/invalid_request' }),
    );

    const details: RerankUsageDetail[] = [];
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ results: [{ index: 0, score: 0.5 }, { index: 0, score: 0.4 }] }))
      .mockResolvedValueOnce(jsonResponse({ results: [{ index: 5, score: 0.5 }] }))
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));

    await expect(rerank({ query: 'q', documents: ['a', 'b'], onUsage: (d) => details.push(d) })).rejects.toThrow(
      expect.objectContaining({ code: 'rerank/invalid_response' }),
    );
    await expect(rerank({ query: 'q', documents: ['a', 'b'] })).rejects.toThrow(
      expect.objectContaining({ code: 'rerank/invalid_response' }),
    );
    await expect(rerank({ query: 'q', documents: ['a'], onUsage: (d) => details.push(d) })).rejects.toThrow(
      expect.objectContaining({ code: 'rerank/http_error', status: 401 }),
    );
    expect(details[0]).toMatchObject({ status: 'failed', errorCode: 'rerank/invalid_response' });
    expect(details[1]).toMatchObject({ status: 'failed', errorCode: 'rerank/http_error' });

    // Caller abort maps to cancelled.
    const abortController = new AbortController();
    abortController.abort(new Error('stopped'));
    await expect(
      rerank({ query: 'q', documents: ['a'], signal: abortController.signal, onUsage: (d) => details.push(d) }),
    ).rejects.toThrow('stopped');
    expect(details[2]).toMatchObject({ status: 'cancelled', errorCode: 'rerank/aborted' });

    // Throwing inside onUsage never fails a succeeded response.
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ results: [{ index: 0, relevance_score: 0.8 }], usage: { total_tokens: 9 } }),
    );
    const safe = await rerank({
      query: 'q',
      documents: ['a'],
      onUsage: () => {
        throw new Error('disk full');
      },
    });
    expect(safe).toEqual({ results: [{ index: 0, score: 0.8 }], usage: { inputTokens: 9 } });

    // Timeout turns hung fetch into rerank/timeout.
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    });

    const timeoutDetails: RerankUsageDetail[] = [];
    const pending = rerank({ query: 'q', documents: ['a'], onUsage: (d) => timeoutDetails.push(d) });
    const caught = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(RERANK_REQUEST_TIMEOUT_MS + 100);
    expect(await caught).toMatchObject({ code: 'rerank/timeout' });
    expect(timeoutDetails[0]).toMatchObject({ status: 'failed', errorCode: 'rerank/timeout' });
  });
});
