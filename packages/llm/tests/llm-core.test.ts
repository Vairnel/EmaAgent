import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLLMCompletion,
  createLLMStream,
  getLLMErrorCode,
  LLMContextWindowExceededError,
  LLMIncompleteStreamError,
  LLMInputUnsupportedError,
  LLMRequestTooLargeError,
  mergeLLMTokenUsage,
  normalizeLLMError,
  STREAM_IDLE_TIMEOUT_MS,
  type LLMConfig,
  type LLMRequest,
  type LLMStreamEvent,
  type LLMUsageDetail,
} from '../src/index.js';
import { validateProtocolInput } from '../src/validate-input.js';

const mockCompletionsCreate = vi.fn();

vi.mock('openai', () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mockCompletionsCreate } };
  },
}));

const BASE_CONFIG: LLMConfig = {
  providerId: 'openai',
  modelId: 'gpt-5',
  protocol: {
    type: 'completions',
    baseUrl: 'https://api.openai.com/v1',
    maxTokensField: 'max_completion_tokens',
    includeStreamUsage: true,
  },
  apiKey: 'sk-test',
};

async function* chunksOf<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

afterEach(() => {
  vi.useRealTimers();
  mockCompletionsCreate.mockReset();
});

describe('llm core contracts', () => {
  it('validates empty modelId, monotonic token usage, and unsupported protocol media with safe previews', () => {
    expect(() => createLLMStream({ ...BASE_CONFIG, modelId: '   ' })).toThrow(TypeError);

    const first = mergeLLMTokenUsage(
      { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 40 },
      { inputTokens: 80, outputTokens: 50, cacheReadInputTokens: 40 },
    );
    expect(first.usage).toEqual({ inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 40 });
    expect(first.delta).toEqual({ inputTokens: 0, outputTokens: 30, cacheReadInputTokens: 0 });

    const invalidCases: Array<[LLMConfig['protocol']['type'], LLMRequest['messages'], string]> = [
      [
        'completions',
        [{ role: 'user', content: [{ type: 'file_data', data: 'AA==', mimeType: 'application/pdf', filename: 'spec.pdf' }] }],
        'spec.pdf, application/pdf',
      ],
      [
        'completions',
        [{ role: 'user', content: [{ type: 'video_data', data: 'AA==', mimeType: 'video/mp4' }] }],
        'video/mp4',
      ],
      [
        'completions',
        [{ role: 'user', content: [{ type: 'audio_data', data: 'AA==', mimeType: 'audio/ogg' }] }],
        'audio/ogg',
      ],
      [
        'responses',
        [{ role: 'user', content: [{ type: 'audio_data', data: 'AA==', mimeType: 'audio/wav' }] }],
        'audio/wav',
      ],
      [
        'responses',
        [{ role: 'user', content: [{ type: 'video_url', url: 'https://example.com/demo.mp4' }] }],
        'https://example.com/demo.mp4',
      ],
      [
        'anthropic',
        [{ role: 'user', content: [{ type: 'video_data', data: 'AA==', mimeType: 'video/mp4' }] }],
        'video/mp4',
      ],
      [
        'anthropic',
        [{ role: 'user', content: [{ type: 'file_data', data: 'AA==', mimeType: 'video/mp4', filename: 'clip.mp4' }] }],
        'clip.mp4, video/mp4',
      ],
      [
        'anthropic',
        [{ role: 'user', content: [{ type: 'image_data', data: 'AA==', mimeType: 'image/bmp' }] }],
        'image/bmp',
      ],
      [
        'anthropic',
        [{
          role: 'user',
          content: [{
            type: 'tool_result',
            toolCallId: 'call_1',
            content: [{ type: 'image_data', data: 'AA==', mimeType: 'image/tiff' }],
          }],
        }],
        'toolCallId=call_1, image/tiff',
      ],
    ];
    for (const [protocol, messages, expectedPreview] of invalidCases) {
      try {
        validateProtocolInput(protocol, messages);
        expect.unreachable(`expected ${protocol} validation to fail`);
      } catch (error) {
        expect(error).toBeInstanceOf(LLMInputUnsupportedError);
        const unsupported = error as LLMInputUnsupportedError;
        expect(unsupported.inputPreview).toContain(expectedPreview);
        expect(unsupported.message).toContain(expectedPreview);
        // Never leak raw base64 payloads into error messages.
        expect(unsupported.message).not.toContain('AA==');
      }
    }

    // Gemini supports video_data and video_url without throwing.
    expect(() => validateProtocolInput('gemini', [{
      role: 'user',
      content: [
        { type: 'video_data', data: 'AA==', mimeType: 'video/mp4' },
        { type: 'video_url', url: 'https://example.com/clip.webm' },
      ],
    }])).not.toThrow();
  });

  it('keeps HTTP 413 payload-too-large separate from context-window overflow', () => {
    const payloadTooLarge = normalizeLLMError({ status: 413, message: 'Request entity too large' });
    expect(payloadTooLarge).toBeInstanceOf(LLMRequestTooLargeError);
    expect(getLLMErrorCode(payloadTooLarge)).toBe('llm/request_too_large');

    const contextOverflow = normalizeLLMError({
      status: 400,
      error: { code: 'context_length_exceeded', message: 'This model maximum context length is 128000' },
    });
    expect(contextOverflow).toBeInstanceOf(LLMContextWindowExceededError);
    expect(getLLMErrorCode(contextOverflow)).toBe('llm/context_window_exceeded');

    const abortController = new AbortController();
    abortController.abort();
    expect(getLLMErrorCode(new Error('network reset'), abortController.signal)).toBe('llm/aborted');
  });

  it('assembles completion over streaming and aborts streams that idle for 5 minutes', async () => {
    mockCompletionsCreate.mockResolvedValueOnce(chunksOf([
      { choices: [{ delta: { reasoning_content: 'think ' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'hello ' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'world' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 } } },
    ]));

    const completeLLM = createLLMCompletion(BASE_CONFIG);
    const completion = await completeLLM({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(completion.stopReason).toBe('stop');
    expect(completion.blocks).toEqual([
      { type: 'thinking', text: 'think ' },
      { type: 'text', text: 'hello world' },
    ]);
    expect(completion.usage).toEqual({
      inputTokens: 12,
      outputTokens: 8,
      cacheReadInputTokens: 4,
    });

    // Missing finish_reason must throw LLMIncompleteStreamError instead of returning partial output.
    mockCompletionsCreate.mockResolvedValueOnce(chunksOf([
      { choices: [{ delta: { content: 'cut off' }, finish_reason: null }] },
    ]));
    await expect(completeLLM({ messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(LLMIncompleteStreamError);

    // Unified 5-minute idle timeout in index.ts turns hung streams into LLMIncompleteStreamError with failed status.
    vi.useFakeTimers();
    const details: LLMUsageDetail[] = [];
    mockCompletionsCreate.mockImplementationOnce(async (_body: unknown, options: { signal: AbortSignal }) => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
            });
          },
        };
      },
    }));

    const pending = completeLLM({
      messages: [{ role: 'user', content: 'idle forever' }],
      onUsage: (detail) => details.push(detail),
    });
    const caught = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 100);
    expect(await caught).toBeInstanceOf(LLMIncompleteStreamError);
    expect(details[0]).toMatchObject({
      status: 'failed',
      errorCode: 'llm/incomplete_stream',
    });
  });

  it('delivers usage once on done and reports onUsage for completed, failed, aborted, early-break, and throwing callbacks', async () => {
    const details: LLMUsageDetail[] = [];
    const streamLLM = createLLMStream({ ...BASE_CONFIG, thinkingMode: 'high' });

    // 1. Completed stream: usage rides on done event, never as a separate stream event.
    mockCompletionsCreate.mockResolvedValueOnce(chunksOf([
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } },
    ]));
    const events: LLMStreamEvent[] = [];
    for await (const event of streamLLM({
      messages: [{ role: 'user', content: '1' }],
      onUsage: (detail) => details.push(detail),
    })) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: 'text_delta', blockIndex: 0, delta: 'ok' },
      { type: 'done', stopReason: 'stop', usage: { inputTokens: 10, outputTokens: 3 } },
    ]);
    expect(details[0]).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-5',
      protocol: 'completions',
      thinkingMode: 'high',
      status: 'completed',
      usage: { inputTokens: 10, outputTokens: 3 },
    });
    expect(details[0]?.errorCode).toBeUndefined();

    // 2. Mid-stream failure reports failed status and errorCode
    mockCompletionsCreate.mockResolvedValueOnce((async function* () {
      yield { choices: [{ delta: { content: 'half' }, finish_reason: null }] };
      throw { status: 500, message: 'provider crashed' };
    })());
    await expect(async () => {
      for await (const _event of streamLLM({
        messages: [{ role: 'user', content: '2' }],
        onUsage: (detail) => details.push(detail),
      })) {
        // drain
      }
    }).rejects.toThrow('provider crashed');
    expect(details[1]).toMatchObject({
      status: 'failed',
      errorCode: 'llm/server_error',
    });
    expect(details[1]?.usage).toBeUndefined();

    // 3. AbortSignal cancelled before stream runs
    const abortController = new AbortController();
    abortController.abort(new Error('user stopped'));
    await expect(async () => {
      for await (const _event of streamLLM({
        messages: [{ role: 'user', content: '3' }],
        signal: abortController.signal,
        onUsage: (detail) => details.push(detail),
      })) {
        // drain
      }
    }).rejects.toThrow('user stopped');
    expect(details[2]).toMatchObject({
      status: 'cancelled',
      errorCode: 'llm/aborted',
    });

    // 4. Consumer breaks out early without throwing
    mockCompletionsCreate.mockResolvedValueOnce(chunksOf([
      { choices: [{ delta: { content: 'a' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'b' }, finish_reason: 'stop' }] },
    ]));
    for await (const _event of streamLLM({
      messages: [{ role: 'user', content: '4' }],
      onUsage: (detail) => details.push(detail),
    })) {
      break;
    }
    expect(details[3]).toMatchObject({
      status: 'cancelled',
      errorCode: 'llm/aborted',
    });

    // 5. Throwing inside onUsage must not fail a completed response
    mockCompletionsCreate.mockResolvedValueOnce(chunksOf([
      { choices: [{ delta: { content: 'safe' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } },
    ]));
    const completeLLM = createLLMCompletion(BASE_CONFIG);
    const safeResult = await completeLLM({
      messages: [{ role: 'user', content: '5' }],
      onUsage: () => {
        throw new Error('database busy');
      },
    });
    expect(safeResult.blocks).toEqual([{ type: 'text', text: 'safe' }]);
  });
});
