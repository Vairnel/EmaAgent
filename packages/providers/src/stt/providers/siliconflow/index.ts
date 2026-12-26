import type { STTProvider } from '../../types.js';

export const siliconflowSTTProvider: STTProvider = {
  id: 'siliconflow',
  name: 'SiliconFlow',
  icon: 'siliconflow',
  isBuiltin: true,
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.siliconflow.cn/v1',
  models: [],
};
