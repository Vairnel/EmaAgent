import type { LLMProtocol, LLMProtocolType, ThinkingMode } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const geminiProtocol: LLMProtocol = {
  type: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  apiVersion: 'v1beta',
};

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

export const geminiLLMProvider: LLMProvider = {
  id: 'gemini',
  name: 'Google Gemini',
  icon: 'gemini',
  devId: 'google',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: geminiProtocol,
  supportedProtocols: [geminiProtocol, completionsProtocol],
  models: [],
  buildThinkingBody(protocol: LLMProtocolType, mode: ThinkingMode): Record<string, unknown> | undefined {
    if (protocol !== 'completions' || mode === 'auto') return undefined;
    switch (mode) {
      case 'off':
        return { reasoning_effort: 'none' };
      case 'low':
      case 'medium':
      case 'high':
        return { reasoning_effort: mode };
      case 'xhigh':
      case 'max':
        return { reasoning_effort: 'high' };
    }
  },
};
