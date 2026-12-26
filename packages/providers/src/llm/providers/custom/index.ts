import type { LLMProtocol } from '@ema-agent/llm';
import type { LLMProvider } from '../../types.js';

const completionsProtocol: LLMProtocol = {
  type: 'completions',
  baseUrl: 'https://api.openai.com/v1',
  maxTokensField: 'max_tokens',
  includeStreamUsage: true,
};

const responsesProtocol: LLMProtocol = {
  type: 'responses',
  baseUrl: 'https://api.openai.com/v1',
  store: false,
  reasoningSummary: 'auto',
  webSearch: false,
};

const anthropicProtocol: LLMProtocol = {
  type: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  promptCaching: true,
  apiVersion: '2026-10-21',
};

const geminiProtocol: LLMProtocol = {
  type: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  apiVersion: 'v1beta',
};

/**
 * Fallback definition supplying supportedProtocols for user-created custom LLM providers.
 * Not seeded into SQLite on startup; custom providers are created explicitly via LLMProviderService.create().
 */
export const customLLMProviderTemplate: LLMProvider = {
  id: 'custom',
  name: 'Custom',
  isBuiltin: false,
  auth: { type: 'api_key', apiKey: '' },
  protocol: completionsProtocol,
  supportedProtocols: [completionsProtocol, responsesProtocol, anthropicProtocol, geminiProtocol],
  models: [],
};
