import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://openrouter.ai/api/v1',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

const responsesProtocol: LLMProtocol = {
  type: 'responses',
  baseUrl: 'https://openrouter.ai/api/v1',
  store: false,
  reasoningSummary: 'auto',
  webSearch: false,
};

export const openrouterLLMProvider: LLMProvider = {
  id: 'openrouter',
  name: 'OpenRouter',
  icon: 'openrouter',
  devId: 'openrouter',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: completionsProtocol,
  supportedProtocols: [completionsProtocol, responsesProtocol],
  models: [],
  buildThinkingBody(protocol: LLMProtocolType, mode: ThinkingMode): Record<string, unknown> | undefined {
    if (protocol !== 'completions' || mode === 'auto') return undefined;
    switch (mode) {
      case 'off':
        return { reasoning: { enabled: false } };
      case 'low':
      case 'medium':
      case 'high':
      case 'xhigh':
        return { reasoning: { effort: mode } };
      case 'max':
        return { reasoning: { effort: 'xhigh' } };
    }
  },
};
