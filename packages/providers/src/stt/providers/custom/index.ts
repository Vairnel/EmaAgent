import type { STTProvider } from '../../types.js';

/** Fallback template for user-created OpenAI-compatible STT providers (for example whisper.cpp or Speaches). */
export const customSTTProviderTemplate: STTProvider = {
  id: 'custom',
  name: 'Custom STT Provider',
  isBuiltin: false,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: '',
  models: [],
};
