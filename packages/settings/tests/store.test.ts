import { Database, SettingsRepo } from '@ema-agent/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  defineSetting,
  isSettingsError,
  SettingsError,
  SettingsStore,
} from '../src/index.js';

const openDatabases: Database[] = [];

function openProfileDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

const countSetting = defineSetting({
  key: 'test.count',
  apply: 'immediate',
  defaultValue: 3,
  schema: z.number().int().min(0),
});

const rangeSetting = defineSetting({
  key: 'test.range',
  apply: 'nextTurn',
  defaultValue: { min: 10, max: 100 },
  schema: z
    .object({ min: z.number(), max: z.number() })
    .refine((value) => value.min < value.max, 'min must be less than max'),
});

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
});

describe('SettingsStore', () => {
  it('merges static defaults with SQLite overrides into one map, clones reads, and resets via delete', () => {
    const db = openProfileDb();
    const listener = vi.fn();
    const store = new SettingsStore(db, { settings: [rangeSetting, countSetting] });
    store.subscribe(listener);

    expect(store.list().map((entry) => ({ key: entry.key, value: entry.value }))).toEqual([
      { key: 'test.count', value: 3 },
      { key: 'test.range', value: { min: 10, max: 100 } },
    ]);
    expect(store.find('test.count')?.value).toBe(3);
    expect(store.find('missing.key')).toBeUndefined();

    // Mutating returned defaults or cached objects must not pollute subsequent reads or the static constant.
    const defaultRange = store.get(rangeSetting);
    defaultRange.min = 999;
    expect(store.get(rangeSetting)).toEqual({ min: 10, max: 100 });
    expect(rangeSetting.value).toEqual({ min: 10, max: 100 });

    const savedRange = store.set(rangeSetting, { min: 20, max: 80 });
    savedRange.max = 999;
    expect(store.get(rangeSetting)).toEqual({ min: 20, max: 80 });
    expect(store.find('test.range')?.value).toEqual({ min: 20, max: 80 });
    expect(listener).toHaveBeenCalledWith(['test.range']);

    // A fresh store instance hydrates the persisted value from SQLite (both via constructor and dynamic register).
    const reloaded = new SettingsStore(db);
    reloaded.register(rangeSetting);
    expect(reloaded.get(rangeSetting)).toEqual({ min: 20, max: 80 });

    // Deleting via the item returned by find() (whose value is 20..80) still restores defaultValue (10..100).
    const found = store.find('test.range')!;
    store.delete(found);
    expect(store.get(rangeSetting)).toEqual({ min: 10, max: 100 });
    expect(new SettingsStore(db, { settings: [rangeSetting] }).get(rangeSetting)).toEqual({
      min: 10,
      max: 100,
    });
  });

  it('rejects unregistered/duplicate keys, invalid single or batch values, and failed SQLite writes', () => {
    const db = openProfileDb();
    const listener = vi.fn();
    const store = new SettingsStore(db, { settings: [countSetting] });
    store.subscribe(listener);

    expect(() => store.get(rangeSetting)).toThrowError(SettingsError);
    try {
      store.get(rangeSetting);
    } catch (error) {
      expect(isSettingsError(error)).toBe(true);
      if (isSettingsError(error)) {
        expect(error.code).toBe('settings/not_registered');
        expect(error.settingKey).toBe('test.range');
      }
    }

    expect(() => store.register(countSetting)).toThrowError(SettingsError);
    store.register(rangeSetting);

    // Object-setting cross-field refine fails cleanly without mutating DB or emitting.
    expect(() => store.set(rangeSetting, { min: 50, max: 20 })).toThrowError(SettingsError);
    expect(store.get(rangeSetting)).toEqual({ min: 10, max: 100 });

    // Batch setMany validates every entry before writing any of them.
    expect(() =>
      store.setMany([
        { setting: countSetting, value: 9 },
        { setting: rangeSetting, value: { min: 80, max: 10 } },
      ]),
    ).toThrowError(SettingsError);
    expect(store.get(countSetting)).toBe(3);
    expect(listener).not.toHaveBeenCalled();

    store.setMany([
      { setting: countSetting, value: 7 },
      { setting: rangeSetting, value: { min: 5, max: 50 } },
    ]);
    expect(store.get(countSetting)).toBe(7);
    expect(store.get(rangeSetting)).toEqual({ min: 5, max: 50 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(['test.count', 'test.range']);

    // Simulating a SQLite write failure (closed database) must not update memory or emit.
    listener.mockClear();
    db.close();
    expect(() => store.set(countSetting, 99)).toThrow();
    expect(store.get(countSetting)).toBe(7);
    expect(listener).not.toHaveBeenCalled();
  });

  it('warns once on load and keeps defaults when persisted SQLite rows are corrupted or invalid', () => {
    const db = openProfileDb();
    const repo = new SettingsRepo(db);
    repo.upsert({ key: 'test.count', valueJson: '{not-valid-json' });
    repo.upsert({ key: 'test.range', valueJson: '{"min":100,"max":10}' });

    const onWarn = vi.fn();
    const store = new SettingsStore(db, {
      settings: [countSetting, rangeSetting],
      onWarn,
    });

    expect(onWarn).toHaveBeenCalledTimes(2);
    expect(onWarn).toHaveBeenNthCalledWith(1, 'test.count', 'corrupted_json');
    expect(onWarn).toHaveBeenNthCalledWith(2, 'test.range', 'invalid_value');

    expect(store.get(countSetting)).toBe(3);
    expect(store.get(countSetting)).toBe(3);
    expect(store.get(rangeSetting)).toEqual({ min: 10, max: 100 });
    expect(onWarn).toHaveBeenCalledTimes(2);

    // Overwriting a previously corrupted key commits normally and updates the cached value.
    store.set(countSetting, 12);
    expect(store.get(countSetting)).toBe(12);
  });
});
