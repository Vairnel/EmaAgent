import type { RerankProvider } from '../../types.js';

/** Fallback template for user-created custom rerank providers (for example local TEI or vLLM). */
export const customRerankProviderTemplate: RerankProvider = {
  id: 'custom',
  name: 'Custom',
  isBuiltin: false,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'http://localhost:8080/v1',
  models: [],
};
