import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

export const qwenLLMProvider: LLMProvider = {
  id: 'qwen',
  name: 'Qwen (DashScope)',
  icon: 'qwen',
  devId: 'alibaba-cn',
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
