import type { STTProvider } from '../types.js';
import { customSTTProviderTemplate } from './custom/index.js';
import { groqSTTProvider } from './groq/index.js';
import { openaiSTTProvider } from './openai/index.js';
import { siliconflowSTTProvider } from './siliconflow/index.js';

export const BUILTIN_STT_PROVIDERS: readonly STTProvider[] = [
  openaiSTTProvider,
  siliconflowSTTProvider,
  groqSTTProvider,
];

const BUILTIN_BY_ID = new Map<string, STTProvider>(
  BUILTIN_STT_PROVIDERS.map((provider) => [provider.id, provider]),
);

export function findBuiltinSTTProvider(providerId: string): STTProvider | undefined {
  return BUILTIN_BY_ID.get(providerId);
}

export function isBuiltinSTTProvider(providerId: string): boolean {
  return BUILTIN_BY_ID.has(providerId);
}

export function resolveSTTProviderTemplate(providerId: string): STTProvider {
  return BUILTIN_BY_ID.get(providerId) ?? customSTTProviderTemplate;
}
