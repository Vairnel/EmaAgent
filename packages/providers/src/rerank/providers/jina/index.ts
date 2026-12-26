import type { RerankProvider } from '../../types.js';

export const jinaRerankProvider: RerankProvider = {
  id: 'jina',
  name: 'Jina AI',
  icon: 'jina',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.jina.ai/v1',
  models: [],
};
