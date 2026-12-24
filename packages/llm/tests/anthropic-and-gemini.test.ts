import { ThinkingLevel } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLLMCompletion,
  LLMIncompleteStreamError,
  LLMToolArgumentsError,
  type LLMConfig,
  type LLMUsageDetail,
} from '../src/index.js';
import {
  buildAnthropicBody,
  supportsAnthropicTemperature,
  usesLegacyAnthropicThinkingBudget,
} from '../src/protocols/anthropic.js';
import {
  buildGeminiRequest,
  buildGeminiThinkingConfig,
  normalizeGeminiBaseUrl,
  usesLegacyGeminiThinkingBudget,
} from '../src/protocols/gemini.js';

const mockAnthropicConstructor = vi.fn();
const mockAnthropicStream = vi.fn();
const mockGeminiConstructor = vi.fn();
const mockGeminiGenerateStream = vi.fn();

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { stream: mockAnthropicStream };
    constructor(options: unknown) {
      mockAnthropicConstructor(options);
    }
  },
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: class MockGoogleGenAI {
      models = { generateContentStream: mockGeminiGenerateStream };
      constructor(options: unknown) {
        mockGeminiConstructor(options);
      }
    },
  };
});

async function* chunksOf<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

afterEach(() => {
  mockAnthropicConstructor.mockReset();
  mockAnthropicStream.mockReset();
  mockGeminiConstructor.mockReset();
  mockGeminiGenerateStream.mockReset();
});

describe('anthropic protocol', () => {
  const modernAnthropicProtocol = {
    type: 'anthropic' as const,
    baseUrl: 'https://api.anthropic.com',
    promptCaching: true,
    apiVersion: '2026-10-21',
  };
  const legacyAnthropicProtocol = {
    type: 'anthropic' as const,
    baseUrl: 'https://api.anthropic.com',
    promptCaching: true,
    apiVersion: '2023-06-01',
  };

  it('switches adaptive+effort vs budget_tokens by modelId and omits temperature on API 2026-10-21+', () => {
    expect(usesLegacyAnthropicThinkingBudget('claude-3-7-sonnet-20250219')).toBe(true);
    expect(usesLegacyAnthropicThinkingBudget('claude-sonnet-4-20250514')).toBe(true);
    expect(usesLegacyAnthropicThinkingBudget('claude-opus-4-6')).toBe(true);
    expect(usesLegacyAnthropicThinkingBudget('claude-opus-4-7')).toBe(false);
    expect(usesLegacyAnthropicThinkingBudget('claude-sonnet-5')).toBe(false);
    expect(usesLegacyAnthropicThinkingBudget('deepseek-v4-pro')).toBe(false);

    expect(supportsAnthropicTemperature('2023-06-01')).toBe(true);
    expect(supportsAnthropicTemperature('2026-10-21')).toBe(false);

    // API 2026-10-21+: must omit temperature even when request.temperature is set or thinking is active.
    const modernBody = buildAnthropicBody(
      { providerId: 'anthropic', modelId: 'claude-opus-5', protocol: modernAnthropicProtocol, thinkingMode: 'xhigh' },
      {
        system: [{ content: 'Be helpful', cacheBreakpoint: true }],
        messages: [{ role: 'user', content: 'hi', cacheBreakpoint: true }],
        maxOutputTokens: 8_192,
        temperature: 0.2,
      },
    );
    expect(modernBody.thinking).toEqual({ type: 'adaptive' });
    expect(modernBody.output_config).toEqual({ effort: 'xhigh' });
    expect(modernBody.temperature).toBeUndefined();
    expect(modernBody.system).toEqual([
      { type: 'text', text: 'Be helpful', cache_control: { type: 'ephemeral' } },
    ]);

    // Legacy API 2023-06-01 + legacy Claude 4.0: budget_tokens clamped and temperature forced to 1.
    const noCacheLegacy = { ...legacyAnthropicProtocol, promptCaching: false };
    const legacyBody = buildAnthropicBody(
      { providerId: 'anthropic', modelId: 'claude-sonnet-4-20250514', protocol: noCacheLegacy, thinkingMode: 'high' },
      {
        system: [{ content: 'No cache', cacheBreakpoint: true }],
        messages: [{ role: 'user', content: 'hi', cacheBreakpoint: true }],
        maxOutputTokens: 4_096,
        temperature: 0.2,
      },
    );
    expect(legacyBody.thinking).toEqual({ type: 'enabled', budget_tokens: 4_095 });
    expect(legacyBody.temperature).toBe(1);
    expect(legacyBody.output_config).toBeUndefined();
    expect(legacyBody.system).toEqual([{ type: 'text', text: 'No cache' }]);

    expect(() => buildAnthropicBody(
      { providerId: 'anthropic', modelId: 'claude-sonnet-4-20250514', protocol: legacyAnthropicProtocol, thinkingMode: 'low' },
      { messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 1_024 },
    )).toThrow(TypeError);
  });

  it('merges adjacent user messages, replays matching signatures, maps refusal, and handles errors', async () => {
    const config = {
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      protocol: modernAnthropicProtocol,
      thinkingMode: 'high' as const,
      headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
    };

    const body = buildAnthropicBody(config, {
      messages: [
        {
          role: 'assistant',
          modelIdentity: { providerId: 'anthropic', modelId: 'claude-opus-5', protocol: 'anthropic' },
          content: [
            { type: 'thinking', text: 'valid thought', replay: { protocol: 'anthropic', signature: 'sig_ok' } },
            { type: 'tool_call', toolCallId: 't1', toolName: 'readFile', args: { path: 'a.ts' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', toolCallId: 't1', content: 'file content' }],
        },
        { role: 'user', content: 'follow-up' },
        {
          role: 'assistant',
          modelIdentity: { providerId: 'deepseek', modelId: 'deepseek-v4-pro', protocol: 'anthropic' },
          content: [
            { type: 'thinking', text: 'foreign thought', replay: { protocol: 'anthropic', signature: 'sig_foreign' } },
            { type: 'text', text: 'visible reply' },
          ],
        },
      ],
      maxOutputTokens: 8_192,
    });

    expect(body.messages).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'valid thought', signature: 'sig_ok' },
          { type: 'tool_use', id: 't1', name: 'readFile', input: { path: 'a.ts' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'file content', is_error: undefined },
          { type: 'text', text: 'follow-up' },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'visible reply' }],
      },
    ]);

    // 1. Streaming signature assembly + total inputTokens + refusal -> content_filter + merged beta header
    mockAnthropicStream.mockReturnValueOnce(chunksOf([
      {
        type: 'message_start',
        message: { usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 } },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step 1' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'final' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'cannot comply' } },
      { type: 'message_delta', usage: { output_tokens: 25 }, delta: { stop_reason: 'refusal' } },
      { type: 'message_stop' },
    ]));

    const completeLLM = createLLMCompletion(config);
    const completion = await completeLLM({
      messages: [{ role: 'user', content: 'go' }],
      maxOutputTokens: 8_192,
    });

    expect(mockAnthropicStream).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: { 'anthropic-beta': 'prompt-caching-2024-07-31,interleaved-thinking-2025-05-14' },
      }),
    );
    expect(completion.stopReason).toBe('content_filter');
    expect(completion.blocks).toEqual([
      { type: 'thinking', text: 'step 1', replay: { protocol: 'anthropic', signature: 'sig_final' } },
      { type: 'text', text: 'cannot comply' },
    ]);
    expect(completion.usage).toEqual({
      inputTokens: 650,
      outputTokens: 25,
      cacheReadInputTokens: 500,
      cacheWriteInputTokens: 50,
    });

    // 2. Crash mid-stream reports failed status via onUsage
    const crashDetails: LLMUsageDetail[] = [];
    mockAnthropicStream.mockReturnValueOnce((async function* () {
      yield {
        type: 'message_start',
        message: { usage: { input_tokens: 300, cache_read_input_tokens: 100, cache_creation_input_tokens: null } },
      };
      throw new Error('socket closed');
    })());
    await expect(completeLLM({
      messages: [{ role: 'user', content: 'mid crash' }],
      maxOutputTokens: 4_096,
      onUsage: (detail) => crashDetails.push(detail),
    })).rejects.toThrow('socket closed');
    expect(crashDetails[0]).toMatchObject({
      status: 'failed',
      errorCode: 'llm/server_error',
    });

    // 3. Invalid tool JSON and missing message_stop error paths
    mockAnthropicStream.mockReturnValueOnce(chunksOf([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't2', name: 'bash' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{bad' } },
      { type: 'content_block_stop', index: 0 },
    ]));
    await expect(completeLLM({ messages: [{ role: 'user', content: 'bad json' }], maxOutputTokens: 4_096 }))
      .rejects.toBeInstanceOf(LLMToolArgumentsError);

    mockAnthropicStream.mockReturnValueOnce(chunksOf([
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
    ]));
    await expect(completeLLM({ messages: [{ role: 'user', content: 'cut' }], maxOutputTokens: 4_096 }))
      .rejects.toBeInstanceOf(LLMIncompleteStreamError);
  });
});

describe('gemini protocol', () => {
  const geminiProtocol = {
    type: 'gemini' as const,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiVersion: 'v1beta' as const,
  };

  it('maps thinkingLevel (including XHIGH), supports video_data/video_url, rejects /openai URLs, and strips $schema', () => {
    expect(usesLegacyGeminiThinkingBudget('gemini-2.5-pro')).toBe(true);
    expect(usesLegacyGeminiThinkingBudget('gemini-3-flash-preview')).toBe(false);

    expect(buildGeminiThinkingConfig('gemini-3-flash', 'off', 4096)).toEqual({
      thinkingLevel: ThinkingLevel.MINIMAL,
    });
    expect(buildGeminiThinkingConfig('gemini-3-flash', 'high', 4096)).toEqual({
      includeThoughts: true,
      thinkingLevel: ThinkingLevel.HIGH,
    });
    expect(buildGeminiThinkingConfig('gemini-3-flash', 'xhigh', 4096)).toEqual({
      includeThoughts: true,
      thinkingLevel: ThinkingLevel.XHIGH,
    });
    expect(buildGeminiThinkingConfig('gemini-2.5-pro', 'off', 4096)).toEqual({
      thinkingBudget: 0,
    });
    expect(buildGeminiThinkingConfig('gemini-2.5-pro', 'high', 4096)).toEqual({
      includeThoughts: true,
      thinkingBudget: 4095,
    });

    expect(normalizeGeminiBaseUrl('https://generativelanguage.googleapis.com/v1beta/')).toBe(
      'https://generativelanguage.googleapis.com',
    );
    expect(() => normalizeGeminiBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai'))
      .toThrow('native Gemini base URL');

    const config = {
      providerId: 'gemini',
      modelId: 'gemini-3-pro',
      protocol: geminiProtocol,
      thinkingMode: 'medium' as const,
    };
    const request = buildGeminiRequest(config, {
      system: [{ content: 'System prompt' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'video_data', data: 'VklE', mimeType: 'video/mp4' },
            { type: 'video_url', url: 'https://example.com/clip.webm' },
          ],
        },
        {
          role: 'assistant',
          modelIdentity: { providerId: 'gemini', modelId: 'gemini-3-pro', protocol: 'gemini' },
          content: [
            { type: 'thinking', text: 'matching thought', replay: { protocol: 'gemini', thoughtSignature: 'sig_g1' } },
            { type: 'tool_call', toolCallId: 'call_img', toolName: 'screenshot', args: {} },
          ],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            toolCallId: 'call_img',
            content: [
              { type: 'text', text: 'ok' },
              { type: 'image_data', data: 'AA==', mimeType: 'image/png' },
            ],
          }],
        },
        {
          role: 'assistant',
          modelIdentity: { providerId: 'gemini', modelId: 'gemini-2.5-flash', protocol: 'gemini' },
          content: [
            { type: 'thinking', text: 'different model thought', replay: { protocol: 'gemini', thoughtSignature: 'sig_old' } },
            { type: 'text', text: 'final' },
          ],
        },
      ],
      tools: [{
        name: 'readFile',
        description: 'Read a file',
        inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: {} },
      }],
    });

    expect(request.config?.systemInstruction).toBe('System prompt');
    expect(request.config?.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: ThinkingLevel.MEDIUM,
    });
    expect(request.config?.tools).toEqual([{
      functionDeclarations: [{
        name: 'readFile',
        description: 'Read a file',
        parametersJsonSchema: { type: 'object', properties: {} },
      }],
    }]);

    expect(request.contents).toEqual([
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'video/mp4', data: 'VklE' } },
          { fileData: { mimeType: 'video/webm', fileUri: 'https://example.com/clip.webm' } },
        ],
      },
      {
        role: 'model',
        parts: [
          { text: 'matching thought', thought: true, thoughtSignature: 'sig_g1' },
          { functionCall: { name: 'screenshot', args: {} } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'screenshot', response: { content: [{ type: 'text', text: 'ok' }] } } },
          { text: '[Images returned by tool call_img]' },
          { inlineData: { mimeType: 'image/png', data: 'AA==' } },
        ],
      },
      {
        role: 'model',
        parts: [{ text: 'final' }],
      },
    ]);
  });

  it('captures thoughtSignature, functionCall, total usage including thoughts, safety stopReason, and fails on missing finishReason', async () => {
    const config: LLMConfig = {
      providerId: 'gemini',
      modelId: 'gemini-3-pro',
      protocol: geminiProtocol,
      apiKey: 'g-key',
      headers: { 'X-Trace': '1' },
      extraBody: { safetySettings: [] },
    };

    mockGeminiGenerateStream.mockResolvedValueOnce(chunksOf([
      {
        candidates: [{
          content: {
            parts: [{ thought: true, text: 'reasoning', thoughtSignature: 'tsig_1' }],
          },
        }],
      },
      {
        candidates: [{
          content: {
            parts: [{ functionCall: { id: 'fc_g1', name: 'bash', args: { cmd: 'pwd' } } }],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: {
          promptTokenCount: 20,
          toolUsePromptTokenCount: 5,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 30,
          cachedContentTokenCount: 8,
        },
      },
    ]));

    const completeLLM = createLLMCompletion(config);
    const completion = await completeLLM({ messages: [{ role: 'user', content: 'run' }] });

    expect(mockGeminiConstructor).toHaveBeenCalledWith({
      apiKey: 'g-key',
      apiVersion: 'v1beta',
      httpOptions: {
        baseUrl: 'https://generativelanguage.googleapis.com',
        headers: { 'X-Trace': '1' },
        extraBody: { safetySettings: [] },
      },
    });
    expect(completion.stopReason).toBe('tool_call');
    expect(completion.blocks).toEqual([
      { type: 'thinking', text: 'reasoning', replay: { protocol: 'gemini', thoughtSignature: 'tsig_1' } },
      { type: 'tool_call', toolCallId: 'fc_g1', toolName: 'bash', args: { cmd: 'pwd' } },
    ]);
    expect(completion.usage).toEqual({
      inputTokens: 25,
      outputTokens: 40,
      cacheReadInputTokens: 8,
    });

    // SAFETY finishReason maps to content_filter
    mockGeminiGenerateStream.mockResolvedValueOnce(chunksOf([
      {
        candidates: [{
          content: { parts: [{ text: 'blocked' }] },
          finishReason: 'SAFETY',
        }],
      },
    ]));
    const filtered = await completeLLM({ messages: [{ role: 'user', content: 'unsafe' }] });
    expect(filtered.stopReason).toBe('content_filter');

    mockGeminiGenerateStream.mockResolvedValueOnce(chunksOf([
      { candidates: [{ content: { parts: [{ text: 'truncated' }] } }] },
    ]));
    await expect(completeLLM({ messages: [{ role: 'user', content: 'cut' }] }))
      .rejects.toBeInstanceOf(LLMIncompleteStreamError);
  });
});
