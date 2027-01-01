# Skills

[English](README.md)

`@ema-agent/skills` 负责管理 EmaAgent 按需加载的 `SKILL.md` 技能, 使用可辨识联合类型 (`Skill = GlobalSkill | ProjectSkill`) 区分两个作用域:

- `GlobalSkill` (`scope: 'global'`): 存放在 `<profileDir>/skills/<dirName>/SKILL.md` 下的全局技能 (来自在线市场安装或用户手动放入). 支持逐个启停与卸载.
- `ProjectSkill` (`scope: 'project'`): 从当前项目挂载文件夹下 5 个白名单生态 (`PROJECT_SKILL_SOURCES`: `agents`, `claude`, `codex`, `cursor`, `gemini`, 各自对应 `.${source}/skills`) 只读扫描出来的项目技能. EmaAgent 不修改也不删除项目技能, 仅支持通过 `disabledProjectSourcesSetting` 按生态来源整体禁用.

磁盘上的 `SKILL.md` 是技能元信息与正文的唯一事实来源. `profile.db` 的 `skills` 表 (以可移植目录名 `dir_name` 为主键) 只保存全局技能的启停开关和可选的市场安装来源 (`skillhub` 或 `clawhub`), 技能目录内不写入任何隐藏标记文件.

## 主要公开入口

- **`SkillService`**: 包的顶层主入口, 以受限并发 (`16`) 扫描 `skillsRoot` 并将 SQLite 中的 `enabled` 和 `marketSource` 直接合并到唯一的 `globalSkills` Map (每个 `GlobalSkill` 自带 `enabled` 和 `marketSource`), 按归一化单目录路径缓存项目技能扫描结果, 提供统一安全删除 (`delete(skillPath)`), 文件清单与预览 (`readContent`, `listFiles`, `readFilePreview`), 每轮 Turn 的有序启用技能快照 (`getEnabledSkills`, 直接返回 `ReadonlyMap<string, Skill>`), 在变更提交并更新内存后通过可选 `emit` 回调推送增量 `SkillEvent` (`skill_enabled_changed`, `skill_installed`, `skill_deleted`, `skills_reloaded`), 并通过内部持有的 `SkillMarketService` 对外提供在线市场浏览/安装/取消安装 (`listMarketSkills`, `getMarketSkillDetail`, `getMarketFilePreview`, `installMarketSkill`, `cancelMarketSkillInstall`).
- **`SkillMarketService` (`src/market/`)**: 纯市场服务, 不依赖 `SkillService` 也不接触 SQLite. 通过 `switch (source)` 直接分发给各市场纯协议客户端 (`SkillHubClient`, `ClawHubClient`), 各自保留独立命名接口 (`SkillHubListRequest` / `SkillHubListResult` 页码分页, `ClawHubListRequest` / `ClawHubListResult` 游标分页), 负责远端列表, 详情, 文件预览, 以及通过系统临时目录 (`os.tmpdir()`) 写入后 `rename` 落盘安装 (全局最多 `3` 个技能并发安装, FIFO `Map` 排队, 单技能最多 `6` 个文件并发下载), 并提供 `cancelInstall(source, slug)` 取消排队中或尚未 `rename` 的安装. 装入磁盘后即交由 `SkillService` 统一管理.
- **Prompt 列表工具**: `renderSkillListing(skills: Iterable<Skill>)`.
- **文件与解析工具 (`src/files/`)**: `parseSkillMarkdown` (支持第三方 YAML 未加引号冒号的行级容错重试), `assertPortableRelativePath`, `resolveFileInsideSkill`, `listSkillFiles`, `readSkillFilePreview`, `scanProjectSkills`.
- **设置项 (`@ema-agent/skills/settings`)**: `disabledProjectSourcesSetting` (`skill.disabledProjectSources`, 类型为 `ProjectSkillSource[]`, 下一 Turn 生效).
- **统一错误**: `SkillError` (`SkillErrorCode`) 与 `isSkillError`.

## 使用方式

```ts
import { Database } from '@ema-agent/storage';
import { renderSkillListing, SkillService } from '@ema-agent/skills';

const db = new Database({ kind: 'profile', path: profileDbPath });
db.migrate();

const skills = new SkillService(db, { skillsRoot });
await skills.refreshLocal();

const enabledSkills = await skills.getEnabledSkills({
  folderPaths: projectFolderPaths,
  disabledProjectSources: [],
});
const promptListing = renderSkillListing(enabledSkills.values());

const skillHubPage = await skills.listMarketSkills({
  source: 'skillhub',
  page: 1,
  pageSize: 24,
});
const installPromise = skills.installMarketSkill('clawhub', 'code-review');
// 在 rename 落盘前可随时取消:
// skills.cancelMarketSkillInstall('clawhub', 'code-review');
const installed = await installPromise;
```

## 核心安全约束

- **路径与符号链接隔离**: 相对文件路径必须是跨平台 POSIX 路径 (<= 240 字符, 禁止 `..`, 反斜杠及 Windows 非法字符/保留设备名). 读取与删除前通过 `lstat` (拒绝符号链接) 与 `realpath` 归属校验防逃逸.
- **有界扫描与预览**: 全局扫描并发上限 `16`, 自动跳过所有 `.` 开头隐藏目录; 项目扫描默认并发 `5` 文件夹 / `16` 文件, 深度 `6` 层, 每来源最多 `2,000` 目录, 跳过隐藏条目与符号链接 (可通过 `ScanProjectSkillsOptions` 覆盖). 文件清单上限深度 `4` 层与 `200` 项; 预览截断在 `300 KiB` (`SKILL_FILE_PREVIEW_MAX_BYTES`).
- **市场下载, 系统临时目录 `rename` 与取消保护**: 单文件 <= `5 MiB`, 总计 <= `20 MiB`, 最多 `200` 文件, 必须含 `SKILL.md`; HTTP 10 秒超时 + 流式字节计数, 存在 `sha256` 时校验摘要, 解析 `SKILL.md` frontmatter 通过后写入系统临时目录 (`os.tmpdir()`), 再 `rename` 到 `<skillsRoot>/<dirName>`. 全局并发上限 `3` 个技能 (`runningInstalls` + 按目录名索引的 FIFO `waitingInstalls` `Map`), 单技能并发上限 `6` 个文件. `cancelInstall(source, slug)` 对排队中的任务立即拒绝 (`skill/market_install_cancelled`), 对正在下载或写入临时目录的任务中止请求并清理临时目录; 一旦进入 `rename` 阶段则不再干预并返回 `false`.
- **防覆盖与只读保护**: 目标目录已存在时拒绝安装 (`skill/market_already_installed`) 绝不覆盖; 装上磁盘后的全局技能统一由 `SkillService.delete(skillPath)` 删除, 项目技能只读并拒绝删除 (`skill/not_deletable`).
- **Prompt 目录预算**: 单条描述截断 `250` 字符, 总输出 UTF-8 上限 `8 KiB`, 超出后省略并附加省略数量提示.

## 本地验证

```sh
pnpm --filter "@ema-agent/skills..." build
pnpm --filter @ema-agent/skills typecheck
pnpm --filter "@ema-agent/skills test
```

测试使用临时目录, 内存 `profile.db` 以及模拟 HTTP/客户端替身, 不发起真实网络请求.
