import type { RerankProvider } from '../../types.js';

export const cohereRerankProvider: RerankProvider = {
  id: 'cohere',
  name: 'Cohere',
  icon: 'cohere',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.cohere.com/v2',
  models: [],
};
