import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://api.moonshot.cn/v1',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

const anthropicProtocol: LLMProtocol = {
  type: 'anthropic',
  baseUrl: 'https://api.moonshot.cn/anthropic',
  promptCaching: false,
  apiVersion: '2023-06-01',
};

export const kimiLLMProvider: LLMProvider = {
  id: 'kimi',
  name: 'Kimi (Moonshot)',
  icon: 'kimi',
  devId: 'moonshotai-cn',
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
