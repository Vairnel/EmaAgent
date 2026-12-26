import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://api.deepseek.com/v1',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

const anthropicProtocol: LLMProtocol = {
  type: 'anthropic',
  baseUrl: 'https://api.deepseek.com/anthropic',
  promptCaching: false,
  apiVersion: '2023-06-01',
};

export const deepseekLLMProvider: LLMProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  icon: 'deepseek',
  devId: 'deepseek',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: completionsProtocol,
  supportedProtocols: [completionsProtocol, anthropicProtocol],
  models: [],
  buildThinkingBody(protocol: LLMProtocolType, mode: ThinkingMode): Record<string, unknown> | undefined {
    if (protocol !== 'completions' || mode === 'auto') return undefined;
    return { thinking: { type: mode === 'off' ? 'disabled' : 'enabled' } };
  },
};
