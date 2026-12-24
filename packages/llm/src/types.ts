import type { LLMTokenUsage, LLMUsageDetail } from './usage.js';

export type LLMProtocolType = 'completions' | 'responses' | 'anthropic' | 'gemini';

/**
 * Protocol settings for a single model endpoint.
 * One provider (for example DeepSeek) may expose multiple protocols with different base URLs and
 * protocol-specific options, so each branch binds its type, baseUrl, and switches together.
 */
export type LLMProtocol =
  | {
      /** OpenAI Chat Completions protocol (omits the "openai-" prefix). */
      readonly type: 'completions';
      readonly baseUrl: string;
      readonly maxTokensField: 'max_tokens' | 'max_completion_tokens';
      readonly includeStreamUsage: boolean;
    }
  | {
      /** OpenAI Responses protocol (omits the "openai-" prefix). */
      readonly type: 'responses';
      readonly baseUrl: string;
      readonly store: boolean;
      readonly reasoningSummary: 'auto' | 'detailed' | 'none';
      readonly webSearch: boolean;
    }
  | {
      readonly type: 'anthropic';
      readonly baseUrl: string;
      readonly promptCaching: boolean;
      readonly apiVersion: string;
    }
  | {
      readonly type: 'gemini';
      readonly baseUrl: string;
      readonly apiVersion: 'v1beta' | 'v1';
    };

/**
 * Unified thinking effort levels across all protocols.
 * Individual protocols and providers translate or map these levels to the parameters their model API
 * accepts, so callers do not branch per provider.
 * 'auto' omits thinking parameters so the model API uses its default behavior.
 * 'off' explicitly asks the model API to disable thinking.
 */
export type ThinkingMode = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Identifies the exact provider, model, and protocol that produced an assistant message.
 * Used to decide whether historical thinking replay data can be sent back to the current target.
 */
export interface ModelIdentity {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: LLMProtocolType;
}

/** Static target and protocol settings fixed when creating an LLMStream or LLMComplete. */
export interface LLMConfig<TProtocol extends LLMProtocol = LLMProtocol> {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: TProtocol;
  /** Applied by native protocols (responses, anthropic, gemini). Completions reads vendor-mapped thinking fields from extraBody. */
  readonly thinkingMode?: ThinkingMode;
  /** API key or bearer token. Local endpoints such as Ollama may omit it. */
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Merged onto the request payload last; carries completions vendor thinking fields and/or user overrides. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

export interface SystemMessage {
  readonly content: string;
  /** Converted to an ephemeral cache breakpoint only when Anthropic promptCaching is enabled; ignored by other protocols. */
  readonly cacheBreakpoint?: true;
}

/** User input content parts containing only fields actually transmitted by LLM protocols. */
export type ContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly url: string }
  | { readonly type: 'image_data'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'audio_data'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'video_data'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'video_url'; readonly url: string; readonly mimeType?: string }
  | { readonly type: 'file_data'; readonly data: string; readonly mimeType: string; readonly filename?: string }
  | { readonly type: 'file_url'; readonly url: string; readonly mimeType: string; readonly filename?: string };

/** Tool outputs may contain text or images, but not audio, video, or arbitrary file parts. */
export type ToolResultContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_data'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'image_url'; readonly url: string };

export interface ToolResultBlock {
  readonly type: 'tool_result';
  readonly toolCallId: string;
  readonly content: string | readonly ToolResultContentPart[];
  readonly isError?: boolean;
}

export type UserBlock = ContentPart | ToolResultBlock;

/**
 * Provider-native continuation data (signature or encrypted content) for replaying a historical thinking block.
 * A historical thinking block is replayed only when the message's modelIdentity matches the current
 * LLMConfig (same provider, model, and protocol); otherwise it is ignored.
 * Chat Completions exposes only plain reasoning text and has no replay token.
 */
export type ThinkingReplay =
  | { readonly protocol: 'anthropic'; readonly signature: string }
  | { readonly protocol: 'responses'; readonly id: string; readonly encryptedContent?: string }
  | { readonly protocol: 'gemini'; readonly thoughtSignature: string };

/** Assistant message blocks unified to text, tool_call, and thinking across all four protocols. */
export type AssistantBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool_call';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly args: unknown;
    }
  | {
      readonly type: 'thinking';
      readonly text?: string;
      readonly replay?: ThinkingReplay;
    };

/**
 * Conversation history messages passed in LLMRequest.messages.
 * System instructions live separately in LLMRequest.system so callers can rewrite history without duplicating prompts.
 * Tool results are carried inside user messages and converted to each protocol's required wire role.
 */
export type Message =
  | {
      readonly role: 'user';
      readonly content: string | readonly UserBlock[];
      readonly cacheBreakpoint?: true;
    }
  | {
      readonly role: 'assistant';
      readonly content: readonly AssistantBlock[];
      readonly cacheBreakpoint?: true;
      /**
       * Historical thinking blocks are replayed only when this identity matches the active LLMConfig;
       * when missing or different, thinking blocks are ignored while text and tool calls are preserved.
       */
      readonly modelIdentity?: ModelIdentity;
    };

export interface LLMTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export type LLMToolChoice = 'auto' | 'none' | { readonly name: string };

export interface LLMRequest {
  readonly system?: readonly SystemMessage[];
  readonly messages: readonly Message[];
  readonly tools?: readonly LLMTool[];
  readonly toolChoice?: LLMToolChoice;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
  /**
   * Called once in finally after each model call completes, fails, or is cancelled.
   * Includes token usage when the call reaches 'done', along with status, timing, and error code.
   * Errors thrown by this callback are caught so accounting failures never fail a completed response.
   */
  readonly onUsage?: (detail: LLMUsageDetail) => void;
}

/**
 * Why a single model call stopped generating:
 * - 'stop': the model finished its reply normally without requesting tools.
 * - 'tool_call': the model requested tool calls.
 * - 'max_tokens': generation hit maxOutputTokens or the model output limit.
 * - 'content_filter': the model API refused or filtered the output for safety/policy reasons.
 */
export type LLMStopReason = 'stop' | 'tool_call' | 'max_tokens' | 'content_filter';

/**
 * Events for the same output block share blockIndex, which defines the final order of AssistantBlocks.
 * Consumers must not reorder blocks by event arrival time.
 * Token usage is delivered once on the terminal 'done' event (and via LLMRequest.onUsage for accounting).
 */
export type LLMStreamEvent =
  | { readonly type: 'text_delta'; readonly blockIndex: number; readonly delta: string }
  | { readonly type: 'thinking_delta'; readonly blockIndex: number; readonly delta: string }
  /** Marks the end of a thinking block and attaches provider-native replay data when available. */
  | { readonly type: 'thinking_completed'; readonly blockIndex: number; readonly replay?: ThinkingReplay }
  | {
      readonly type: 'tool_call_delta';
      readonly blockIndex: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly argsDelta: string;
    }
  | {
      readonly type: 'tool_call_completed';
      readonly blockIndex: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly args: unknown;
    }
  | { readonly type: 'done'; readonly stopReason: LLMStopReason; readonly usage: LLMTokenUsage };

/** Assembled response returned by LLMComplete, preserving thinking replay data and tool calls. */
export interface LLMCompletion {
  readonly blocks: readonly AssistantBlock[];
  readonly stopReason: LLMStopReason;
  readonly usage: LLMTokenUsage;
}

/** Streams normalized events for one request. The SDK client is created lazily and reused across calls. */
export type LLMStream = (request: LLMRequest) => AsyncIterable<LLMStreamEvent>;

/** Always streams underneath and resolves with the full LLMCompletion once the stream terminates. */
export type LLMComplete = (request: LLMRequest) => Promise<LLMCompletion>;

/** Checks whether a historical assistant message was produced by the same provider, model, and protocol. */
export function isSameModelIdentity(
  modelIdentity: ModelIdentity | undefined,
  config: Pick<LLMConfig, 'providerId' | 'modelId' | 'protocol'>,
): boolean {
  return modelIdentity?.protocol === config.protocol.type
    && modelIdentity.providerId === config.providerId
    && modelIdentity.modelId === config.modelId;
}
