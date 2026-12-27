import type {
  LLMProtocol,
  LLMProtocolType,
  ThinkingMode,
} from '@ema-agent/llm';
import type { BaseModel, BaseProvider, ProviderAuth } from '../types.js';

export interface LLMModel extends BaseModel {
  readonly contextWindow: number;
  readonly maxOutput?: number;
  readonly supportsTools: boolean;
  readonly supportsImage: boolean;
  readonly supportsAudio: boolean;
  readonly supportsVideo: boolean;
  readonly supportsThinking: boolean;
  readonly supportsTemperature: boolean;
}

export interface LLMProvider extends BaseProvider<LLMModel> {
  /** Provider key in models.dev/api.json used to enrich discovered remote models with context and capability metadata. */
  readonly devId?: string;
  /** Built-in providers come from code defaults, are written to SQLite only when edited, and cannot be deleted. */
  readonly isBuiltin: boolean;
  /** Currently active protocol (from code default for untouched built-ins, or the is_active = 1 row in SQLite). */
  readonly protocol: LLMProtocol;
  /** Default protocol configurations supported by this provider, used when switching to a protocol for the first time. */
  readonly supportedProtocols: readonly LLMProtocol[];
  /** Custom JSON body fields merged last onto LLM requests (user overrides take precedence over vendor thinking fields). */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /**
   * Backend-only hook mapping ThinkingMode to vendor-specific request body fields (primarily for completions).
   * Ignored automatically when LLMProvider is serialized to JSON for frontend clients.
   */
  buildThinkingBody?(
    protocol: LLMProtocolType,
    mode: ThinkingMode,
  ): Record<string, unknown> | undefined;
}

/** Fields required to create a new custom LLM provider. */
export interface CreateLLMProviderOptions {
  readonly id: string;
  readonly name: string;
  readonly icon?: string;
  readonly devId?: string;
  readonly auth: ProviderAuth;
  readonly protocol: LLMProtocol;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/**
 * Partial update for an existing LLM provider.
 * Pass null on optional fields (icon, devId, headers, extraBody) to clear them; undefined leaves them unchanged.
 * To change protocol.type, call switchProtocol() instead of update().
 */
export interface UpdateLLMProviderOptions {
  readonly name?: string;
  readonly icon?: string | null;
  readonly devId?: string | null;
  readonly auth?: ProviderAuth;
  readonly protocol?: LLMProtocol;
  readonly headers?: Readonly<Record<string, string>> | null;
  readonly extraBody?: Readonly<Record<string, unknown>> | null;
}

/** Fields required to manually create a model under an LLM provider. */
export interface CreateLLMModelOptions {
  readonly id: string;
  readonly name?: string;
  /** Defaults to true when omitted. */
  readonly enabled?: boolean;
  readonly contextWindow: number;
  readonly maxOutput?: number;
  readonly supportsTools?: boolean;
  readonly supportsImage?: boolean;
  readonly supportsAudio?: boolean;
  readonly supportsVideo?: boolean;
  readonly supportsThinking?: boolean;
  readonly supportsTemperature?: boolean;
}

/**
 * Partial update for an existing manual or remote model.
 * Saving an edit marks the model as 'manual' in SQLite so future remote refreshes never overwrite user changes.
 */
export interface UpdateLLMModelOptions {
  readonly name?: string | null;
  readonly enabled?: boolean;
  readonly contextWindow?: number;
  readonly maxOutput?: number | null;
  readonly supportsTools?: boolean;
  readonly supportsImage?: boolean;
  readonly supportsAudio?: boolean;
  readonly supportsVideo?: boolean;
  readonly supportsThinking?: boolean;
  readonly supportsTemperature?: boolean;
}
