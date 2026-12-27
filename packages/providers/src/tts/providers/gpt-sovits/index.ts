import type { TTSProvider } from '../../types.js';

/** Local GPT-SoVITS provider: synthesizes directly from local reference audio with no cloud voice upload/delete. */
export const gptSoVitsTTSProvider: TTSProvider = {
  id: 'gpt-sovits',
  name: 'GPT-SoVITS (Local)',
  icon: 'gpt-sovits',
  isBuiltin: true,
  protocol: 'gpt-sovits',
  auth: { type: 'none' },
  baseUrl: 'http://127.0.0.1:9880',
  models: [],
};
