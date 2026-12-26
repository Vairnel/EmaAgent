import type { EmbedProtocol } from '@ema-agent/embed';
import type { EmbedProvider } from '../../types.js';

const openaiProtocol: EmbedProtocol = {
  type: 'openai',
  baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
};

export const zhipuEmbedProvider: EmbedProvider = {
  id: 'zhipu',
  name: 'Zhipu AI (GLM)',
  icon: 'zhipu',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: openaiProtocol,
  supportedProtocols: [openaiProtocol],
  models: [],
};
