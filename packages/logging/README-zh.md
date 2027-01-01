# Logging

[English](README.md)

面向本地单用户桌面应用的纯文本日志包. 不做脱敏和字节截断, 方便本地排查时直接看到原始信息.

```ts
import { closeLog, initLog, log } from '@ema-agent/logging';

initLog('/path/to/profile/logs');

log({
  level: 'warn',
  module: 'skills',
  message: 'Global SKILL.md could not be parsed.',
  error,
  data: { skillPath },
});

await closeLog();
```

## 对外接口

- `log({ level, module, message, error?, data? })`: 按纯文本格式输出 (`<ISO 时间> [<LEVEL>] [<module>] <message>`). 有非空 `data` 时追加 JSON (循环引用替换为 `"[Circular]"`), 有 `error` 时换行附带错误堆栈, `code`, `status` 和最多 6 层 `cause` 链.
- `initLog(logDir)`: 确保目录存在, 清理超过 14 天的旧 `ema-*.log` 文件 (单个文件删除失败直接跳过), 为当前进程打开一个追加日志文件 (`ema-<timestamp>-<pid>.log`). 调用 `initLog()` 之前, `log()` 直接输出到 `process.stderr`.
- `closeLog(timeoutMs = 2000)`: 结束当前写入流并最多等待 `timeoutMs` 毫秒让文件关闭. 正常关闭 (或未初始化) 返回 `true`, 流报错或超时返回 `false`.

## 本地验证

```sh
pnpm --filter @ema-agent/logging build
pnpm --filter @ema-agent/logging test
```
