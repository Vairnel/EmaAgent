import type { EmbedProtocol } from '@ema-agent/embed';
import type { EmbedProvider } from '../../types.js';

const openaiProtocol: EmbedProtocol = {
  type: 'openai',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
};

export const qwenEmbedProvider: EmbedProvider = {
  id: 'qwen',
  name: 'Qwen (DashScope)',
  icon: 'qwen',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: openaiProtocol,
  supportedProtocols: [openaiProtocol],
  models: [],
};
