import type { EmbedProtocol } from '@ema-agent/embed';
import type { EmbedProvider } from '../../types.js';

const geminiProtocol: EmbedProtocol = {
  type: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  apiVersion: 'v1beta',
};

const openaiProtocol: EmbedProtocol = {
  type: 'openai',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
};

export const geminiEmbedProvider: EmbedProvider = {
  id: 'gemini',
  name: 'Google Gemini',
  icon: 'gemini',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  protocol: geminiProtocol,
  supportedProtocols: [geminiProtocol, openaiProtocol],
  models: [],
};
