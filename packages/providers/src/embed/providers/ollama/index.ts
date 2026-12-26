import type { EmbedProtocol } from '@ema-agent/embed';
import type { EmbedProvider } from '../../types.js';

const openaiProtocol: EmbedProtocol = {
  type: 'openai',
  baseUrl: 'http://localhost:11434/v1',
};

export const ollamaEmbedProvider: EmbedProvider = {
  id: 'ollama',
  name: 'Ollama',
  icon: 'ollama',
  isBuiltin: true,
  auth: { type: 'none' },
  protocol: openaiProtocol,
  supportedProtocols: [openaiProtocol],
  models: [],
};
