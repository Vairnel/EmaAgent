import type { z } from 'zod';

/** Declares when business consumers should read an updated value; SettingsStore does not schedule reads. */
export type SettingApplyPolicy =
  | 'immediate'
  | 'nextOperation'
  | 'nextTurn'
  | 'restart';

/**
 * Typed application setting carrying both its static declaration and current effective value.
 * On static constants returned by defineSetting(), `value` equals `defaultValue`; always read live user
 * values through SettingsStore.get() rather than directly from the static constant.
 */
export interface SettingItem<T, K extends string = string> {
  /** Dot-separated business key stored as the primary key in the profile.db settings table. */
  readonly key: K;
  /** Timing policy displayed in the settings UI and honored by business callers when reading values. */
  readonly apply: SettingApplyPolicy;
  /** Zod schema validating both writes and persisted SQLite values while inferring the runtime value type. */
  readonly schema: z.ZodType<T, unknown>;
  /** Static fallback value used when no user override exists or after SettingsStore.delete() resets the item. */
  readonly defaultValue: T;
  /** Current effective value (equals defaultValue on static declarations; overlaid with SQLite inside SettingsStore). */
  readonly value: T;
}

/**
 * Declares a typed SettingItem while preserving the literal key type and constraining defaultValue to the schema output.
 * Exported through `@ema-agent/settings/define` so frontend and business packages can declare settings without loading SQLite.
 */
export function defineSetting<T, const K extends string = string>(
  item: Omit<SettingItem<T, K>, 'defaultValue' | 'value'> & { readonly defaultValue: NoInfer<T> },
): SettingItem<T, K> {
  return { ...item, value: item.defaultValue };
}

export type SettingsEvent = {
  readonly type: 'settings_changed';
  /** Map of changed setting key -> new cloned effective value (defaultValue after delete). */
  readonly changes: Readonly<Record<string, unknown>>;
}
