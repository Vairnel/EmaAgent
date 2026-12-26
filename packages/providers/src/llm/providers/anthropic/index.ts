import type { LLMProtocol } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const anthropicProtocol: LLMProtocol = {
  type: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  promptCaching: true,
  apiVersion: '2026-10-21',
};

export const anthropicLLMProvider: LLMProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  icon: 'anthropic',
  devId: 'anthropic',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: anthropicProtocol,
  supportedProtocols: [anthropicProtocol],
  models: [],
};
