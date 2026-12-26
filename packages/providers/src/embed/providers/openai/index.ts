import type { EmbedProtocol } from '@ema-agent/embed';
import type { EmbedProvider } from '../../types.js';

const openaiProtocol: EmbedProtocol = {
  type: 'openai',
  baseUrl: 'https://api.openai.com/v1',
};

export const openaiEmbedProvider: EmbedProvider = {
  id: 'openai',
  name: 'OpenAI',
  icon: 'openai',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: openaiProtocol,
  supportedProtocols: [openaiProtocol],
  models: [],
};
