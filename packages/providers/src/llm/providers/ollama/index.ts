import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'http://localhost:11434/v1',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

export const ollamaLLMProvider: LLMProvider = {
  id: 'ollama',
  name: 'Ollama',
  icon: 'ollama',
  isBuiltin: true,
  auth: { type: 'none' },
  protocol: completionsProtocol,
  supportedProtocols: [completionsProtocol],
  models: [],
  buildThinkingBody(protocol: LLMProtocolType, mode: ThinkingMode): Record<string, unknown> | undefined {
    if (protocol !== 'completions' || mode === 'auto') return undefined;
    return { think: mode !== 'off' };
  },
};
