import { describe, expect, it } from 'vitest';
import {
  estimateRequestTokens,
  estimateTextTokens,
  type LLMTool,
  type Message,
  type SystemMessage,
} from '../src/index.js';

describe('token estimation', () => {
  it('estimates plain text and message framing overhead', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateRequestTokens({ messages: [] })).toBe(0);
    expect(estimateTextTokens('abcd你好')).toBe(3);
    expect(estimateTextTokens('😀')).toBe(2);
    expect(estimateRequestTokens({
      messages: [{ role: 'user', content: 'abcd你好' }],
    })).toBe(13);
  });

  it('includes separate system messages and fixed estimates for media parts', () => {
    const system: readonly SystemMessage[] = [{ content: 'abcd' }];
    const messages: readonly Message[] = [{
      role: 'user',
      content: [
        { type: 'text', text: 'check' },
        { type: 'image_data', data: 'base64', mimeType: 'image/png' },
        { type: 'audio_data', data: 'base64', mimeType: 'audio/mpeg' },
        { type: 'video_data', data: 'base64', mimeType: 'video/mp4' },
        { type: 'file_data', data: 'base64', mimeType: 'application/pdf' },
      ],
    }];

    expect(estimateRequestTokens({ system, messages })).toBe(
      10 + 1 + 10 + estimateTextTokens('check') + 5_334 + 8_000 + 8_000 + 8_000,
    );
  });

  it('estimates assistant thinking, tool_call, tool_result images, and tool definitions', () => {
    const messages: readonly Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'abcd' },
          { type: 'tool_call', toolCallId: 'call-1', toolName: 'Read', args: { path: 'a.ts' } },
        ],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          toolCallId: 'call-1',
          content: [{ type: 'image_url', url: 'https://example.com/a.png' }],
        }],
      },
    ];
    const tools: readonly LLMTool[] = [{
      name: 'Read',
      description: 'Read a file',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    }];

    const assistantTokens = 10 + 1 + 20 + estimateTextTokens(JSON.stringify({ path: 'a.ts' }));
    const toolResultTokens = 10 + 5_334;
    const toolTokens = 20 + estimateTextTokens(JSON.stringify({
      name: tools[0]!.name,
      description: tools[0]!.description,
      parameters: tools[0]!.inputSchema,
    }));

    expect(estimateRequestTokens({ messages, tools })).toBe(
      assistantTokens + toolResultTokens + toolTokens,
    );
  });
});
