import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmbed,
  EMBED_REQUEST_TIMEOUT_MS,
  EmbedError,
  type EmbedUsageDetail,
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

describe('@ema-agent/embed', () => {
  it('handles OpenAI ordering, L2 normalization, extraBody/headers, empty batches, and Gemini batchEmbedContents', async () => {
    const seen: Array<{ url: string; headers: Headers; body: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({
        url,
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });

      if (url.endsWith('/embeddings')) {
        // Deliberately return indices out of order to verify index restoration.
        return jsonResponse({
          data: [
            { index: 1, embedding: [0, 0] },
            { index: 0, embedding: [3, 4] },
          ],
          usage: { prompt_tokens: 14 },
        });
      }
      if (url.includes(':batchEmbedContents')) {
        return jsonResponse({
          embeddings: [{ values: [0, 5] }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const openaiEmbed = createEmbed({
      providerId: 'openai',
      modelId: 'text-embedding-3-small',
      protocol: { type: 'openai', baseUrl: 'https://api.openai.com/v1/' },
      apiKey: 'sk-embed',
      headers: { 'X-Trace': 't1' },
      extraBody: { dimensions: 2 },
    });

    // Empty batch skips network and onUsage.
    const emptyUsage: EmbedUsageDetail[] = [];
    const empty = await openaiEmbed({ texts: [], onUsage: (detail) => emptyUsage.push(detail) });
    expect(empty).toEqual({ embeddings: [], dim: 0 });
    expect(seen).toHaveLength(0);
    expect(emptyUsage).toHaveLength(0);

    // Non-empty batch restores order, L2-normalizes nonzero vector, keeps zero vector unchanged, and reports usage.
    const details: EmbedUsageDetail[] = [];
    const result = await openaiEmbed({
      texts: ['first', 'second'],
      onUsage: (detail) => details.push(detail),
    });
    expect(result.dim).toBe(2);
    expect(result.embeddings[0]).toEqual([0.6, 0.8]);
    expect(result.embeddings[1]).toEqual([0, 0]);
    expect(result.usage).toEqual({ inputTokens: 14 });
    expect(seen[0]?.url).toBe('https://api.openai.com/v1/embeddings');
    expect(seen[0]?.headers.get('Authorization')).toBe('Bearer sk-embed');
    expect(seen[0]?.headers.get('X-Trace')).toBe('t1');
    expect(seen[0]?.body).toEqual({
      model: 'text-embedding-3-small',
      input: ['first', 'second'],
      encoding_format: 'float',
      dimensions: 2,
    });
    expect(details[0]).toMatchObject({
      providerId: 'openai',
      modelId: 'text-embedding-3-small',
      protocol: 'openai',
      status: 'completed',
      usage: { inputTokens: 14 },
    });

    // Gemini protocol sends x-goog-api-key and merges extraBody per request entry.
    const geminiEmbed = createEmbed({
      providerId: 'gemini',
      modelId: 'gemini-embedding-001',
      protocol: { type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', apiVersion: 'v1beta' },
      apiKey: 'gem-key',
      extraBody: { taskType: 'RETRIEVAL_QUERY' },
    });
    const geminiResult = await geminiEmbed({ texts: ['hello'] });
    expect(geminiResult).toEqual({ embeddings: [[0, 1]], dim: 2 });
    expect(seen[1]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents',
    );
    expect(seen[1]?.headers.get('x-goog-api-key')).toBe('gem-key');
    expect(seen[1]?.body).toEqual({
      requests: [
        {
          model: 'models/gemini-embedding-001',
          content: { parts: [{ text: 'hello' }] },
          taskType: 'RETRIEVAL_QUERY',
        },
      ],
    });
  });

  it('rejects malformed responses, HTTP failures, timeouts, and caller aborts while isolating onUsage errors', async () => {
    expect(() =>
      createEmbed({
        providerId: 'openai',
        modelId: '   ',
        protocol: { type: 'openai', baseUrl: 'https://api.openai.com/v1' },
      }),
    ).toThrow(EmbedError);

    const embed = createEmbed({
      providerId: 'siliconflow',
      modelId: 'BAAI/bge-m3',
      protocol: { type: 'openai', baseUrl: 'https://api.siliconflow.cn/v1' },
      apiKey: 'sk-sf',
    });

    await expect(embed({ texts: ['ok', ''] })).rejects.toThrow(
      expect.objectContaining({ code: 'embed/invalid_request' }),
    );

    const details: EmbedUsageDetail[] = [];

    // 1. Duplicate index / mismatched dimension / HTTP error.
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ data: [{ index: 0, embedding: [1, 2] }, { index: 0, embedding: [3, 4] }] }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [3] }] }))
      .mockResolvedValueOnce(new Response('bad key', { status: 401 }));

    await expect(embed({ texts: ['a', 'b'], onUsage: (d) => details.push(d) })).rejects.toThrow(
      expect.objectContaining({ code: 'embed/invalid_response' }),
    );
    await expect(embed({ texts: ['a', 'b'] })).rejects.toThrow(
      expect.objectContaining({ code: 'embed/invalid_response' }),
    );
    await expect(embed({ texts: ['a'], onUsage: (d) => details.push(d) })).rejects.toThrow(
      expect.objectContaining({ code: 'embed/http_error', status: 401 }),
    );
    expect(details[0]).toMatchObject({ status: 'failed', errorCode: 'embed/invalid_response' });
    expect(details[1]).toMatchObject({ status: 'failed', errorCode: 'embed/http_error' });

    // 2. Caller abort classifies as cancelled.
    const abortController = new AbortController();
    abortController.abort(new Error('cancelled by user'));
    await expect(
      embed({ texts: ['a'], signal: abortController.signal, onUsage: (d) => details.push(d) }),
    ).rejects.toThrow('cancelled by user');
    expect(details[2]).toMatchObject({ status: 'cancelled', errorCode: 'embed/aborted' });

    // 3. Throwing inside onUsage never fails a succeeded call.
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] }));
    const safe = await embed({
      texts: ['safe'],
      onUsage: () => {
        throw new Error('ledger down');
      },
    });
    expect(safe.embeddings).toEqual([[1, 0]]);

    // 4. Built-in request timeout turns hung fetches into embed/timeout with failed status.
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

    const timeoutDetails: EmbedUsageDetail[] = [];
    const pending = embed({ texts: ['hang'], onUsage: (d) => timeoutDetails.push(d) });
    const caught = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(EMBED_REQUEST_TIMEOUT_MS + 100);
    expect(await caught).toMatchObject({ code: 'embed/timeout' });
    expect(timeoutDetails[0]).toMatchObject({ status: 'failed', errorCode: 'embed/timeout' });
  });
});
