import type { TTSProvider } from '../../types.js';

export const dashscopeTTSProvider: TTSProvider = {
  id: 'dashscope',
  name: 'DashScope (Alibaba Cloud)',
  icon: 'dashscope',
  isBuiltin: true,
  protocol: 'dashscope',
  auth: { type: 'api_key', apiKey: '' },
  baseUrl: 'https://dashscope.aliyuncs.com',
  models: [],
};
