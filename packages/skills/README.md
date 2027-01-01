# Skills

[中文](README-zh.md)

`@ema-agent/skills` manages EmaAgent's on-demand `SKILL.md` skills across two scopes represented as a discriminated union (`Skill = GlobalSkill | ProjectSkill`):

- `GlobalSkill` (`scope: 'global'`): stored directly under `<profileDir>/skills/<dirName>/SKILL.md` (installed from the online market or placed manually). EmaAgent supports per-skill enable/disable toggles and deletion for global skills.
- `ProjectSkill` (`scope: 'project'`): discovered read-only from mounted project folders across 5 whitelisted ecosystem names (`PROJECT_SKILL_SOURCES`: `agents`, `claude`, `codex`, `cursor`, `gemini`, each mapped to `.${source}/skills`). Project skills are never modified or deleted by EmaAgent and are disabled only at the source level via `disabledProjectSourcesSetting`.

Disk `SKILL.md` files are the single source of truth for skill metadata and instructions. `profile.db` (`skills` table, keyed by portable `dir_name`) only persists global skill enablement toggles and optional market install source (`skillhub` or `clawhub`), keeping skill directories free of internal dotfiles.

## Public Entry Points

- **`SkillService`**: top-level entry point that scans `skillsRoot` with bounded concurrency (`16`) and merges SQLite `enabled` / `marketSource` directly onto each `GlobalSkill` in one `globalSkills` Map, caches project folder scans per normalized single folder path, persists toggles via `SkillsRepo`, exposes unified safe deletion (`delete(skillPath)`), reads skill files/previews (`readContent`, `listFiles`, `readFilePreview`), captures sorted per-Turn enabled snapshots (`getEnabledSkills`, returning `ReadonlyMap<string, Skill>`), emits incremental `SkillEvent` payloads through the optional `emit` callback (`skill_enabled_changed`, `skill_installed`, `skill_deleted`, `skills_reloaded`), and orchestrates online market browsing/install/cancel (`listMarketSkills`, `getMarketSkillDetail`, `getMarketFilePreview`, `installMarketSkill`, `cancelMarketSkillInstall`) through its owned `SkillMarketService`.
- **`SkillMarketService` (`src/market/`)**: stateless market coordinator with zero dependency on `SkillService` or SQLite. Dispatches directly via `switch (source)` to pure protocol clients (`SkillHubClient`, `ClawHubClient`) with per-market named interfaces (`SkillHubListRequest` / `SkillHubListResult` with page numbers; `ClawHubListRequest` / `ClawHubListResult` with cursors), previews remote files, downloads/verifies/installs market skills through an OS temp directory (`os.tmpdir()`) + `rename` under bounded concurrency (`3` skills globally in FIFO `Map` queue, `6` files per skill), and cancels pending or uncommitted installs via `cancelInstall(source, slug)`.
- **Prompt Listing Helper**: `renderSkillListing(skills: Iterable<Skill>)`.
- **File & Parsing Helpers (`src/files/`)**: `parseSkillMarkdown` (with line-oriented quoting recovery for unquoted YAML colons), `assertPortableRelativePath`, `resolveFileInsideSkill`, `listSkillFiles`, `readSkillFilePreview`, `scanProjectSkills`.
- **Settings (`@ema-agent/skills/settings`)**: `disabledProjectSourcesSetting` (`skill.disabledProjectSources`, `ProjectSkillSource[]`, applied on `nextTurn`).
- **Errors**: unified `SkillError` (`SkillErrorCode`) and `isSkillError`.

## Usage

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
// Optional cancellation before rename commits the directory into skillsRoot:
// skills.cancelMarketSkillInstall('clawhub', 'code-review');
const installed = await installPromise;
```

## Key Safety Contracts

- **Path & symlink isolation**: relative file paths must be portable POSIX paths (<= 240 chars, no `..`, no backslashes, no Windows reserved names/characters). File reads and directory deletes check `lstat` (rejecting symlinks) and `realpath` containment before touching disk.
- **Bounded scans & previews**: global scans cap concurrency at `16` and skip all dot-prefixed entries; project scans default to `5` folders / `16` files concurrency, depth `6`, `2,000` visited directories per source, skipping dotfiles and symlinks (customizable via `ScanProjectSkillsOptions`). File listings cap depth `4` and `200` files; previews cap at `300 KiB` (`SKILL_FILE_PREVIEW_MAX_BYTES`).
- **Market install limits, atomic rename & cancellation**: single file <= `5 MiB`, total <= `20 MiB`, file count <= `200`, `SKILL.md` required, HTTP timeout `10s` with streaming byte counting, optional SHA-256 verification, and `SKILL.md` frontmatter validation before writing to `os.tmpdir()` and renaming into `<skillsRoot>/<dirName>`. Installs cap concurrency at `3` skills globally (`runningInstalls` + FIFO `waitingInstalls` `Map` keyed by normalized `dirName`) and `6` files per skill. `cancelInstall(source, slug)` immediately cancels queued installs or aborts running downloads/temp writes before `rename` (cleaning up the temp directory); once `rename` starts, cancellation returns `false` and leaves the installed skill intact.
- **Conflict protection**: existing directories are never overwritten on install (`skill/market_already_installed`); once installed, both manually placed and market-installed global skills are deleted through `SkillService.delete(skillPath)` (project skills remain read-only and reject with `skill/not_deletable`).
- **Prompt listing budget**: descriptions truncate at `250` chars and total listing output stops at `8 KiB` UTF-8 with an omission summary.

## Verify

```sh
pnpm --filter "@ema-agent/skills..." build
pnpm --filter @ema-agent/skills typecheck
pnpm --filter @ema-agent/skills test
```

Tests run against temporary directories, in-memory `profile.db` instances, and mocked HTTP/client doubles without making real network calls.
