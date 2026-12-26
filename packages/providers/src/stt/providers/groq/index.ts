import type { STTProvider } from '../../types.js';

export const groqSTTProvider: STTProvider = {
  id: 'groq',
  name: 'Groq',
  icon: 'groq',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.groq.com/openai/v1',
  models: [],
};
