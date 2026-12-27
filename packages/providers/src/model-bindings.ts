import {
  ModelBindingsRepo,
  type Database,
  type ModelBindingModuleColumn,
} from '@ema-agent/storage';
import type { EmbedProviderService } from './embed/service.js';
import { ProviderError } from './errors.js';
import type { LLMProviderService } from './llm/service.js';
import type { RerankProviderService } from './rerank/service.js';
import type { STTProviderService } from './stt/service.js';
import type { TTSProviderService } from './tts/service.js';
import type { BaseModel } from './types.js';

export const MODEL_BINDING_MODULES = [
  'memory-llm',
  'narrative-llm',
  'vision',
  'narrative-embed',
  'narrative-rerank',
  'tts',
  'stt',
] as const;

export type ModelBindingModule = ModelBindingModuleColumn;

export type ModelBindingModality = 'llm' | 'embed' | 'rerank' | 'stt' | 'tts';

/** Static mapping from each application module slot to the provider modality that serves it. */
export const MODEL_BINDING_MODALITIES: Readonly<Record<ModelBindingModule, ModelBindingModality>> =
  Object.freeze({
    'memory-llm': 'llm',
    'narrative-llm': 'llm',
    vision: 'llm',
    'narrative-embed': 'embed',
    'narrative-rerank': 'rerank',
    tts: 'tts',
    stt: 'stt',
  });

/** Active (providerId, modelId) assignment for one application module slot. */
export interface ModelBinding {
  readonly module: ModelBindingModule;
  readonly providerId: string;
  readonly modelId: string;
}

/** Dependencies required to validate and persist module-to-model bindings across all modalities. */
export interface ModelBindingsServiceOptions {
  readonly db: Database;
  readonly llm: LLMProviderService;
  readonly embed: EmbedProviderService;
  readonly rerank: RerankProviderService;
  readonly stt: STTProviderService;
  readonly tts: TTSProviderService;
}

/**
 * Manages the 7 application module model bindings in profile.db.
 * Reads directly from SQLite (at most 7 rows) without an in-memory cache so atomic unbinding performed
 * inside modality store transactions (on provider deletion, model deletion, disabling, or clearing
 * supportsImage) is always immediately visible without cross-service cache invalidation.
 */
export class ModelBindingsService {
  private readonly repo: ModelBindingsRepo;
  private readonly llm: LLMProviderService;
  private readonly embed: EmbedProviderService;
  private readonly rerank: RerankProviderService;
  private readonly stt: STTProviderService;
  private readonly tts: TTSProviderService;

  constructor(options: ModelBindingsServiceOptions) {
    this.repo = new ModelBindingsRepo(options.db);
    this.llm = options.llm;
    this.embed = options.embed;
    this.rerank = options.rerank;
    this.stt = options.stt;
    this.tts = options.tts;
  }

  get(module: ModelBindingModule): ModelBinding | undefined {
    return this.repo.get(module);
  }

  list(): ModelBinding[] {
    return this.repo.listAll();
  }

  /**
   * Assigns an enabled model to a module slot after verifying the provider and model exist in that modality.
   * For 'vision', also requires the target LLM model to declare supportsImage = true.
   */
  set(module: ModelBindingModule, providerId: string, modelId: string): ModelBinding {
    const normalizedProviderId = providerId.trim();
    const normalizedModelId = modelId.trim();
    if (!normalizedProviderId || !normalizedModelId) {
      throw new ProviderError('provider/invalid_config', 'providerId and modelId cannot be empty');
    }

    this.assertModelEligible(module, normalizedProviderId, normalizedModelId);

    const binding: ModelBinding = {
      module,
      providerId: normalizedProviderId,
      modelId: normalizedModelId,
    };
    this.repo.upsert(binding);
    return binding;
  }

  delete(module: ModelBindingModule): void {
    this.repo.delete(module);
  }

  private assertModelEligible(
    module: ModelBindingModule,
    providerId: string,
    modelId: string,
  ): void {
    const modality = MODEL_BINDING_MODALITIES[module];
    if (modality === 'llm') {
      const model = this.llm.listModels(providerId).find((entry) => entry.id === modelId);
      if (!model) {
        throw new ProviderError(
          'provider/model_not_found',
          `LLM model "${modelId}" was not found under provider "${providerId}"`,
        );
      }
      if (!model.enabled) {
        throw new ProviderError(
          'provider/invalid_config',
          `Cannot bind disabled LLM model "${modelId}" to "${module}"`,
        );
      }
      if (module === 'vision' && !model.supportsImage) {
        throw new ProviderError(
          'provider/invalid_config',
          `Cannot bind LLM model "${modelId}" to "vision" because supportsImage is false`,
        );
      }
      return;
    }

    const models = this.listModelsForNonLLMModality(modality, providerId);
    const model = models.find((entry) => entry.id === modelId);
    if (!model) {
      throw new ProviderError(
        'provider/model_not_found',
        `${modality} model "${modelId}" was not found under provider "${providerId}"`,
      );
    }
    if (!model.enabled) {
      throw new ProviderError(
        'provider/invalid_config',
        `Cannot bind disabled ${modality} model "${modelId}" to "${module}"`,
      );
    }
  }

  private listModelsForNonLLMModality(
    modality: Exclude<ModelBindingModality, 'llm'>,
    providerId: string,
  ): readonly BaseModel[] {
    switch (modality) {
      case 'embed':
        return this.embed.listModels(providerId);
      case 'rerank':
        return this.rerank.listModels(providerId);
      case 'stt':
        return this.stt.listModels(providerId);
      case 'tts':
        return this.tts.listModels(providerId);
    }
  }
}
