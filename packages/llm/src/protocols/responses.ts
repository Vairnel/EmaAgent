import OpenAI from 'openai';
import {
  createLLMResponseError,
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
  type ToolResultBlock,
  type UserBlock,
} from '../types.js';
import { createLLMTokenUsage, type LLMTokenUsage } from '../usage.js';

type ResponsesConfig = LLMConfig<Extract<LLMProtocol, { type: 'responses' }>>;
type ResponseInput = OpenAI.Responses.ResponseInput;
type ResponseInputItem = OpenAI.Responses.ResponseInputItem;
type ResponseStreamEvent = OpenAI.Responses.ResponseStreamEvent;

export function createResponsesProtocol(config: ResponsesConfig): LLMStream {
  const client = new OpenAI({
    apiKey: config.apiKey ?? '',
    baseURL: config.protocol.baseUrl,
    ...(config.headers ? { defaultHeaders: { ...config.headers } } : {}),
    maxRetries: 0,
  });

  return (request) => streamResponses(client, config, request);
}

/** Exported for protocol request-shape tests. */
export function buildResponsesBody(
  config: ResponsesConfig,
  request: LLMRequest,
): Record<string, unknown> {
  const { instructions, input } = toResponsesInput(request.system, request.messages, config);
  const body: OpenAI.Responses.ResponseCreateParamsStreaming = {
    model: config.modelId,
    input,
    stream: true,
    store: config.protocol.store,
    ...(request.maxOutputTokens !== undefined ? { max_output_tokens: request.maxOutputTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
  };

  if (instructions) {
    body.instructions = instructions;
  }

  if (request.toolChoice !== 'none') {
    const tools: OpenAI.Responses.Tool[] = [];
    if (request.tools?.length) {
      tools.push(...request.tools.map(toResponsesTool));
    }
    if (config.protocol.webSearch) {
      tools.push({ type: 'web_search' });
    }
    if (tools.length > 0) {
      body.tools = tools;
      const toolChoice = toResponsesToolChoice(request.toolChoice);
      if (toolChoice !== undefined) {
        body.tool_choice = toolChoice;
      }
    }
  }

  const thinkingMode = config.thinkingMode ?? 'auto';
  if (thinkingMode === 'off') {
    body.reasoning = { effort: 'none' };
  } else if (thinkingMode !== 'auto') {
    // Request encrypted reasoning items so subsequent turns can replay thinking statelessly even when store is false.
    body.include = ['reasoning.encrypted_content'];
    body.reasoning = {
      effort: thinkingMode,
      ...(config.protocol.reasoningSummary !== 'none' ? { summary: config.protocol.reasoningSummary } : {}),
    };
  }

  return config.extraBody ? { ...body, ...config.extraBody } : (body as unknown as Record<string, unknown>);
}

async function* streamResponses(
  client: OpenAI,
  config: ResponsesConfig,
  request: LLMRequest,
): AsyncIterable<LLMStreamEvent> {
  const body = buildResponsesBody(config, request);
  let stream: AsyncIterable<ResponseStreamEvent>;
  try {
    stream = await client.responses.create(
      body as unknown as OpenAI.Responses.ResponseCreateParamsStreaming,
      { signal: request.signal },
    );
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  let stopReason: LLMStopReason = 'stop';
  let nextBlockIndex = 0;
  let fallbackReasoningBlockIndex: number | undefined;
  let textBlockIndex: number | undefined;
  const toolCallsByOutputIndex = new Map<number, {
    toolCallId: string;
    toolName: string;
    blockIndex: number;
  }>();
  // Track server reasoning id and encrypted_content per output_index so thinking_completed delivers replay data.
  const reasoningByOutputIndex = new Map<number, {
    id: string;
    encryptedContent?: string;
    blockIndex: number;
  }>();

  try {
    for await (const event of stream) {
      switch (event.type) {
        case 'response.reasoning_summary_text.delta': {
          const item = reasoningByOutputIndex.get(event.output_index);
          if (item) {
            yield { type: 'thinking_delta', blockIndex: item.blockIndex, delta: event.delta };
          } else {
            fallbackReasoningBlockIndex ??= nextBlockIndex++;
            yield {
              type: 'thinking_delta',
              blockIndex: fallbackReasoningBlockIndex,
              delta: event.delta,
            };
          }
          break;
        }
        case 'response.refusal.delta':
        case 'response.output_text.delta':
          textBlockIndex ??= nextBlockIndex++;
          yield { type: 'text_delta', blockIndex: textBlockIndex, delta: event.delta };
          break;
        case 'response.output_item.added':
          // Reset textBlockIndex on each new output item so text before and after tool calls stay separate blocks.
          textBlockIndex = undefined;
          if (event.item.type === 'function_call') {
            toolCallsByOutputIndex.set(event.output_index, {
              toolCallId: event.item.call_id,
              toolName: event.item.name,
              blockIndex: nextBlockIndex++,
            });
          } else if (event.item.type === 'reasoning') {
            reasoningByOutputIndex.set(event.output_index, {
              id: event.item.id,
              ...(event.item.encrypted_content
                ? { encryptedContent: event.item.encrypted_content }
                : {}),
              blockIndex: nextBlockIndex++,
            });
          }
          break;
        case 'response.function_call_arguments.delta': {
          const toolCall = toolCallsByOutputIndex.get(event.output_index);
          if (toolCall) {
            yield {
              type: 'tool_call_delta',
              blockIndex: toolCall.blockIndex,
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              argsDelta: event.delta,
            };
          }
          break;
        }
        case 'response.function_call_arguments.done': {
          const toolCall = toolCallsByOutputIndex.get(event.output_index);
          if (toolCall) {
            let args: unknown;
            try {
              args = JSON.parse(event.arguments);
            } catch (error) {
              throw new LLMToolArgumentsError(
                'responses',
                toolCall.toolCallId,
                toolCall.toolName,
                error,
              );
            }
            yield {
              type: 'tool_call_completed',
              blockIndex: toolCall.blockIndex,
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              args,
            };
            stopReason = 'tool_call';
            toolCallsByOutputIndex.delete(event.output_index);
          }
          break;
        }
        case 'response.output_item.done': {
          const item = reasoningByOutputIndex.get(event.output_index);
          if (item && event.item.type === 'reasoning') {
            const encryptedContent = event.item.encrypted_content || item.encryptedContent;
            yield {
              type: 'thinking_completed',
              blockIndex: item.blockIndex,
              replay: {
                protocol: 'responses',
                id: event.item.id,
                ...(encryptedContent ? { encryptedContent } : {}),
              },
            };
            reasoningByOutputIndex.delete(event.output_index);
          }
          break;
        }
        case 'response.completed':
        case 'response.incomplete': {
          const rawUsage = event.response.usage;
          const finalUsage: LLMTokenUsage = rawUsage
            ? createLLMTokenUsage({
                inputTokens: rawUsage.input_tokens,
                outputTokens: rawUsage.output_tokens,
                cacheReadInputTokens: rawUsage.input_tokens_details?.cached_tokens,
                cacheWriteInputTokens: rawUsage.input_tokens_details?.cache_write_tokens,
              })
            : { inputTokens: 0, outputTokens: 0 };
          if (event.type === 'response.incomplete' && stopReason === 'stop') {
            const reason = event.response.incomplete_details?.reason;
            stopReason = reason === 'max_output_tokens' ? 'max_tokens' : 'content_filter';
          }
          request.signal?.throwIfAborted();
          yield { type: 'done', stopReason, usage: finalUsage };
          return;
        }
        case 'response.failed':
          throw createLLMResponseError(
            'responses',
            event.response.error?.message ?? 'OpenAI Responses API reported a failed response',
            event.response.error?.code,
            event,
          );
        case 'error':
          throw createLLMResponseError('responses', event.message, event.code, event);
        default:
          break;
      }
    }
  } catch (error) {
    rethrowIfAborted(error, request.signal);
    throw normalizeLLMError(error);
  }

  request.signal?.throwIfAborted();
  throw new LLMIncompleteStreamError('responses');
}

export function toResponsesInput(
  system: readonly SystemMessage[] | undefined,
  messages: readonly Message[],
  config: Pick<LLMConfig, 'providerId' | 'modelId' | 'protocol'>,
): { instructions: string | undefined; input: ResponseInput } {
  const instructions = system && system.length > 0
    ? system.map((item) => item.content).join('\n\n')
    : undefined;
  const input: ResponseInputItem[] = [];

  for (const message of messages) {
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        input.push({ role: 'user', content: message.content });
        continue;
      }
      const content: OpenAI.Responses.ResponseInputContent[] = [];
      for (const block of message.content as readonly UserBlock[]) {
        if (block.type === 'tool_result') {
          if (content.length > 0) {
            input.push({ role: 'user', content: [...content] });
            content.length = 0;
          }
          const toolResult = block as ToolResultBlock;
          input.push({
            type: 'function_call_output',
            call_id: toolResult.toolCallId,
            output: typeof toolResult.content === 'string'
              ? toolResult.content
              : toolResult.content.map(toResponsesContent),
          });
          continue;
        }
        content.push(toResponsesContent(block as ContentPart));
      }
      if (content.length > 0) input.push({ role: 'user', content });
      continue;
    }

    let text = '';
    const calls: OpenAI.Responses.ResponseFunctionToolCall[] = [];
    const reasoningItems: ResponseInputItem[] = [];
    // Replay historical thinking blocks only when modelIdentity matches the current LLMConfig.
    const replayThinking = isSameModelIdentity(message.modelIdentity, config);

    for (const block of message.content as readonly AssistantBlock[]) {
      if (block.type === 'text') text += block.text;
      if (block.type === 'thinking' && replayThinking && block.replay?.protocol === 'responses') {
        reasoningItems.push({
          type: 'reasoning',
          id: block.replay.id,
          ...(block.replay.encryptedContent
            ? { encrypted_content: block.replay.encryptedContent }
            : {}),
          summary: block.text
            ? [{ type: 'summary_text', text: block.text }]
            : [],
        } as ResponseInputItem);
      }
      if (block.type === 'tool_call') {
        calls.push({
          type: 'function_call',
          id: block.toolCallId,
          call_id: block.toolCallId,
          name: block.toolName,
          arguments: JSON.stringify(block.args),
        });
      }
    }

    input.push(...reasoningItems);
    if (text) input.push({ role: 'assistant', content: text });
    input.push(...calls as ResponseInputItem[]);
  }

  return { instructions, input };
}

function toResponsesContent(part: ContentPart): OpenAI.Responses.ResponseInputContent {
  switch (part.type) {
    case 'text':
      return { type: 'input_text', text: part.text };
    case 'image_url':
      return { type: 'input_image', detail: 'auto', image_url: part.url };
    case 'image_data':
      return {
        type: 'input_image',
        detail: 'auto',
        image_url: `data:${part.mimeType};base64,${part.data}`,
      };
    case 'file_data':
      return {
        type: 'input_file',
        file_data: `data:${part.mimeType};base64,${part.data}`,
        filename: part.filename,
      };
    case 'file_url':
      return {
        type: 'input_file',
        file_url: part.url,
      } as OpenAI.Responses.ResponseInputContent;
    case 'audio_data':
    case 'video_data':
    case 'video_url':
      throw new TypeError(`responses ${part.type} content must be rejected by validateProtocolInput before conversion`);
  }
}

function toResponsesTool(tool: LLMTool): OpenAI.Responses.FunctionTool {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as Record<string, unknown>,
    // Keep strict: false because MCP and user tools legitimately declare optional fields without strict schema rules.
    strict: false,
  };
}

function toResponsesToolChoice(
  choice: LLMRequest['toolChoice'],
): OpenAI.Responses.ResponseCreateParamsStreaming['tool_choice'] {
  if (choice === undefined) return undefined;
  if (choice === 'auto' || choice === 'none') return choice;
  return { type: 'function', name: choice.name };
}
