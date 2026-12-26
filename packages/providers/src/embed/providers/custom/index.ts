import type { EmbedProtocol } from '@ema-agent/embed';
import type { EmbedProvider } from '../../types.js';

const openaiProtocol: EmbedProtocol = {
  type: 'openai',
  baseUrl: 'https://api.openai.com/v1',
};

const geminiProtocol: EmbedProtocol = {
  type: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  apiVersion: 'v1beta',
};

/** Fallback template supplying supportedProtocols for user-created custom embedding providers. */
export const customEmbedProviderTemplate: EmbedProvider = {
  id: 'custom',
  name: 'Custom',
  isBuiltin: false,
  auth: { type: 'api_key', apiKey: '' },
  protocol: openaiProtocol,
  supportedProtocols: [openaiProtocol, geminiProtocol],
  models: [],
};
