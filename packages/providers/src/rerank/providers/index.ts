import type { RerankProvider } from '../types.js';
import { cohereRerankProvider } from './cohere/index.js';
import { customRerankProviderTemplate } from './custom/index.js';
import { jinaRerankProvider } from './jina/index.js';
import { siliconflowRerankProvider } from './siliconflow/index.js';

export const BUILTIN_RERANK_PROVIDERS: readonly RerankProvider[] = [
  siliconflowRerankProvider,
  cohereRerankProvider,
  jinaRerankProvider,
];

const BUILTIN_BY_ID = new Map<string, RerankProvider>(
  BUILTIN_RERANK_PROVIDERS.map((provider) => [provider.id, provider]),
);

export function findBuiltinRerankProvider(providerId: string): RerankProvider | undefined {
  return BUILTIN_BY_ID.get(providerId);
}

export function isBuiltinRerankProvider(providerId: string): boolean {
  return BUILTIN_BY_ID.has(providerId);
}

export function resolveRerankProviderTemplate(providerId: string): RerankProvider {
  return BUILTIN_BY_ID.get(providerId) ?? customRerankProviderTemplate;
}
