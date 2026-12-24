import { LLMInputUnsupportedError } from './errors.js';
import type {
  ContentPart,
  LLMProtocolType,
  Message,
  ToolResultBlock,
  ToolResultContentPart,
  UserBlock,
} from './types.js';

const ANTHROPIC_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const ANTHROPIC_DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'text/plain',
]);

const MAX_TEXT_PREVIEW_CHARS = 80;
const MAX_URL_PREVIEW_CHARS = 120;

/** Validates user content parts before sending so unsupported media fails fast with an exact block location and safe preview. */
export function validateProtocolInput(
  protocol: LLMProtocolType,
  messages: readonly Message[],
): void {
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]!;
    if (message.role !== 'user' || typeof message.content === 'string') continue;

    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex]!;
      if (block.type === 'tool_result') {
        validateToolResult(protocol, block, messageIndex, blockIndex);
      } else {
        validateContentPart(protocol, block, messageIndex, blockIndex);
      }
    }
  }
}

function validateContentPart(
  protocol: LLMProtocolType,
  part: ContentPart,
  messageIndex: number,
  blockIndex: number,
): void {
  if (protocol === 'completions') {
    if (part.type === 'file_data' || part.type === 'file_url') {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), 'Chat Completions does not support file content parts');
    }
    if (part.type === 'video_data' || part.type === 'video_url') {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), 'Chat Completions does not support video content parts');
    }
    if (part.type === 'audio_data' && !isSupportedCompletionsAudio(part.mimeType)) {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), `Unsupported audio MIME type "${part.mimeType}"`);
    }
    return;
  }

  if (protocol === 'responses') {
    if (part.type === 'audio_data') {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), 'OpenAI Responses input does not support audio content parts');
    }
    if (part.type === 'video_data' || part.type === 'video_url') {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), 'OpenAI Responses input does not support video content parts');
    }
    return;
  }

  if (protocol === 'anthropic') {
    if (part.type === 'audio_data') {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), 'Anthropic Messages does not support audio content parts');
    }
    if (part.type === 'video_data' || part.type === 'video_url') {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), 'Anthropic Messages does not support video content parts');
    }
    if (part.type === 'image_data' && !ANTHROPIC_IMAGE_MIME_TYPES.has(part.mimeType)) {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), `Unsupported image MIME type "${part.mimeType}"`);
    }
    if (part.type === 'file_data' && !ANTHROPIC_DOCUMENT_MIME_TYPES.has(part.mimeType)) {
      fail(protocol, messageIndex, blockIndex, part.type, describeContentPart(part), `Unsupported Anthropic document MIME type "${part.mimeType}"`);
    }
  }
}

function validateToolResult(
  protocol: LLMProtocolType,
  block: ToolResultBlock,
  messageIndex: number,
  blockIndex: number,
): void {
  if (typeof block.content === 'string') return;

  for (const part of block.content) {
    if (
      protocol === 'anthropic'
      && part.type === 'image_data'
      && !ANTHROPIC_IMAGE_MIME_TYPES.has(part.mimeType)
    ) {
      const preview = `toolCallId=${block.toolCallId}, ${describeToolResultPart(part)}`;
      fail(protocol, messageIndex, blockIndex, 'tool_result', preview, `Unsupported image MIME type "${part.mimeType}"`);
    }
  }
}

function describeContentPart(part: ContentPart): string {
  switch (part.type) {
    case 'text':
      return `"${truncate(part.text, MAX_TEXT_PREVIEW_CHARS)}"`;
    case 'image_url':
      return truncate(part.url, MAX_URL_PREVIEW_CHARS);
    case 'video_url':
      return part.mimeType
        ? `${part.mimeType}, ${truncate(part.url, MAX_URL_PREVIEW_CHARS)}`
        : truncate(part.url, MAX_URL_PREVIEW_CHARS);
    case 'file_url':
      return [part.filename, part.mimeType, truncate(part.url, MAX_URL_PREVIEW_CHARS)]
        .filter(Boolean)
        .join(', ');
    case 'image_data':
    case 'audio_data':
    case 'video_data':
      return `${part.mimeType}, ~${formatBase64Size(part.data)}`;
    case 'file_data':
      return [part.filename, part.mimeType, `~${formatBase64Size(part.data)}`]
        .filter(Boolean)
        .join(', ');
  }
}

function describeToolResultPart(part: ToolResultContentPart): string {
  if (part.type === 'text') return `"${truncate(part.text, MAX_TEXT_PREVIEW_CHARS)}"`;
  if (part.type === 'image_url') return truncate(part.url, MAX_URL_PREVIEW_CHARS);
  return `${part.mimeType}, ~${formatBase64Size(part.data)}`;
}

function truncate(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars)}...`;
}

function formatBase64Size(base64: string): string {
  const bytes = Math.floor((base64.length * 3) / 4);
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function isSupportedCompletionsAudio(mimeType: string): boolean {
  return mimeType === 'audio/wav'
    || mimeType === 'audio/mp3'
    || mimeType === 'audio/mpeg';
}

function fail(
  protocol: LLMProtocolType,
  messageIndex: number,
  blockIndex: number,
  contentType: UserBlock['type'],
  inputPreview: string,
  detail: string,
): never {
  throw new LLMInputUnsupportedError(protocol, messageIndex, blockIndex, contentType, inputPreview, detail);
}
