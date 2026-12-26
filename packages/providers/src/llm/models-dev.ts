import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ProviderError } from '../errors.js';

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';

const DEV_MODELS_FETCH_TIMEOUT_MS = 30_000;
const MAX_DEV_MODELS_BYTES = 8 * 1024 * 1024;

/** Normalized model metadata extracted from models.dev/api.json for enriching discovered remote models. */
export interface DevModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxOutput?: number;
  readonly supportsTools?: boolean;
  readonly supportsImage?: boolean;
  readonly supportsAudio?: boolean;
  readonly supportsVideo?: boolean;
  readonly supportsThinking?: boolean;
  readonly supportsTemperature?: boolean;
  readonly outputModalities: readonly string[];
}

/** Two-level in-memory cache mapping models.dev provider id -> model id -> DevModel. */
export type DevModelsCache = ReadonlyMap<string, ReadonlyMap<string, DevModel>>;

const positiveNumberSchema = z.number().positive();

const devModelSchema = z.looseObject({
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  tool_call: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  temperature: z.boolean().optional(),
  limit: z
    .looseObject({
      context: positiveNumberSchema.optional(),
      output: positiveNumberSchema.optional(),
    })
    .optional(),
  modalities: z
    .looseObject({
      input: z.array(z.string()).optional(),
      output: z.array(z.string()).optional(),
    })
    .optional(),
});

const devModelsProviderSchema = z.looseObject({
  models: z.record(z.string(), z.unknown()).optional(),
});

const devModelsRootSchema = z.record(z.string(), z.unknown());

/**
 * Shared in-memory models.dev cache.
 * Populated from the local JSON file on startup and replaced atomically by fetchDevModels().
 */
let devModelsCache: DevModelsCache = new Map();

/**
 * Shared single-flight Promise for refreshing the global models.dev JSON cache.
 * Concurrent callers await the same download and disk write instead of starting duplicate requests.
 */
let devModelsFetchPromise: Promise<void> | undefined;

/** Parses raw models.dev JSON; invalid individual items are skipped instead of failing the whole payload. */
export function parseDevModelsPayload(payload: unknown): DevModelsCache {
  const rootResult = devModelsRootSchema.safeParse(payload);
  if (!rootResult.success) return new Map();

  const providers = new Map<string, ReadonlyMap<string, DevModel>>();
  for (const [providerId, rawProvider] of Object.entries(rootResult.data)) {
    const providerResult = devModelsProviderSchema.safeParse(rawProvider);
    if (!providerResult.success || !providerResult.data.models) continue;

    const modelMap = new Map<string, DevModel>();
    for (const [modelId, rawModel] of Object.entries(providerResult.data.models)) {
      const parsedModel = devModelSchema.safeParse(rawModel);
      if (!parsedModel.success) continue;

      const model = parsedModel.data;
      const inputModalities = model.modalities?.input;
      const outputModalities = model.modalities?.output ?? [];

      modelMap.set(modelId, {
        id: model.id ?? modelId,
        ...(model.name !== undefined ? { name: model.name } : {}),
        ...(model.limit?.context !== undefined ? { contextWindow: Math.floor(model.limit.context) } : {}),
        ...(model.limit?.output !== undefined ? { maxOutput: Math.floor(model.limit.output) } : {}),
        ...(model.tool_call !== undefined ? { supportsTools: model.tool_call } : {}),
        ...(inputModalities !== undefined
          ? {
              supportsImage: inputModalities.includes('image'),
              supportsAudio: inputModalities.includes('audio'),
              supportsVideo: inputModalities.includes('video'),
            }
          : {}),
        ...(model.reasoning !== undefined ? { supportsThinking: model.reasoning } : {}),
        ...(model.temperature !== undefined ? { supportsTemperature: model.temperature } : {}),
        outputModalities,
      });
    }

    if (modelMap.size > 0) {
      providers.set(providerId, modelMap);
    }
  }

  return providers;
}

/**
 * Loads the local models.dev JSON cache into memory on startup.
 * Missing or corrupted cache files are ignored so startup never blocks on network or cache recovery.
 */
export function loadDevModelsFromFile(filePath: string): void {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = parseDevModelsPayload(JSON.parse(raw));
    if (parsed.size > 0) {
      devModelsCache = parsed;
    }
  } catch {
    // Missing or unreadable cache file leaves devModelsCache unchanged; users can refresh on demand.
  }
}

/**
 * Downloads the latest models.dev JSON, atomically updates the local cache file when filePath is provided,
 * and replaces devModelsCache. Concurrent calls share one global devModelsFetchPromise.
 */
export function fetchDevModels(filePath?: string): Promise<void> {
  if (devModelsFetchPromise) return devModelsFetchPromise;

  devModelsFetchPromise = runDevModelsFetch(filePath).finally(() => {
    devModelsFetchPromise = undefined;
  });
  return devModelsFetchPromise;
}

async function runDevModelsFetch(filePath: string | undefined): Promise<void> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEV_MODELS_FETCH_TIMEOUT_MS);

  let buffer: ArrayBuffer;
  try {
    let response: Response;
    try {
      response = await fetch(MODELS_DEV_API_URL, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ProviderError(
          'provider/dev_models_fetch_failed',
          `models.dev request timed out after ${DEV_MODELS_FETCH_TIMEOUT_MS}ms`,
          { cause: error },
        );
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new ProviderError('provider/dev_models_fetch_failed', `Failed to fetch models.dev data: ${reason}`, {
        cause: error,
      });
    }

    if (!response.ok) {
      throw new ProviderError(
        'provider/dev_models_fetch_failed',
        `Failed to fetch models.dev data (HTTP ${response.status})`,
      );
    }

    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ProviderError(
          'provider/dev_models_fetch_failed',
          `models.dev download timed out after ${DEV_MODELS_FETCH_TIMEOUT_MS}ms`,
          { cause: error },
        );
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new ProviderError('provider/dev_models_fetch_failed', `Failed to read models.dev response body: ${reason}`, {
        cause: error,
      });
    }
  } finally {
    // Stop the network timeout once the response body finishes arriving so local parsing and disk writes are never aborted.
    clearTimeout(timeoutId);
  }

  if (buffer.byteLength > MAX_DEV_MODELS_BYTES) {
    throw new ProviderError(
      'provider/dev_models_fetch_failed',
      `models.dev response exceeded ${MAX_DEV_MODELS_BYTES} bytes limit`,
    );
  }

  const text = Buffer.from(buffer).toString('utf8');
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new ProviderError('provider/dev_models_fetch_failed', 'models.dev returned invalid JSON', {
      cause: error,
    });
  }

  const parsed = parseDevModelsPayload(payload);
  if (parsed.size === 0) {
    throw new ProviderError('provider/dev_models_fetch_failed', 'models.dev returned no usable model entries');
  }

  if (filePath) {
    await writeDevModelsFileAtomically(filePath, text);
  }

  devModelsCache = parsed;
}

async function writeDevModelsFileAtomically(filePath: string, content: string): Promise<void> {
  let previous = '';
  try {
    previous = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ProviderError('provider/dev_models_fetch_failed', `Failed to read existing models.dev cache at ${filePath}`, {
        cause: error,
      });
    }
  }

  if (previous === content) return;

  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temporaryPath, filePath);
  } catch (error) {
    throw new ProviderError('provider/dev_models_fetch_failed', `Failed to save models.dev cache to ${filePath}`, {
      cause: error,
    });
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {
      // Ignore temp cleanup error when rename already moved the file or cleanup fails after an error.
    });
  }
}

/** Looks up metadata for one model under a models.dev provider key (with fallback stripping Gemini's 'models/' prefix). */
export function findDevModel(devId: string | undefined, modelId: string): DevModel | undefined {
  if (!devId) return undefined;
  const providerMap = devModelsCache.get(devId);
  if (!providerMap) return undefined;

  const direct = providerMap.get(modelId);
  if (direct) return direct;

  if (modelId.startsWith('models/')) {
    return providerMap.get(modelId.slice('models/'.length));
  }
  return undefined;
}

/** Resets the in-memory models.dev cache (used in tests for isolation). */
export function clearDevModelsCache(): void {
  devModelsCache = new Map();
}
