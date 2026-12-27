import type { TTSProvider } from '../../types.js';

export const siliconflowTTSProvider: TTSProvider = {
  id: 'siliconflow',
  name: 'SiliconFlow',
  icon: 'siliconflow',
  isBuiltin: true,
  protocol: 'siliconflow',
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://api.siliconflow.cn/v1',
  models: [],
};
