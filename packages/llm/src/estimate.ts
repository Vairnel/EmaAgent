import type {
  AssistantBlock,
  ContentPart,
  LLMTool,
  Message,
  SystemMessage,
  ToolResultContentPart,
} from './types.js';

/** Fixed rough token estimates used when media parts carry no dimensions, duration, or page count. */
const IMAGE_FALLBACK_TOKENS = 5_334;
const AUDIO_FALLBACK_TOKENS = 8_000;
const VIDEO_FALLBACK_TOKENS = 8_000;
const DOCUMENT_FALLBACK_TOKENS = 8_000;

export interface EstimateRequestTokensInput {
  readonly system?: readonly SystemMessage[];
  readonly messages: readonly Message[];
  readonly tools?: readonly LLMTool[];
}

/**
 * Rough token estimate over UTF-16 code units: 1 token per 4 ASCII units and per 1.5 non-ASCII units.
 * Used for local budget checks and UI approximations; actual billing always uses provider-reported usage.
 */
export function estimateTextTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) < 128) {
      ascii += 1;
    } else {
      nonAscii += 1;
    }
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

/**
 * Estimates total input tokens for an LLM request ({ system?, messages, tools? }).
 * Reserves 10 tokens per system/conversation message for role and framing overhead.
 */
export function estimateRequestTokens(input: EstimateRequestTokensInput): number {
  let total = 0;

  for (const systemMessage of input.system ?? []) {
    total += 10 + estimateTextTokens(systemMessage.content);
  }

  for (const message of input.messages) {
    total += 10;
    if (typeof message.content === 'string') {
      total += estimateTextTokens(message.content);
      continue;
    }

    if (message.role === 'assistant') {
      for (const block of message.content) {
        total += estimateAssistantBlock(block);
      }
      continue;
    }

    for (const block of message.content) {
      if (block.type === 'tool_result') {
        if (typeof block.content === 'string') {
          total += estimateTextTokens(block.content);
        } else {
          for (const part of block.content) {
            total += estimateToolResultPart(part);
          }
        }
      } else {
        total += estimateMediaPart(block);
      }
    }
  }

  for (const tool of input.tools ?? []) {
    total += estimateToolDefinition(tool);
  }
  return total;
}

function estimateAssistantBlock(block: AssistantBlock): number {
  switch (block.type) {
    case 'text':
      return estimateTextTokens(block.text);
    case 'thinking':
      return estimateTextTokens(block.text ?? '');
    case 'tool_call':
      return 20 + estimateSerializedValue(block.args);
  }
}

function estimateMediaPart(part: ContentPart): number {
  switch (part.type) {
    case 'text':
      return estimateTextTokens(part.text);
    case 'image_data':
    case 'image_url':
      return IMAGE_FALLBACK_TOKENS;
    case 'audio_data':
      return AUDIO_FALLBACK_TOKENS;
    case 'video_data':
    case 'video_url':
      return VIDEO_FALLBACK_TOKENS;
    case 'file_data':
    case 'file_url':
      return DOCUMENT_FALLBACK_TOKENS;
  }
}

function estimateToolResultPart(part: ToolResultContentPart): number {
  if (part.type === 'text') {
    return estimateTextTokens(part.text);
  }
  return IMAGE_FALLBACK_TOKENS;
}

function estimateToolDefinition(tool: LLMTool): number {
  try {
    return 20 + estimateTextTokens(JSON.stringify({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }));
  } catch {
    return 1_000;
  }
}

function estimateSerializedValue(value: unknown): number {
  try {
    return estimateTextTokens(JSON.stringify(value) ?? 'null');
  } catch {
    return 1_000;
  }
}
