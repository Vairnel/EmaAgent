import type { TTSProvider } from '../types.js';
import { dashscopeTTSProvider } from './dashscope/index.js';
import { gptSoVitsTTSProvider } from './gpt-sovits/index.js';
import { siliconflowTTSProvider } from './siliconflow/index.js';

export const BUILTIN_TTS_PROVIDERS: readonly TTSProvider[] = [
  siliconflowTTSProvider,
  dashscopeTTSProvider,
  gptSoVitsTTSProvider,
];

const BUILTIN_BY_ID = new Map<string, TTSProvider>(
  BUILTIN_TTS_PROVIDERS.map((provider) => [provider.id, provider]),
);

export function findBuiltinTTSProvider(providerId: string): TTSProvider | undefined {
  return BUILTIN_BY_ID.get(providerId);
}

export function isBuiltinTTSProvider(providerId: string): boolean {
  return BUILTIN_BY_ID.has(providerId);
}
