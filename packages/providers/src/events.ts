import type { EmbedModel, EmbedProvider } from './embed/types.js';
import type { LLMModel, LLMProvider } from './llm/types.js';
import type { ModelBinding, ModelBindingModality, ModelBindingModule } from './model-bindings.js';
import type { RerankModel, RerankProvider } from './rerank/types.js';
import type { STTModel, STTProvider } from './stt/types.js';
import type { TTSCloudVoice, TTSModel, TTSProvider } from './tts/types.js';

/** Incremental provider, model, TTS voice, and binding events emitted after SQLite commit and memory update. */
export type ProviderEvent =
  | { readonly type: 'provider_upserted'; readonly modality: 'llm'; readonly provider: LLMProvider }
  | { readonly type: 'provider_upserted'; readonly modality: 'embed'; readonly provider: EmbedProvider }
  | { readonly type: 'provider_upserted'; readonly modality: 'rerank'; readonly provider: RerankProvider }
  | { readonly type: 'provider_upserted'; readonly modality: 'stt'; readonly provider: STTProvider }
  | { readonly type: 'provider_upserted'; readonly modality: 'tts'; readonly provider: TTSProvider }
  | {
      readonly type: 'provider_deleted';
      readonly modality: ModelBindingModality;
      readonly providerId: string;
    }
  | {
      readonly type: 'provider_model_upserted';
      readonly modality: 'llm';
      readonly providerId: string;
      readonly model: LLMModel;
    }
  | {
      readonly type: 'provider_model_upserted';
      readonly modality: 'embed';
      readonly providerId: string;
      readonly model: EmbedModel;
    }
  | {
      readonly type: 'provider_model_upserted';
      readonly modality: 'rerank';
      readonly providerId: string;
      readonly model: RerankModel;
    }
  | {
      readonly type: 'provider_model_upserted';
      readonly modality: 'stt';
      readonly providerId: string;
      readonly model: STTModel;
    }
  | {
      readonly type: 'provider_model_upserted';
      readonly modality: 'tts';
      readonly providerId: string;
      readonly model: TTSModel;
    }
  | {
      readonly type: 'provider_model_enabled_changed';
      readonly modality: ModelBindingModality;
      readonly providerId: string;
      readonly modelId: string;
      readonly enabled: boolean;
    }
  | {
      readonly type: 'provider_model_deleted';
      readonly modality: ModelBindingModality;
      readonly providerId: string;
      readonly modelId: string;
    }
  | {
      readonly type: 'provider_models_replaced';
      readonly modality: 'llm';
      readonly providerId: string;
      readonly models: readonly LLMModel[];
    }
  | { readonly type: 'tts_voice_upserted'; readonly voice: TTSCloudVoice }
  | {
      readonly type: 'tts_voice_deleted';
      readonly characterName: string;
      readonly providerId: string;
      readonly modelId: string;
    }
  | { readonly type: 'tts_voices_cleared'; readonly characterName: string }
  | { readonly type: 'model_binding_updated'; readonly binding: ModelBinding }
  | { readonly type: 'model_binding_deleted'; readonly module: ModelBindingModule };

/** Shared options bag accepted by modality provider services (Embed, Rerank, STT, TTS). */
export interface ProviderServiceOptions {
  /** Optional event sink invoked after SQLite commits and in-memory provider state updates. */
  readonly emit?: (event: ProviderEvent) => void;
}
