import { SettingsRepo, type Database } from '@ema-agent/storage';
import { SettingsError } from './errors.js';
import type { SettingItem } from './types.js';

export type SettingWarnReason = 'corrupted_json' | 'invalid_value';

export interface SettingsStoreOptions {
  /** Initial settings registered at startup; duplicate keys throw SettingsError('settings/duplicate_key'). */
  readonly settings?: readonly SettingItem<unknown>[];
  /** Optional warning callback invoked once when a persisted SQLite row is corrupted or fails schema validation on load. */
  readonly onWarn?: (settingKey: string, reason: SettingWarnReason) => void;
}

function serializeSettingValue(settingKey: string, value: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new SettingsError(
      'settings/serialization_failed',
      settingKey,
      `Setting "${settingKey}" cannot be serialized as JSON`,
      { cause: error },
    );
  }
  if (serialized === undefined) {
    throw new SettingsError(
      'settings/serialization_failed',
      settingKey,
      `Setting "${settingKey}" serialized to undefined instead of JSON`,
    );
  }
  return serialized;
}

/**
 * In-memory cached, SQLite-backed store for typed application settings.
 * Merges registered static SettingItem defaults with persisted profile.db overrides into a single Map on load;
 * reads return cloned cached values directly, while writes commit to SQLite first, update memory, then emit changed keys.
 */
export class SettingsStore {
  private readonly repo: SettingsRepo;
  private readonly onWarn?: (settingKey: string, reason: SettingWarnReason) => void;
  /** Registered settings keyed by item.key, each holding its current validated value (SQLite override or defaultValue). */
  private readonly settings = new Map<string, SettingItem<unknown>>();
  private readonly listeners = new Set<(changedKeys: readonly string[]) => void>();

  constructor(db: Database, options: SettingsStoreOptions = {}) {
    this.repo = new SettingsRepo(db);
    this.onWarn = options.onWarn;

    for (const item of options.settings ?? []) {
      this.insertDefault(item);
    }

    for (const row of this.repo.listAll()) {
      const current = this.settings.get(row.key);
      if (!current) continue;
      this.applyPersistedValue(current, row.valueJson);
    }
  }

  /** Registers a SettingItem after construction and immediately overlays any valid persisted row from SQLite. */
  register<T>(item: SettingItem<T>): void {
    const inserted = this.insertDefault(item);
    const row = this.repo.get(inserted.key);
    if (row) {
      this.applyPersistedValue(inserted, row.valueJson);
    }
  }

  list(): SettingItem<unknown>[] {
    return [...this.settings.values()]
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((item) => ({ ...item, value: structuredClone(item.value) }));
  }

  find(key: string): SettingItem<unknown> | undefined {
    const item = this.settings.get(key);
    return item ? { ...item, value: structuredClone(item.value) } : undefined;
  }

  /** Returns a cloned copy of the current effective value so caller mutations cannot corrupt cached state. */
  get<T>(item: SettingItem<T>): T {
    return structuredClone(this.requireItem(item.key).value as T);
  }

  /** Validates, persists to SQLite, updates the cached item, and emits the changed key. */
  set<T>(item: SettingItem<T>, value: T): T {
    const current = this.requireItem(item.key);
    const parsed = current.schema.safeParse(value);
    if (!parsed.success) {
      throw new SettingsError(
        'settings/invalid_value',
        current.key,
        `Setting "${current.key}" failed schema validation`,
        { cause: parsed.error },
      );
    }
    const valueJson = serializeSettingValue(current.key, parsed.data);

    // Persist before updating memory or emitting so failed SQLite writes leave memory unchanged and notify nobody.
    this.repo.upsert({ key: current.key, valueJson });
    this.settings.set(current.key, { ...current, value: structuredClone(parsed.data) });
    this.emit([current.key]);
    return structuredClone(parsed.data as T);
  }

  /**
   * Validates and serializes every entry before committing them in one SQLite transaction.
   * Rejecting any entry leaves both SQLite and memory untouched and emits no notification.
   */
  setMany(
    entries: readonly {
      readonly setting: SettingItem<unknown>;
      readonly value: unknown;
    }[],
  ): void {
    if (entries.length === 0) return;

    const prepared = entries.map(({ setting, value }) => {
      const current = this.requireItem(setting.key);
      const parsed = current.schema.safeParse(value);
      if (!parsed.success) {
        throw new SettingsError(
          'settings/invalid_value',
          current.key,
          `Setting "${current.key}" failed schema validation`,
          { cause: parsed.error },
        );
      }
      const valueJson = serializeSettingValue(current.key, parsed.data);
      return { current, value: parsed.data, valueJson };
    });

    this.repo.upsertMany(prepared.map(({ current, valueJson }) => ({ key: current.key, valueJson })));

    const changedKeys: string[] = [];
    const seen = new Set<string>();
    for (const entry of prepared) {
      this.settings.set(entry.current.key, {
        ...entry.current,
        value: structuredClone(entry.value),
      });
      if (!seen.has(entry.current.key)) {
        seen.add(entry.current.key);
        changedKeys.push(entry.current.key);
      }
    }
    this.emit(changedKeys);
  }

  /** Deletes the user override from SQLite, restores defaultValue in memory, and emits the changed key. */
  delete(item: SettingItem<unknown>): void {
    const current = this.requireItem(item.key);
    this.repo.delete(current.key);
    this.settings.set(current.key, {
      ...current,
      value: structuredClone(current.defaultValue),
    });
    this.emit([current.key]);
  }

  /** Registers a synchronous change listener invoked after writes commit; listener errors propagate without reverting SQLite. */
  subscribe(listener: (changedKeys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private insertDefault<T>(item: SettingItem<T>): SettingItem<unknown> {
    if (this.settings.has(item.key)) {
      throw new SettingsError(
        'settings/duplicate_key',
        item.key,
        `Duplicate setting key: "${item.key}"`,
      );
    }
    const copy: SettingItem<unknown> = {
      ...item,
      value: structuredClone(item.defaultValue),
    };
    this.settings.set(copy.key, copy);
    return copy;
  }

  private requireItem(key: string): SettingItem<unknown> {
    const item = this.settings.get(key);
    if (!item) {
      throw new SettingsError(
        'settings/not_registered',
        key,
        `Setting "${key}" is not registered in SettingsStore`,
      );
    }
    return item;
  }

  private applyPersistedValue(current: SettingItem<unknown>, valueJson: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(valueJson) as unknown;
    } catch {
      this.warn(current.key, 'corrupted_json');
      return;
    }

    const parsed = current.schema.safeParse(raw);
    if (!parsed.success) {
      this.warn(current.key, 'invalid_value');
      return;
    }

    this.settings.set(current.key, {
      ...current,
      value: structuredClone(parsed.data),
    });
  }

  private warn(settingKey: string, reason: SettingWarnReason): void {
    try {
      this.onWarn?.(settingKey, reason);
    } catch {
      // Warning sink failures must never prevent startup or registration from completing with safe defaults.
    }
  }

  private emit(changedKeys: readonly string[]): void {
    const keys = [...changedKeys];
    for (const listener of this.listeners) {
      listener(keys);
    }
  }
}
