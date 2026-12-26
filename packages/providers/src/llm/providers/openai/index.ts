import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const responsesProtocol: LLMProtocol = {
  type: 'responses',
  baseUrl: 'https://api.openai.com/v1',
  store: false,
  reasoningSummary: 'auto',
  webSearch: false,
};

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://api.openai.com/v1',
  maxTokensField: 'max_completion_tokens',
  includeStreamUsage: true,
};

export const openaiLLMProvider: LLMProvider = {
  id: 'openai',
  name: 'OpenAI',
  icon: 'openai',
  devId: 'openai',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: responsesProtocol,
  supportedProtocols: [responsesProtocol, completionsProtocol],
  models: [],
  buildThinkingBody(protocol: LLMProtocolType, mode: ThinkingMode): Record<string, unknown> | undefined {
    if (protocol !== 'completions' || mode === 'auto') return undefined;
    switch (mode) {
      case 'off':
        return { reasoning_effort: 'none' };
      case 'low':
      case 'medium':
      case 'high':
      case 'xhigh':
        return { reasoning_effort: mode };
      case 'max':
        return { reasoning_effort: 'xhigh' };
    }
  },
};
