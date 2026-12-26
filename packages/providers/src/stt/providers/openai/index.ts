import type { STTProvider } from '../../types.js';

export const openaiSTTProvider: STTProvider = {
  id: 'openai',
  name: 'OpenAI',
  icon: 'openai',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.openai.com/v1',
  models: [],
};
