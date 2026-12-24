import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
} from '@google/genai';
import type {
  Content,
  FunctionDeclaration,
  GenerateContentConfig,
  GenerateContentParameters,
  GenerateContentResponse,
  Part,
  ThinkingConfig,
  ToolConfig,
} from '@google/genai';
import { randomUUID } from 'node:crypto';
import {
  LLMIncompleteStreamError,
  normalizeLLMError,
  rethrowIfAborted,
} from '../errors.js';
import {
  isSameModelIdentity,
  type AssistantBlock,
  type ContentPart,
  type LLMConfig,
  type LLMProtocol,
  type LLMRequest,
  type LLMStopReason,
  type LLMStream,
  type LLMStreamEvent,
  type LLMTool,
  type Message,
  type SystemMessage,
  type ThinkingMode,
  type ToolResultBlock,
  type UserBlock,
} from '../types.js';
import { createLLMTokenUsage, type LLMTokenUsage } from '../usage.js';

type GeminiConfig = LLMConfig<Extract<LLMProtocol, { type: 'gemini' }>>;

type ActiveThinkingEffort = Exclude<ThinkingMode, 'auto' | 'off'>;

const LEGACY_GEMINI_BUDGET_TOKENS: Record<ActiveThinkingEffort, number> = {
  low: 2_000,
  medium: 8_000,
  high: 16_000,
  xhigh: 24_000,
  max: 32_000,
};

/**
 * Gemini 2.5 and 2.0 thinking models use numeric thinkingBudget.
 * Gemini 3+ models reject thinkingBudget and require discrete thinkingLevel instead.
 */
export function usesLegacyGeminiThinkingBudget(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.includes('gemini-2.5')
    || lower.includes('gemini-2-5')
    || lower.includes('gemini-2.0');
}

export function buildGeminiThinkingConfig(
  modelId: string,
  thinkingMode: ThinkingMode | undefined,
  maxOutputTokens: number | undefined,
): ThinkingConfig | undefined {
  const mode = thinkingMode ?? 'auto';
  if (mode === 'auto') return undefined;

  if (usesLegacyGeminiThinkingBudget(modelId)) {
    if (mode === 'off') return { thinkingBudget: 0 };
    const desired = LEGACY_GEMINI_BUDGET_TOKENS[mode];
    return {
      includeThoughts: true,
      // Reserve at least 1 token for visible output when maxOutputTokens is set.
      thinkingBudget: maxOutputTokens === undefined
        ? desired
        : Math.max(0, Math.min(desired, maxOutputTokens - 1)),
    };
  }

  if (mode === 'off') {
    return { thinkingLevel: ThinkingLevel.MINIMAL };
  }
  const thinkingLevel = mapGeminiThinkingLevel(mode);
  return { includeThoughts: true, thinkingLevel };
}

export function createGeminiProtocol(config: GeminiConfig): LLMStream {
  const baseUrl = normalizeGeminiBaseUrl(config.protocol.baseUrl);
  const client = new GoogleGenAI({
    apiKey: config.apiKey ?? '',
    apiVersion: config.protocol.apiVersion,
    httpOptions: {
      ...(baseUrl ? { baseUrl } : {}),
      ...(config.headers ? { headers: { ...config.headers } } : {}),
      ...(config.extraBody ? { extraBody: { ...config.extraBody } } : {}),
    },
  });

  return (request) => streamGemini(client, config, request);
}

/** Exported for protocol request-shape tests. */
export function buildGeminiRequest(
  config: GeminiConfig,
  request: LLMRequest,
): GenerateContentParameters {
  const { system, contents } = toGeminiContents(request.system, request.messages, config);
  const generateConfig: GenerateContentConfig = {
    ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.signal ? { abortSignal: request.signal } : {}),
  };

  if (system) {
    generateConfig.systemInstruction = system;
  }
  if (request.tools?.length && request.toolChoice !== 'none') {
    generateConfig.tools = [{
      functionDeclarations: request.tools.map(toGeminiFunctionDeclaration),
    }];
    generateConfig.toolConfig = toGeminiToolConfig(request.toolChoice);
  }
  const thinkingConfig = buildGeminiThinkingConfig(
    config.modelId,
    config.thinkingMode,
    request.maxOutputTokens,
  );
  if (thinkingConfig) {
    generateConfig.thinkingConfig = thinkingConfig;
  }

  return { model: config.modelId, contents, config: generateConfig };
}

async function* streamGemini(
  client: GoogleGenAI,
  config: GeminiConfig,
  request: LLMRequest,
): AsyncIterable<LLMStreamEvent> {
  let stream: AsyncGenerator<GenerateContentResponse>;
  try {
    stream = await client.models.generateContentStream(buildGeminiRequest(config, request));
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  let stopReason: LLMStopReason = 'stop';
  let receivedFinishReason = false;
  let nextBlockIndex = 0;
  let thinkingBlockIndex: number | undefined;
  let thinkingCompleted = false;
  const thinkingSignatures = new Map<number, string>();
  let textBlockIndex: number | undefined;
  let lastUsage: LLMTokenUsage | undefined;

  try {
    for await (const chunk of stream) {
      if (chunk.usageMetadata) {
        lastUsage = createGeminiUsage(chunk.usageMetadata);
      }

      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if (part.thought) {
          thinkingBlockIndex ??= nextBlockIndex++;
          const thoughtSignature = typeof part.thoughtSignature === 'string'
            ? part.thoughtSignature
            : undefined;
          if (thoughtSignature) {
            thinkingSignatures.set(thinkingBlockIndex, thoughtSignature);
          }
          if (part.text) {
            yield {
              type: 'thinking_delta',
              blockIndex: thinkingBlockIndex,
              delta: part.text,
            };
          }
          continue;
        }
        if (part.text) {
          textBlockIndex ??= nextBlockIndex++;
          yield { type: 'text_delta', blockIndex: textBlockIndex, delta: part.text };
        }
        if (part.functionCall) {
          if (!part.functionCall.name) {
            throw new Error('gemini protocol returned a functionCall without a name');
          }
          yield {
            type: 'tool_call_completed',
            blockIndex: nextBlockIndex++,
            toolCallId: part.functionCall.id ?? `gemini-${randomUUID()}`,
            toolName: part.functionCall.name,
            args: part.functionCall.args ?? {},
          };
          // Keep text emitted after tool calls as a distinct block.
          textBlockIndex = undefined;
          stopReason = 'tool_call';
        }
      }

      const finishReason = chunk.candidates?.[0]?.finishReason;
      if (finishReason && String(finishReason) !== 'FINISH_REASON_UNSPECIFIED') {
        receivedFinishReason = true;
        if (stopReason === 'stop') {
          stopReason = mapStopReason(String(finishReason));
        }
      }
    }
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  request.signal?.throwIfAborted();
  // Gemini streams do not emit per-block end markers; deliver the final thinking signature once chunks end.
  if (thinkingBlockIndex !== undefined && !thinkingCompleted) {
    thinkingCompleted = true;
    const thoughtSignature = thinkingSignatures.get(thinkingBlockIndex);
    yield {
      type: 'thinking_completed',
      blockIndex: thinkingBlockIndex,
      ...(thoughtSignature
        ? { replay: { protocol: 'gemini' as const, thoughtSignature } }
        : {}),
    };
  }
  if (!receivedFinishReason) throw new LLMIncompleteStreamError('gemini');
  yield {
    type: 'done',
    stopReason,
    usage: lastUsage ?? { inputTokens: 0, outputTokens: 0 },
  };
}

function createGeminiUsage(usage: GenerateContentResponse['usageMetadata']): LLMTokenUsage {
  return createLLMTokenUsage({
    inputTokens: (usage?.promptTokenCount ?? 0) + (usage?.toolUsePromptTokenCount ?? 0),
    outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    cacheReadInputTokens: usage?.cachedContentTokenCount,
  });
}

export function toGeminiContents(
  systemMessages: readonly SystemMessage[] | undefined,
  messages: readonly Message[],
  config: Pick<LLMConfig, 'providerId' | 'modelId' | 'protocol'>,
): { system: string | undefined; contents: Content[] } {
  const system = systemMessages && systemMessages.length > 0
    ? systemMessages.map((item) => item.content).join('\n\n')
    : undefined;
  const contents: Content[] = [];
  const toolNamesByCallId = new Map<string, string>();
  const pendingToolImages: Part[] = [];

  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return;
    appendGeminiUser(contents, [...pendingToolImages]);
    pendingToolImages.length = 0;
  };

  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const block of message.content) {
      if (block.type === 'tool_call') {
        toolNamesByCallId.set(block.toolCallId, block.toolName);
      }
    }
  }

  for (const message of messages) {
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        flushToolImages();
        appendGeminiUser(contents, [{ text: message.content }]);
        continue;
      }
      const parts: Part[] = [];
      for (const block of message.content as readonly UserBlock[]) {
        if (block.type === 'tool_result') {
          const toolResult = block as ToolResultBlock;
          parts.push({
            functionResponse: {
              name: toolNamesByCallId.get(toolResult.toolCallId) ?? toolResult.toolCallId,
              response: toGeminiToolResponse(toolResult),
            },
          });
          if (typeof toolResult.content !== 'string') {
            const images = toolResult.content.filter((part) => part.type !== 'text');
            if (images.length > 0) {
              pendingToolImages.push({ text: `[Images returned by tool ${toolResult.toolCallId}]` });
              pendingToolImages.push(...images.map(toGeminiPart));
            }
          }
        } else {
          if (parts.length > 0) {
            appendGeminiUser(contents, [...parts]);
            parts.length = 0;
          }
          flushToolImages();
          parts.push(toGeminiPart(block as ContentPart));
        }
      }
      if (parts.length > 0) appendGeminiUser(contents, parts);
      continue;
    }

    flushToolImages();
    const parts: Part[] = [];
    // Replay historical thinking blocks only when modelIdentity matches the current LLMConfig.
    const replayThought = isSameModelIdentity(message.modelIdentity, config);
    for (const block of message.content as readonly AssistantBlock[]) {
      if (block.type === 'text') {
        parts.push({ text: block.text });
      }
      if (block.type === 'tool_call') {
        parts.push({
          functionCall: {
            name: block.toolName,
            args: block.args as Record<string, unknown>,
          },
        });
      }
      if (
        block.type === 'thinking'
        && replayThought
        && block.text !== undefined
        && block.replay?.protocol === 'gemini'
      ) {
        parts.push({
          text: block.text,
          thought: true,
          thoughtSignature: block.replay.thoughtSignature,
        } as Part);
      }
    }
    if (parts.length > 0) contents.push({ role: 'model', parts });
  }

  // Gemini functionResponse payloads carry JSON only; append tool images afterward with their call ID label.
  flushToolImages();
  return { system, contents };
}

function appendGeminiUser(contents: Content[], parts: Part[]): void {
  const previous = contents.at(-1);
  if (previous?.role !== 'user') {
    contents.push({ role: 'user', parts });
    return;
  }
  contents[contents.length - 1] = {
    role: 'user',
    parts: [...(previous.parts ?? []), ...parts],
  };
}

function toGeminiPart(part: ContentPart): Part {
  switch (part.type) {
    case 'text':
      return { text: part.text };
    case 'image_data':
    case 'audio_data':
    case 'video_data':
    case 'file_data':
      return { inlineData: { mimeType: part.mimeType, data: part.data } };
    case 'image_url':
      return { fileData: { mimeType: inferMimeTypeFromUri(part.url), fileUri: part.url } };
    case 'video_url':
      return { fileData: { mimeType: part.mimeType ?? inferMimeTypeFromUri(part.url), fileUri: part.url } };
    case 'file_url':
      return { fileData: { mimeType: part.mimeType, fileUri: part.url } };
  }
}

function toGeminiToolResponse(toolResult: ToolResultBlock): Record<string, unknown> {
  if (typeof toolResult.content !== 'string') {
    return { content: toolResult.content.filter((part) => part.type === 'text') };
  }
  try {
    const parsed = JSON.parse(toolResult.content);
    return parsed && typeof parsed === 'object'
      ? parsed as Record<string, unknown>
      : { content: parsed };
  } catch {
    return { content: toolResult.content };
  }
}

function toGeminiFunctionDeclaration(tool: LLMTool): FunctionDeclaration {
  // Gemini rejects JSON Schema $schema meta-fields inside function declarations.
  const { $schema, ...inputSchema } = tool.inputSchema;
  void $schema;
  return {
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: inputSchema,
  };
}

function toGeminiToolConfig(choice: LLMRequest['toolChoice']): ToolConfig {
  if (choice === undefined || choice === 'auto') {
    return { functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } };
  }
  if (choice === 'none') {
    return { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } };
  }
  return {
    functionCallingConfig: {
      mode: FunctionCallingConfigMode.ANY,
      allowedFunctionNames: [choice.name],
    },
  };
}

function mapGeminiThinkingLevel(mode: ActiveThinkingEffort): ThinkingLevel {
  switch (mode) {
    case 'low':
      return ThinkingLevel.LOW;
    case 'medium':
      return ThinkingLevel.MEDIUM;
    case 'high':
      return ThinkingLevel.HIGH;
    case 'xhigh':
    case 'max':
      return ThinkingLevel.XHIGH;
  }
}

export function normalizeGeminiBaseUrl(baseUrl: string): string | undefined {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return undefined;
  if (clean.endsWith('/openai') || clean.includes('/openai/')) {
    throw new Error('gemini protocol requires a native Gemini base URL, not an OpenAI-compatible URL');
  }
  return clean.replace(/\/v1(beta|alpha)?$/, '');
}

function inferMimeTypeFromUri(uri: string): string {
  let path = uri;
  try {
    path = new URL(uri).pathname;
  } catch {
    // Fall back to extension inspection on the raw string without performing network I/O.
  }
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

function mapStopReason(reason: string): LLMStopReason {
  if (reason === 'MAX_TOKENS') return 'max_tokens';
  if (reason === 'STOP') return 'stop';
  return 'content_filter';
}
