import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLLMCompletion,
  createLLMStream,
  LLMContextWindowExceededError,
  LLMResponseError,
  LLMToolArgumentsError,
  type LLMConfig,
  type LLMStreamEvent,
} from '../src/index.js';
import { buildCompletionsBody } from '../src/protocols/completions.js';
import { buildResponsesBody } from '../src/protocols/responses.js';

const mockOpenAIConstructor = vi.fn();
const mockChatCreate = vi.fn();
const mockResponsesCreate = vi.fn();

vi.mock('openai', () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mockChatCreate } };
    responses = { create: mockResponsesCreate };
    constructor(options: unknown) {
      mockOpenAIConstructor(options);
    }
  },
}));

async function* chunksOf<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

afterEach(() => {
  mockOpenAIConstructor.mockReset();
  mockChatCreate.mockReset();
  mockResponsesCreate.mockReset();
});

describe('completions protocol', () => {
  it('applies maxTokensField, includeStreamUsage, headers, extraBody, system prompts, and tool-image fallback', () => {
    const protocol = {
      type: 'completions' as const,
      baseUrl: 'https://api.siliconflow.cn/v1',
      maxTokensField: 'max_completion_tokens' as const,
      includeStreamUsage: false,
    };
    const config = {
      providerId: 'siliconflow',
      modelId: 'Qwen/Qwen3-32B',
      protocol,
      extraBody: { enable_thinking: true, thinking_budget: 16_384 },
    };

    const body = buildCompletionsBody(config, {
      system: [{ content: 'System instruction' }],
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'old thought' },
            { type: 'tool_call', toolCallId: 'call_1', toolName: 'screenshot', args: {} },
          ],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            toolCallId: 'call_1',
            content: [
              { type: 'text', text: 'captured' },
              { type: 'image_data', data: 'AA==', mimeType: 'image/png' },
            ],
          }],
        },
      ],
      maxOutputTokens: 4096,
    });

    expect(body.max_completion_tokens).toBe(4096);
    expect(body.max_tokens).toBeUndefined();
    expect(body.stream_options).toBeUndefined();
    expect(body.enable_thinking).toBe(true);
    expect(body.thinking_budget).toBe(16_384);
    expect(body.messages).toEqual([
      { role: 'system', content: 'System instruction' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'screenshot', arguments: '{}' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: expect.stringContaining('Chat Completions tool responses do not support images'),
      },
    ]);
  });

  it('rejects malformed tool JSON and maps content_filter stop reason cleanly', async () => {
    const config: LLMConfig = {
      providerId: 'openai',
      modelId: 'gpt-5',
      protocol: {
        type: 'completions',
        baseUrl: 'https://api.openai.com/v1',
        maxTokensField: 'max_tokens',
        includeStreamUsage: true,
      },
      headers: { 'X-Custom': 'yes' },
    };

    mockChatCreate.mockResolvedValueOnce(chunksOf([
      {
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'call_bad', function: { name: 'readFile', arguments: '{"path":' } }],
          },
          finish_reason: null,
        }],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]));

    const completeLLM = createLLMCompletion(config);
    await expect(completeLLM({ messages: [{ role: 'user', content: 'read' }] }))
      .rejects.toBeInstanceOf(LLMToolArgumentsError);
    expect(mockOpenAIConstructor).toHaveBeenCalledWith(expect.objectContaining({
      defaultHeaders: { 'X-Custom': 'yes' },
      maxRetries: 0,
    }));

    mockChatCreate.mockResolvedValueOnce(chunksOf([
      { choices: [{ delta: { content: 'filtered' }, finish_reason: 'content_filter' }] },
    ]));
    const filtered = await completeLLM({ messages: [{ role: 'user', content: 'test' }] });
    expect(filtered.stopReason).toBe('content_filter');
    expect(filtered.blocks).toEqual([{ type: 'text', text: 'filtered' }]);
  });
});

describe('responses protocol', () => {
  it('wires store, webSearch, strict: false, thinkingMode, and replays encrypted reasoning only for matching modelIdentity', () => {
    const protocol = {
      type: 'responses' as const,
      baseUrl: 'https://api.openai.com/v1',
      store: false,
      reasoningSummary: 'detailed' as const,
      webSearch: true,
    };
    const config = {
      providerId: 'openai',
      modelId: 'gpt-5',
      protocol,
      thinkingMode: 'xhigh' as const,
    };

    const body = buildResponsesBody(config, {
      system: [{ content: 'Rule 1' }, { content: 'Rule 2' }],
      messages: [
        {
          role: 'assistant',
          modelIdentity: { providerId: 'openai', modelId: 'gpt-5', protocol: 'responses' },
          content: [
            {
              type: 'thinking',
              text: 'same-origin summary',
              replay: { protocol: 'responses', id: 'rs_same', encryptedContent: 'enc_same' },
            },
            { type: 'text', text: 'first answer' },
          ],
        },
        {
          role: 'assistant',
          modelIdentity: { providerId: 'openai', modelId: 'gpt-4.1', protocol: 'responses' },
          content: [
            {
              type: 'thinking',
              text: 'other-model summary',
              replay: { protocol: 'responses', id: 'rs_other', encryptedContent: 'enc_other' },
            },
            { type: 'text', text: 'second answer' },
          ],
        },
      ],
      tools: [{
        name: 'searchDocs',
        description: 'Search docs',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
      }],
    });

    expect(body.store).toBe(false);
    expect(body.instructions).toBe('Rule 1\n\nRule 2');
    expect(body.include).toEqual(['reasoning.encrypted_content']);
    expect(body.reasoning).toEqual({ effort: 'xhigh', summary: 'detailed' });
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: 'searchDocs',
        description: 'Search docs',
        parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
        strict: false,
      },
      { type: 'web_search' },
    ]);

    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toEqual([
      {
        type: 'reasoning',
        id: 'rs_same',
        encrypted_content: 'enc_same',
        summary: [{ type: 'summary_text', text: 'same-origin summary' }],
      },
      { role: 'assistant', content: 'first answer' },
      { role: 'assistant', content: 'second answer' },
    ]);
  });

  it('streams encrypted reasoning replay, cache_write usage, tool calls, and classifies response.failed errors', async () => {
    const config: LLMConfig = {
      providerId: 'openai',
      modelId: 'gpt-5',
      protocol: {
        type: 'responses',
        baseUrl: 'https://api.openai.com/v1',
        store: false,
        reasoningSummary: 'auto',
        webSearch: false,
      },
      thinkingMode: 'high',
    };

    // 1. Encrypted reasoning with no visible summary + tool call + cache_write_tokens
    mockResponsesCreate.mockResolvedValueOnce(chunksOf([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1' } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'fc_1', name: 'bash' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"cmd":"ls"}' },
      { type: 'response.function_call_arguments.done', output_index: 1, arguments: '{"cmd":"ls"}' },
      {
        type: 'response.completed',
        response: {
          usage: {
            input_tokens: 40,
            output_tokens: 15,
            input_tokens_details: { cached_tokens: 10, cache_write_tokens: 12 },
          },
        },
      },
    ]));

    const completeLLM = createLLMCompletion(config);
    const result = await completeLLM({ messages: [{ role: 'user', content: 'list files' }] });
    expect(result.stopReason).toBe('tool_call');
    expect(result.blocks).toEqual([
      { type: 'thinking', replay: { protocol: 'responses', id: 'rs_1', encryptedContent: 'enc_1' } },
      { type: 'tool_call', toolCallId: 'fc_1', toolName: 'bash', args: { cmd: 'ls' } },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 40,
      outputTokens: 15,
      cacheReadInputTokens: 10,
      cacheWriteInputTokens: 12,
    });

    // 2. response.failed with context_length_exceeded -> LLMContextWindowExceededError
    mockResponsesCreate.mockResolvedValueOnce(chunksOf([
      { type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: 'too long' } } },
    ]));
    await expect(completeLLM({ messages: [{ role: 'user', content: 'long' }] }))
      .rejects.toBeInstanceOf(LLMContextWindowExceededError);

    // 3. Stream error event -> LLMResponseError preserving rawErrorCode
    const streamLLM = createLLMStream(config);
    mockResponsesCreate.mockResolvedValueOnce(chunksOf([
      { type: 'error', code: 'server_error', message: 'internal failure' },
    ]));
    try {
      const seen: LLMStreamEvent[] = [];
      for await (const event of streamLLM({ messages: [{ role: 'user', content: 'err' }] })) {
        seen.push(event);
      }
      expect.unreachable('expected LLMResponseError');
    } catch (error) {
      expect(error).toBeInstanceOf(LLMResponseError);
      expect((error as LLMResponseError).rawErrorCode).toBe('server_error');
      expect((error as LLMResponseError).status).toBe(503);
    }
  });
});
