import Anthropic from '@anthropic-ai/sdk';
import {
  LLMIncompleteStreamError,
  LLMToolArgumentsError,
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
  type ToolResultContentPart,
  type UserBlock,
} from '../types.js';
import { createLLMTokenUsage, type LLMTokenUsage } from '../usage.js';

type AnthropicConfig = LLMConfig<Extract<LLMProtocol, { type: 'anthropic' }>>;
type ActiveThinkingEffort = Exclude<ThinkingMode, 'auto' | 'off'>;

const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14';
/** Anthropic API 2026-10-21 removed temperature/top_p/top_k and returns HTTP 400 if temperature is sent. */
const ANTHROPIC_TEMPERATURE_REMOVED_VERSION = '2026-10-21';
// Legacy Claude thinking budgets require at least 1024 tokens and strictly less than max_tokens.
const MIN_THINKING_BUDGET_TOKENS = 1_024;
const LEGACY_EFFORT_BUDGET_TOKENS: Record<ActiveThinkingEffort, number> = {
  low: 2_000,
  medium: 8_000,
  high: 16_000,
  xhigh: 24_000,
  max: 32_000,
};

/**
 * Legacy Claude 3.7 through 4.6 models expect explicit thinking.budget_tokens.
 * Claude 4.7+, Claude 5+, and Anthropic-compatible endpoints such as DeepSeek use adaptive thinking + output_config.effort.
 */
export function usesLegacyAnthropicThinkingBudget(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude-3-7') || lower.includes('claude-3.7')) {
    return true;
  }
  const match = lower.match(/claude-(?:(?:sonnet|opus|haiku)-)?4(?:[.-](\d+))?(?:-|$)/);
  if (!match) return false;
  const secondSegment = match[1];
  // No minor version or an 8-digit release date (such as claude-sonnet-4-20250514) indicates Claude 4.0.
  if (!secondSegment || secondSegment.length >= 6) return true;
  return Number(secondSegment) <= 6;
}

/** Older Anthropic API versions (such as 2023-06-01) accept temperature; 2026-10-21 and newer reject it with HTTP 400. */
export function supportsAnthropicTemperature(apiVersion: string): boolean {
  return apiVersion < ANTHROPIC_TEMPERATURE_REMOVED_VERSION;
}

export function createAnthropicProtocol(config: AnthropicConfig): LLMStream {
  const client = new Anthropic({
    apiKey: config.apiKey ?? '',
    baseURL: config.protocol.baseUrl,
    defaultHeaders: {
      'anthropic-version': config.protocol.apiVersion,
      ...config.headers,
    },
    maxRetries: 0,
  });

  return (request) => streamAnthropic(client, config, request);
}

/** Exported for protocol request-shape tests. */
export function buildAnthropicBody(
  config: AnthropicConfig,
  request: LLMRequest,
): Record<string, unknown> {
  if (request.maxOutputTokens === undefined) {
    throw new TypeError('anthropic protocol requires maxOutputTokens');
  }

  const { system, messages } = toAnthropicMessages(
    request.system,
    request.messages,
    config,
    config.protocol.promptCaching,
  );
  const tools = request.toolChoice === 'none'
    ? undefined
    : request.tools?.map(toAnthropicTool);

  const thinkingMode = config.thinkingMode ?? 'auto';
  const thinkingActive = thinkingMode !== 'auto' && thinkingMode !== 'off';
  const body: Record<string, unknown> = {
    model: config.modelId,
    messages,
    max_tokens: request.maxOutputTokens,
    ...(system ? { system } : {}),
    ...(tools?.length ? { tools, tool_choice: toAnthropicToolChoice(request.toolChoice) } : {}),
  };

  if (supportsAnthropicTemperature(config.protocol.apiVersion)) {
    // Legacy Anthropic API versions require temperature: 1 while thinking is enabled.
    if (thinkingActive) {
      body.temperature = 1;
    } else if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
  }

  if (thinkingMode === 'off') {
    body.thinking = { type: 'disabled' };
  } else if (thinkingActive) {
    if (usesLegacyAnthropicThinkingBudget(config.modelId)) {
      if (request.maxOutputTokens <= MIN_THINKING_BUDGET_TOKENS) {
        throw new TypeError(
          `Legacy Anthropic thinking requires maxOutputTokens > ${MIN_THINKING_BUDGET_TOKENS} (received ${request.maxOutputTokens})`,
        );
      }
      const desired = LEGACY_EFFORT_BUDGET_TOKENS[thinkingMode];
      body.thinking = {
        type: 'enabled',
        budget_tokens: Math.max(
          MIN_THINKING_BUDGET_TOKENS,
          Math.min(desired, request.maxOutputTokens - 1),
        ),
      };
    } else {
      body.thinking = { type: 'adaptive' };
      body.output_config = { effort: thinkingMode };
    }
  }

  return config.extraBody ? { ...body, ...config.extraBody } : body;
}

async function* streamAnthropic(
  client: Anthropic,
  config: AnthropicConfig,
  request: LLMRequest,
): AsyncIterable<LLMStreamEvent> {
  const body = buildAnthropicBody(config, request);
  const thinkingMode = config.thinkingMode ?? 'auto';
  const thinkingActive = thinkingMode !== 'auto' && thinkingMode !== 'off';

  let stream: AsyncIterable<Anthropic.MessageStreamEvent>;
  try {
    stream = client.messages.stream(
      body as unknown as Anthropic.Messages.MessageStreamParams,
      {
        signal: request.signal,
        headers: thinkingActive ? mergeAnthropicBetaHeader(config.headers) : undefined,
      },
    );
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  const toolBlocks = new Map<number, { toolCallId: string; toolName: string; argsJson: string }>();
  const thinkingSignatures = new Map<number, string>();
  let uncachedInputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens: number | null | undefined;
  let cacheWriteInputTokens: number | null | undefined;
  let stopReason: LLMStopReason = 'stop';
  let receivedMessageStop = false;

  const currentUsage = (): LLMTokenUsage => createAnthropicUsage(
    uncachedInputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
  );

  try {
    for await (const event of stream) {
      switch (event.type) {
        case 'message_start':
          uncachedInputTokens = event.message.usage.input_tokens;
          cacheReadInputTokens = event.message.usage.cache_read_input_tokens;
          cacheWriteInputTokens = event.message.usage.cache_creation_input_tokens;
          break;
        case 'content_block_start':
          if (event.content_block.type === 'tool_use') {
            toolBlocks.set(event.index, {
              toolCallId: event.content_block.id,
              toolName: event.content_block.name,
              argsJson: '',
            });
          } else if (event.content_block.type === 'thinking') {
            thinkingSignatures.set(event.index, '');
          }
          break;
        case 'content_block_delta':
          if (event.delta.type === 'text_delta') {
            yield { type: 'text_delta', blockIndex: event.index, delta: event.delta.text };
          } else if (event.delta.type === 'thinking_delta') {
            yield { type: 'thinking_delta', blockIndex: event.index, delta: event.delta.thinking };
          } else if (event.delta.type === 'signature_delta') {
            thinkingSignatures.set(
              event.index,
              (thinkingSignatures.get(event.index) ?? '') + event.delta.signature,
            );
          } else if (event.delta.type === 'input_json_delta') {
            const toolBlock = toolBlocks.get(event.index);
            if (toolBlock) {
              toolBlock.argsJson += event.delta.partial_json;
              yield {
                type: 'tool_call_delta',
                blockIndex: event.index,
                toolCallId: toolBlock.toolCallId,
                toolName: toolBlock.toolName,
                argsDelta: event.delta.partial_json,
              };
            }
          }
          break;
        case 'content_block_stop': {
          const toolBlock = toolBlocks.get(event.index);
          if (toolBlock) {
            let args: unknown;
            try {
              args = JSON.parse(toolBlock.argsJson);
            } catch (error) {
              throw new LLMToolArgumentsError(
                'anthropic',
                toolBlock.toolCallId,
                toolBlock.toolName,
                error,
              );
            }
            yield {
              type: 'tool_call_completed',
              blockIndex: event.index,
              toolCallId: toolBlock.toolCallId,
              toolName: toolBlock.toolName,
              args,
            };
            toolBlocks.delete(event.index);
          }
          if (thinkingSignatures.has(event.index)) {
            const signature = thinkingSignatures.get(event.index);
            yield {
              type: 'thinking_completed',
              blockIndex: event.index,
              ...(signature
                ? { replay: { protocol: 'anthropic' as const, signature } }
                : {}),
            };
            thinkingSignatures.delete(event.index);
          }
          break;
        }
        case 'message_delta':
          outputTokens = event.usage.output_tokens;
          stopReason = mapStopReason(event.delta.stop_reason);
          break;
        case 'message_stop':
          receivedMessageStop = true;
          break;
        default:
          break;
      }
    }
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  request.signal?.throwIfAborted();
  if (!receivedMessageStop) throw new LLMIncompleteStreamError('anthropic');
  yield { type: 'done', stopReason, usage: currentUsage() };
}

export function toAnthropicMessages(
  systemMessages: readonly SystemMessage[] | undefined,
  messages: readonly Message[],
  config: Pick<LLMConfig, 'providerId' | 'modelId' | 'protocol'>,
  promptCaching: boolean,
): {
  system: Anthropic.MessageCreateParams['system'];
  messages: Anthropic.MessageParam[];
} {
  const system: Anthropic.TextBlockParam[] = [];
  for (const item of systemMessages ?? []) {
    system.push({
      type: 'text',
      text: item.content,
      ...(promptCaching && item.cacheBreakpoint
        ? { cache_control: { type: 'ephemeral' as const } }
        : {}),
    });
  }

  const result: Anthropic.MessageParam[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        appendAnthropicUser(
          result,
          promptCaching && message.cacheBreakpoint
            ? [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }]
            : message.content,
        );
        continue;
      }
      const content: Anthropic.ContentBlockParam[] = [];
      for (const block of message.content as readonly UserBlock[]) {
        if (block.type === 'tool_result') {
          const toolResult = block as ToolResultBlock;
          content.push({
            type: 'tool_result',
            tool_use_id: toolResult.toolCallId,
            content: typeof toolResult.content === 'string'
              ? toolResult.content
              : toolResult.content.map(toAnthropicToolResultPart),
            is_error: toolResult.isError,
          });
        } else {
          content.push(toAnthropicContentPart(block as ContentPart));
        }
      }
      if (promptCaching && message.cacheBreakpoint) {
        setLastCacheBreakpoint(content);
      }
      appendAnthropicUser(result, content);
      continue;
    }

    const content: Anthropic.ContentBlockParam[] = [];
    // Replay historical thinking blocks only when modelIdentity matches the current LLMConfig.
    const replayThinking = isSameModelIdentity(message.modelIdentity, config);
    for (const block of message.content as readonly AssistantBlock[]) {
      if (block.type === 'text') {
        content.push({ type: 'text', text: block.text });
      }
      if (
        block.type === 'thinking'
        && replayThinking
        && block.text !== undefined
        && block.replay?.protocol === 'anthropic'
      ) {
        content.push({
          type: 'thinking',
          thinking: block.text,
          signature: block.replay.signature,
        } as Anthropic.ContentBlockParam);
      }
      if (block.type === 'tool_call') {
        content.push({
          type: 'tool_use',
          id: block.toolCallId,
          name: block.toolName,
          input: block.args as Record<string, unknown>,
        });
      }
    }
    if (promptCaching && message.cacheBreakpoint) {
      setLastCacheBreakpoint(content);
    }
    result.push({ role: 'assistant', content });
  }

  return { system: system.length > 0 ? system : undefined, messages: result };
}

function appendAnthropicUser(
  messages: Anthropic.MessageParam[],
  content: string | Anthropic.ContentBlockParam[],
): void {
  // Tool results may be stored as separate user messages; merge adjacent user turns so Anthropic accepts the batch.
  const previous = messages.at(-1);
  if (previous?.role !== 'user') {
    messages.push({ role: 'user', content });
    return;
  }
  const previousBlocks: Anthropic.ContentBlockParam[] = typeof previous.content === 'string'
    ? [{ type: 'text', text: previous.content }]
    : [...previous.content];
  const nextBlocks: Anthropic.ContentBlockParam[] = typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content;
  messages[messages.length - 1] = {
    role: 'user',
    content: [...previousBlocks, ...nextBlocks],
  };
}

function toAnthropicContentPart(part: ContentPart): Anthropic.ContentBlockParam {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'image_url':
      return { type: 'image', source: { type: 'url', url: part.url } };
    case 'image_data':
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.mimeType as Anthropic.Base64ImageSource['media_type'],
          data: part.data,
        },
      };
    case 'file_data':
      return {
        type: 'document',
        source: { type: 'base64', media_type: part.mimeType, data: part.data },
      } as Anthropic.ContentBlockParam;
    case 'file_url':
      return {
        type: 'document',
        source: { type: 'url', url: part.url },
      } as Anthropic.ContentBlockParam;
    case 'audio_data':
    case 'video_data':
    case 'video_url':
      throw new TypeError(`anthropic ${part.type} content must be rejected by validateProtocolInput before conversion`);
  }
}

function toAnthropicToolResultPart(
  part: ToolResultContentPart,
): Anthropic.TextBlockParam | Anthropic.ImageBlockParam {
  if (part.type === 'text') return { type: 'text', text: part.text };
  if (part.type === 'image_url') {
    return { type: 'image', source: { type: 'url', url: part.url } };
  }
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: part.mimeType as Anthropic.Base64ImageSource['media_type'],
      data: part.data,
    },
  };
}

function setLastCacheBreakpoint(content: Anthropic.ContentBlockParam[]): void {
  if (content.length === 0) return;
  const last = content.pop()!;
  content.push({
    ...last,
    cache_control: { type: 'ephemeral' },
  } as Anthropic.ContentBlockParam);
}

function toAnthropicTool(tool: LLMTool): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: { type: 'object', ...tool.inputSchema } as Anthropic.Tool['input_schema'],
  };
}

function toAnthropicToolChoice(
  choice: LLMRequest['toolChoice'],
): Anthropic.ToolChoiceAuto | Anthropic.ToolChoiceAny | Anthropic.ToolChoiceTool | undefined {
  if (choice === undefined || choice === 'auto') return { type: 'auto' };
  if (choice === 'none') return undefined;
  return { type: 'tool', name: choice.name };
}

function mergeAnthropicBetaHeader(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const existingKey = headers
    ? Object.keys(headers).find((key) => key.toLowerCase() === 'anthropic-beta')
    : undefined;
  const existing = existingKey ? headers?.[existingKey] : undefined;
  if (!existing) {
    return { 'anthropic-beta': INTERLEAVED_THINKING_BETA };
  }
  if (existing.split(',').map((item) => item.trim()).includes(INTERLEAVED_THINKING_BETA)) {
    return { 'anthropic-beta': existing };
  }
  return { 'anthropic-beta': `${existing},${INTERLEAVED_THINKING_BETA}` };
}

function createAnthropicUsage(
  uncachedInputTokens: number,
  outputTokens: number,
  cacheReadInputTokens: number | null | undefined,
  cacheWriteInputTokens: number | null | undefined,
): LLMTokenUsage {
  // Anthropic reports input_tokens excluding cache tokens; sum them so inputTokens always represents total input tokens.
  const inputTokens = uncachedInputTokens
    + (cacheReadInputTokens ?? 0)
    + (cacheWriteInputTokens ?? 0);
  return createLLMTokenUsage({
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
  });
}

function mapStopReason(reason: string | null | undefined): LLMStopReason {
  if (reason === 'tool_use') return 'tool_call';
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max_tokens';
  if (reason === 'refusal') return 'content_filter';
  return 'stop';
}
