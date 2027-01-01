# Settings

[English](README.md)

`@ema-agent/settings` 负责声明, 校验, 内存缓存并持久化 `profile.db` 中的类型化应用设置 (`SettingItem`). 各业务包声明每项设置的 `key`, `apply` 生效时机, Zod `schema` 和 `defaultValue`; SQLite 只保存用户改过的覆盖值. 运行要求 Node >= 22.

## 使用方式

业务包通过 `@ema-agent/settings/define` 声明设置 (不引入数据库或后端依赖, 前端也可以直接共享同一份声明):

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

后端传入已完成迁移的 `profile` `Database` 构造 `SettingsStore`:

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

## 核心约定

- **单 Map 合并与先注册后使用**: `SettingsStore` 内部只维护一张 `Map<string, SettingItem<unknown>>`. 构造时 (或调用 `register()` 时) 先按静态声明的 `defaultValue` 初始化, 再用 SQLite 中合法的用户覆盖值覆写 `value`. 读写未注册的设置会抛出 `SettingsError('settings/not_registered')`.
- **零重复校验读取与克隆隔离**: 持久化行在加载和写入时已完成校验, 因此 `get(item)` 直接返回缓存 `value` 的 `structuredClone` 副本, 不查 SQLite 也不重复跑 Zod, 同时防止调用方修改返回对象污染缓存.
- **损坏值与非法值回退**: 库中 JSON 损坏或不符合当前 schema 的行在加载时通过 `@ema-agent/logging` 记录一条 `warn` 日志, 内存中保留 `defaultValue`, 不擅自改写数据库原行.
- **原子写入与通知顺序**: `set()` 和 `setMany()` 先对全部待写项完成校验和 JSON 序列化, 再写 SQLite (`setMany()` 在单个事务内提交). 只有 SQLite 提交成功后才更新内存缓存并调用可选的 `emit` 回调, 推送 `{ type: 'settings_changed', changes }` (携带克隆后的最新生效值; `delete()` 推送恢复后的 `defaultValue`). `emit` 回调内部抛错会被隔离, 不影响已落库的数据.
- **跨字段约束**: 多个字段需要联合校验时, 直接合并为单个对象型 `SettingItem` 并使用 Zod `.refine(...)`, 不维护跨 key 设置组.
- **生效时机**: `apply` (`'immediate' | 'nextOperation' | 'nextTurn' | 'restart'`) 声明业务消费方何时读取新值并供设置页展示; `SettingsStore` 本身不负责调度读取时机.

## 本地验证

```sh
pnpm --filter "@ema-agent/settings..." build
pnpm --filter "@ema-agent/settings..." typecheck
pnpm --filter "@ema-agent/settings..." test
```

测试全部使用内存 SQLite, 不会触碰真实用户数据.
