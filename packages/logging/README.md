# Logging

[中文](README-zh.md)

Plain-text file logger for this single-user local desktop application. No redaction or byte truncation is applied so local troubleshooting sees exact values.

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

## Public API

- `log({ level, module, message, error?, data? })`: formats a plain-text entry (`<ISO time> [<LEVEL>] [<module>] <message>`) with optional JSON `data` (circular references become `"[Circular]"`) and optional `error` details (including `code`, `status`, and `cause` chains up to depth 6).
- `initLog(logDir)`: creates `logDir` if missing, deletes `ema-*.log` files older than 14 days (skipping individual failures), and opens one append file (`ema-<timestamp>-<pid>.log`) for the current process. Before `initLog()` is called, `log()` writes to `process.stderr`.
- `closeLog(timeoutMs = 2000)`: ends the active write stream and waits up to `timeoutMs` for it to close. Returns `true` when closed cleanly (or uninitialized), `false` on stream error or timeout.

## Verify

```sh
pnpm --filter @ema-agent/logging build
pnpm --filter @ema-agent/logging test
```
