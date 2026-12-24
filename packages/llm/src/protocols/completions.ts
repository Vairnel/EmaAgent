import OpenAI from 'openai';
import {
  LLMIncompleteStreamError,
  LLMToolArgumentsError,
  normalizeLLMError,
  rethrowIfAborted,
} from '../errors.js';
import type {
  AssistantBlock,
  ContentPart,
  LLMConfig,
  LLMProtocol,
  LLMRequest,
  LLMStopReason,
  LLMStream,
  LLMStreamEvent,
  LLMTool,
  Message,
  SystemMessage,
  ToolResultBlock,
  UserBlock,
} from '../types.js';
import {
  createLLMTokenUsage,
  mergeLLMTokenUsage,
  type LLMTokenUsage,
} from '../usage.js';

type CompletionsConfig = LLMConfig<Extract<LLMProtocol, { type: 'completions' }>>;

export function createCompletionsProtocol(config: CompletionsConfig): LLMStream {
  const client = new OpenAI({
    apiKey: config.apiKey ?? '',
    baseURL: config.protocol.baseUrl,
    ...(config.headers ? { defaultHeaders: { ...config.headers } } : {}),
    // Retry decisions belong to callers so the SDK never silently double-bills requests.
    maxRetries: 0,
  });

  return (request) => streamCompletions(client, config, request);
}

/** Exported for protocol request-shape tests. */
export function buildCompletionsBody(
  config: CompletionsConfig,
  request: LLMRequest,
): Record<string, unknown> {
  const tools = request.tools?.map(toOpenAITool);
  const body: Record<string, unknown> = {
    model: config.modelId,
    messages: toOpenAIMessages(request.system, request.messages),
    stream: true,
  };

  if (tools?.length) {
    body.tools = tools;
    const toolChoice = toOpenAIToolChoice(request.toolChoice);
    if (toolChoice !== undefined) {
      body.tool_choice = toolChoice;
    }
  }
  if (request.maxOutputTokens !== undefined) {
    body[config.protocol.maxTokensField] = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (config.protocol.includeStreamUsage) {
    body.stream_options = { include_usage: true };
  }

  // Vendor-specific completions thinking fields and user overrides are merged last from config.extraBody.
  return config.extraBody ? { ...body, ...config.extraBody } : body;
}

async function* streamCompletions(
  client: OpenAI,
  config: CompletionsConfig,
  request: LLMRequest,
): AsyncIterable<LLMStreamEvent> {
  const body = buildCompletionsBody(config, request);

  let response: AsyncIterable<OpenAI.ChatCompletionChunk>;
  try {
    response = await client.chat.completions.create(
      body as unknown as OpenAI.ChatCompletionCreateParamsStreaming,
      { signal: request.signal },
    );
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  const toolBuffers = new Map<number, {
    id: string;
    name: string;
    argsJson: string;
    blockIndex: number;
  }>();
  let stopReason: LLMStopReason = 'stop';
  let receivedFinishReason = false;
  let nextBlockIndex = 0;
  let thinkingBlockIndex: number | undefined;
  let thinkingCompleted = false;
  let textBlockIndex: number | undefined;
  let finalUsage: LLMTokenUsage = { inputTokens: 0, outputTokens: 0 };

  const completeThinkingIfOpen = (): LLMStreamEvent | undefined => {
    if (thinkingBlockIndex === undefined || thinkingCompleted) return undefined;
    thinkingCompleted = true;
    return { type: 'thinking_completed', blockIndex: thinkingBlockIndex };
  };

  try {
    for await (const chunk of response) {
      const choice = chunk.choices[0];
      const delta = choice?.delta;
      const extendedDelta = delta as Record<string, unknown> | undefined;

      if (typeof extendedDelta?.reasoning_content === 'string' && extendedDelta.reasoning_content.length > 0) {
        thinkingBlockIndex ??= nextBlockIndex++;
        yield {
          type: 'thinking_delta',
          blockIndex: thinkingBlockIndex,
          delta: extendedDelta.reasoning_content,
        };
      }

      if (delta?.content) {
        const closedThinking = completeThinkingIfOpen();
        if (closedThinking) yield closedThinking;
        textBlockIndex ??= nextBlockIndex++;
        yield { type: 'text_delta', blockIndex: textBlockIndex, delta: delta.content };
      }

      for (const toolCall of delta?.tool_calls ?? []) {
        const closedThinking = completeThinkingIfOpen();
        if (closedThinking) yield closedThinking;

        let buffer = toolBuffers.get(toolCall.index);
        if (!buffer) {
          buffer = { id: '', name: '', argsJson: '', blockIndex: nextBlockIndex++ };
          toolBuffers.set(toolCall.index, buffer);
        }
        if (toolCall.id) buffer.id = toolCall.id;
        if (toolCall.function?.name) buffer.name = toolCall.function.name;
        if (toolCall.function?.arguments) {
          buffer.argsJson += toolCall.function.arguments;
          yield {
            type: 'tool_call_delta',
            blockIndex: buffer.blockIndex,
            toolCallId: buffer.id,
            toolName: buffer.name,
            argsDelta: toolCall.function.arguments,
          };
        }
      }

      if (choice?.finish_reason) {
        const closedThinking = completeThinkingIfOpen();
        if (closedThinking) yield closedThinking;

        receivedFinishReason = true;
        stopReason = mapStopReason(choice.finish_reason);
        for (const buffer of toolBuffers.values()) {
          let args: unknown;
          try {
            args = JSON.parse(buffer.argsJson);
          } catch (error) {
            throw new LLMToolArgumentsError('completions', buffer.id, buffer.name, error);
          }
          yield {
            type: 'tool_call_completed',
            blockIndex: buffer.blockIndex,
            toolCallId: buffer.id,
            toolName: buffer.name,
            args,
          };
        }
        toolBuffers.clear();
      }

      if (chunk.usage) {
        const reportedUsage = createLLMTokenUsage({
          inputTokens: chunk.usage.prompt_tokens,
          outputTokens: chunk.usage.completion_tokens,
          cacheReadInputTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
        });
        finalUsage = mergeLLMTokenUsage(finalUsage, reportedUsage).usage;
        if (receivedFinishReason) break;
      }
    }
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  request.signal?.throwIfAborted();
  if (!receivedFinishReason) throw new LLMIncompleteStreamError('completions');
  yield { type: 'done', stopReason, usage: finalUsage };
}

function toOpenAIMessages(
  system: readonly SystemMessage[] | undefined,
  messages: readonly Message[],
): OpenAI.ChatCompletionMessageParam[] {
  const result: OpenAI.ChatCompletionMessageParam[] = [];

  for (const item of system ?? []) {
    result.push({ role: 'system', content: item.content });
  }

  for (const message of messages) {
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        result.push({ role: 'user', content: message.content });
        continue;
      }
      const content: OpenAI.ChatCompletionContentPart[] = [];
      for (const block of message.content as readonly UserBlock[]) {
        if (block.type === 'tool_result') {
          if (content.length > 0) {
            result.push({ role: 'user', content: [...content] });
            content.length = 0;
          }
          const toolResult = block as ToolResultBlock;
          result.push({
            role: 'tool',
            tool_call_id: toolResult.toolCallId,
            content: toOpenAIToolResultContent(toolResult),
          });
          continue;
        }
        content.push(toOpenAIContentPart(block as ContentPart));
      }
      if (content.length > 0) result.push({ role: 'user', content });
      continue;
    }

    let text = '';
    const toolCalls: OpenAI.ChatCompletionMessageToolCall[] = [];
    for (const block of message.content as readonly AssistantBlock[]) {
      if (block.type === 'text') text += block.text;
      if (block.type === 'tool_call') {
        toolCalls.push({
          id: block.toolCallId,
          type: 'function',
          function: { name: block.toolName, arguments: JSON.stringify(block.args) },
        });
      }
      // Chat Completions does not replay historical thinking blocks; only text and tool calls are sent.
    }
    result.push({
      role: 'assistant',
      content: text || null,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    });
  }

  return result;
}

function toOpenAIToolResultContent(toolResult: ToolResultBlock): string {
  if (typeof toolResult.content === 'string') return toolResult.content;
  // Chat Completions tool role only accepts strings; replace image blocks inline with an explicit explanation.
  return toolResult.content
    .map((part) => {
      if (part.type === 'text') return part.text;
      return '[Tool image omitted: Chat Completions tool responses do not support images, so this image was not read. '
        + 'Use DescribeImage if available, or switch to a protocol and vision-capable model that supports tool images.]';
    })
    .join('\n');
}

function toOpenAIContentPart(part: ContentPart): OpenAI.ChatCompletionContentPart {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'image_url':
      return { type: 'image_url', image_url: { url: part.url } };
    case 'image_data':
      return {
        type: 'image_url',
        image_url: { url: `data:${part.mimeType};base64,${part.data}` },
      };
    case 'audio_data':
      return {
        type: 'input_audio',
        input_audio: {
          data: part.data,
          format: part.mimeType === 'audio/wav' ? 'wav' : 'mp3',
        },
      } as OpenAI.ChatCompletionContentPart;
    case 'video_data':
    case 'video_url':
    case 'file_data':
    case 'file_url':
      throw new TypeError(`completions ${part.type} content must be rejected by validateProtocolInput before conversion`);
  }
}

function toOpenAITool(tool: LLMTool): OpenAI.ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema as Record<string, unknown>,
    },
  };
}

function toOpenAIToolChoice(
  choice: LLMRequest['toolChoice'],
): OpenAI.ChatCompletionToolChoiceOption | undefined {
  if (choice === undefined) return undefined;
  if (choice === 'auto' || choice === 'none') return choice;
  return { type: 'function', function: { name: choice.name } };
}

function mapStopReason(reason: string): LLMStopReason {
  if (reason === 'tool_calls') return 'tool_call';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'content_filter';
  return 'stop';
}
