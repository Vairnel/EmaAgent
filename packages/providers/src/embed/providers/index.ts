import type { EmbedProvider } from '../types.js';
import { customEmbedProviderTemplate } from './custom/index.js';
import { geminiEmbedProvider } from './gemini/index.js';
import { ollamaEmbedProvider } from './ollama/index.js';
import { openaiEmbedProvider } from './openai/index.js';
import { qwenEmbedProvider } from './qwen/index.js';
import { siliconflowEmbedProvider } from './siliconflow/index.js';
import { zhipuEmbedProvider } from './zhipu/index.js';

export const BUILTIN_EMBED_PROVIDERS: readonly EmbedProvider[] = [
  openaiEmbedProvider,
  siliconflowEmbedProvider,
  qwenEmbedProvider,
  zhipuEmbedProvider,
  geminiEmbedProvider,
  ollamaEmbedProvider,
];

const BUILTIN_BY_ID = new Map<string, EmbedProvider>(
  BUILTIN_EMBED_PROVIDERS.map((provider) => [provider.id, provider]),
);

export function findBuiltinEmbedProvider(providerId: string): EmbedProvider | undefined {
  return BUILTIN_BY_ID.get(providerId);
}

export function isBuiltinEmbedProvider(providerId: string): boolean {
  return BUILTIN_BY_ID.has(providerId);
}

export function resolveEmbedProviderTemplate(providerId: string): EmbedProvider {
  return BUILTIN_BY_ID.get(providerId) ?? customEmbedProviderTemplate;
}
