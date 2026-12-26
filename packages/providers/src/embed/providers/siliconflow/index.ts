import type { EmbedProtocol } from '@ema-agent/embed';
import type { EmbedProvider } from '../../types.js';

const openaiProtocol: EmbedProtocol = {
  type: 'openai',
  baseUrl: 'https://api.siliconflow.cn/v1',
};

export const siliconflowEmbedProvider: EmbedProvider = {
  id: 'siliconflow',
  name: 'SiliconFlow',
  icon: 'siliconflow',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: openaiProtocol,
  supportedProtocols: [openaiProtocol],
  models: [],
};
