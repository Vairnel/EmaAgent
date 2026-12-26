import type { RerankProvider } from '../../types.js';

export const siliconflowRerankProvider: RerankProvider = {
  id: 'siliconflow',
  name: 'SiliconFlow',
  icon: 'siliconflow',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.siliconflow.cn/v1',
  models: [],
};
