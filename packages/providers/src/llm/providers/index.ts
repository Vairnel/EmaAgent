import type { LLMProvider } from '../types.js';
import { anthropicLLMProvider } from './anthropic/index.js';
import { customLLMProviderTemplate } from './custom/index.js';
import { deepseekLLMProvider } from './deepseek/index.js';
import { geminiLLMProvider } from './gemini/index.js';
import { kimiLLMProvider } from './kimi/index.js';
import { ollamaLLMProvider } from './ollama/index.js';
import { openaiLLMProvider } from './openai/index.js';
import { openrouterLLMProvider } from './openrouter/index.js';
import { qwenLLMProvider } from './qwen/index.js';
import { siliconflowLLMProvider } from './siliconflow/index.js';
import { zhipuLLMProvider } from './zhipu/index.js';

/** Built-in LLM provider defaults kept in memory and persisted lazily to SQLite on first edit. */
export const BUILTIN_LLM_PROVIDERS: readonly LLMProvider[] = [
  openaiLLMProvider,
  anthropicLLMProvider,
  geminiLLMProvider,
  deepseekLLMProvider,
  kimiLLMProvider,
  zhipuLLMProvider,
  qwenLLMProvider,
  siliconflowLLMProvider,
  openrouterLLMProvider,
  ollamaLLMProvider,
];

const BUILTIN_BY_ID = new Map<string, LLMProvider>(
  BUILTIN_LLM_PROVIDERS.map((provider) => [provider.id, provider]),
);

export function findBuiltinLLMProvider(providerId: string): LLMProvider | undefined {
  return BUILTIN_BY_ID.get(providerId);
}

export function isBuiltinLLMProvider(providerId: string): boolean {
  return BUILTIN_BY_ID.has(providerId);
}

/** Returns the built-in definition when providerId is built-in, otherwise the custom fallback template. */
export function resolveLLMProviderTemplate(providerId: string): LLMProvider {
  return BUILTIN_BY_ID.get(providerId) ?? customLLMProviderTemplate;
}
