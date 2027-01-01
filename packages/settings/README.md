# Settings

[中文](README-zh.md)

`@ema-agent/settings` declares, validates, caches, and persists typed application settings (`SettingItem`) in `profile.db`. Business packages declare each item's `key`, `apply` policy, Zod `schema`, and `defaultValue`; SQLite stores only user overrides. Requires Node >= 22.

## Usage

Declare settings in business packages via `@ema-agent/settings/define` (zero database or Node-only imports so frontend code can share the exact same declarations):

```ts
import { z } from 'zod';
import { defineSetting } from '@ema-agent/settings/define';

export const maxIterationsSetting = defineSetting({
  key: 'agent.limits.maxIterations',
  apply: 'nextTurn',
  defaultValue: 25,
  schema: z.number().int().min(1).max(200),
});
```

Construct `SettingsStore` on the backend with a migrated `profile` `Database`:

```ts
import { SettingsStore } from '@ema-agent/settings';

const settings = new SettingsStore(profileDb, {
  settings: [maxIterationsSetting],
  emit: (event) => appEvents.emit(event),
});

const current = settings.get(maxIterationsSetting);
settings.set(maxIterationsSetting, 40);
settings.delete(maxIterationsSetting);
```

## Core Contracts

- **Single merged map and register-before-use**: `SettingsStore` keeps one `Map<string, SettingItem<unknown>>`. On construction (or on `register()`), each static item starts at `defaultValue` and is overlaid with any valid SQLite row. Accessing an unregistered setting throws `SettingsError('settings/not_registered')`.
- **Zero-parse reads with clone isolation**: Because persisted rows are parsed and validated once on load (and on every write), `get(item)` returns a `structuredClone` of the cached `value` directly without re-running Zod or querying SQLite.
- **Corrupted or invalid rows**: Persisted rows that fail `JSON.parse` or fail `item.schema` log a warning via `@ema-agent/logging` on load and keep `defaultValue` in memory without modifying the database row.
- **Atomic writes and ordering**: `set()` and `setMany()` validate and JSON-serialize all proposed values before touching SQLite (`setMany()` writes in one transaction). Memory is updated and the optional `emit` callback is invoked with `{ type: 'settings_changed', changes }` (carrying cloned effective values, including restored defaults after `delete()`) only after SQLite commits. Errors inside `emit` are isolated and never fail or revert saved rows.
- **Cross-field constraints**: When two values must satisfy a joint invariant, declare them together as one object `SettingItem` with a Zod `.refine(...)` rather than splitting across multiple keys.
- **Apply policy**: `apply` (`'immediate' | 'nextOperation' | 'nextTurn' | 'restart'`) documents when consumers read the new value and is rendered by the settings UI; `SettingsStore` itself does not schedule reads.

## Verify

```sh
pnpm --filter "@ema-agent/settings..." build
pnpm --filter "@ema-agent/settings..." typecheck
pnpm --filter "@ema-agent/settings..." test
```

Tests run against in-memory SQLite databases and never touch user profiles.
