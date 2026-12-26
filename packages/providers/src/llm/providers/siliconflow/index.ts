import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://api.siliconflow.cn/v1',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

export const siliconflowLLMProvider: LLMProvider = {
  id: 'siliconflow',
  name: 'SiliconFlow',
  icon: 'siliconflow',
  devId: 'siliconflow-cn',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: completionsProtocol,
  supportedProtocols: [completionsProtocol],
  models: [],
  buildThinkingBody(protocol: LLMProtocolType, mode: ThinkingMode): Record<string, unknown> | undefined {
    if (protocol !== 'completions' || mode === 'auto') return undefined;
    switch (mode) {
      case 'off':
        return { enable_thinking: false };
      case 'low':
        return { enable_thinking: true, thinking_budget: 2_048 };
      case 'medium':
        return { enable_thinking: true, thinking_budget: 8_192 };
      case 'high':
        return { enable_thinking: true, thinking_budget: 16_384 };
      case 'xhigh':
      case 'max':
        return { enable_thinking: true, thinking_budget: 32_768 };
    }
  },
};
