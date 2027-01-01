import { mkdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { logging } from '@ema-agent/logging';
import { SkillsRepo, type Database, type SkillRow } from '@ema-agent/storage';
import { SkillError } from './errors.js';
import {
  assertSkillDirName,
  GLOBAL_SKILL_SCAN_CONCURRENCY,
  listSkillDirectories,
  listSkillFiles,
  mapConcurrent,
  measureSkillDirectory,
  normalizeDirKey,
  normalizePathKey,
  parseSkillMarkdown,
  readSkillFilePreview,
  resolveSkillDirectory,
  resolveSkillFile,
  samePath,
  scanProjectSkills,
  SKILL_FILENAME,
  type SkillFile,
  type SkillFilePreview,
} from './files/index.js';
import {
  SkillMarketService,
  type MarketListRequest,
  type MarketListResult,
  type MarketSkillDetail,
} from './market/service.js';
import type { MarketSourceId } from './market/types.js';
import type {
  GlobalSkill,
  ProjectSkill,
  ProjectSkillSource,
  Skill,
  SkillEvent,
  SkillScope,
} from './types.js';

/** UTF-8 byte budget for skill entries injected into the prompt; newlines and omission notice are added separately. */
export const SKILL_LISTING_BUDGET_BYTES = 8 * 1024;
/** Maximum UTF-16 code units kept for a single skill description in prompt listings. */
export const SKILL_LISTING_ENTRY_MAX_CHARS = 250;

export interface SkillServiceOptions {
  /** Directory storing global skills as direct child folders (<skillsRoot>/<dirName>/SKILL.md). */
  readonly skillsRoot: string;
  /** Optional event sink invoked after local skill mutations or rescans commit to disk/SQLite and memory. */
  readonly emit?: (event: SkillEvent) => void;
  /** Optional pre-configured market service (for tests); defaults to a live SkillMarketService for skillsRoot. */
  readonly market?: SkillMarketService;
}

export interface GetEnabledSkillsOptions {
  readonly folderPaths?: readonly string[];
  readonly disabledProjectSources?: readonly ProjectSkillSource[];
}

const SCOPE_RANK: Record<SkillScope, number> = { global: 0, project: 1 };

/**
 * Formats the prompt-visible skills catalog (name, path, and truncated description).
 * Stops adding entries once SKILL_LISTING_BUDGET_BYTES would be exceeded and appends an omission count.
 */
export function renderSkillListing(skills: Iterable<Skill>): string {
  const lines: string[] = [];
  let usedBytes = 0;
  let omittedCount = 0;

  for (const skill of skills) {
    const description =
      skill.description.length > SKILL_LISTING_ENTRY_MAX_CHARS
        ? `${skill.description.slice(0, SKILL_LISTING_ENTRY_MAX_CHARS - 3)}...`
        : skill.description;
    const line = `- ${skill.name} (${skill.path}): ${description}`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (usedBytes + lineBytes > SKILL_LISTING_BUDGET_BYTES) {
      omittedCount += 1;
      continue;
    }
    usedBytes += lineBytes;
    lines.push(line);
  }

  if (omittedCount > 0) {
    lines.push(`...and ${omittedCount} more skills (omitted due to listing budget)`);
  }
  return lines.join('\n');
}

/**
 * Top-level entry point for local skill management (global disk skills merged with profile.db state,
 * per-folder cached project scans) and online skill market operations delegated to SkillMarketService.
 */
export class SkillService {
  private readonly repo: SkillsRepo;
  private readonly skillsRoot: string;
  private readonly emit: (event: SkillEvent) => void;
  private readonly market: SkillMarketService;
  /** Scanned global skills merged with SQLite enabled/marketSource, keyed by normalizePathKey(skill.path). */
  private readonly globalSkills = new Map<string, GlobalSkill>();
  /** Project skills cached per normalized single folder path so different folder combinations share cache entries. */
  private readonly projectSkillsByFolder = new Map<string, readonly ProjectSkill[]>();
  /** Active refreshLocal() promise shared by overlapping refresh calls so scans never race each other. */
  private refreshing?: Promise<void>;

  constructor(db: Database, options: SkillServiceOptions) {
    this.repo = new SkillsRepo(db);
    this.skillsRoot = options.skillsRoot;
    this.emit = (event) => {
      try {
        options.emit?.(event);
      } catch {
        // Event sink failures must never roll back or fail committed skill changes.
      }
    };
    this.market = options.market ?? new SkillMarketService({ skillsRoot: options.skillsRoot });
  }

  /**
   * Rescans skillsRoot with bounded concurrency, merges SQLite enabled/marketSource into globalSkills,
   * and prunes SQLite rows whose directories vanished on disk (preserving rows for broken SKILL.md dirs).
   */
  refreshLocal(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const run = this.scanGlobalSkills().finally(() => {
      this.refreshing = undefined;
    });
    this.refreshing = run;
    return run;
  }

  /** Rescans the specified project folders and updates their per-folder cache entries. */
  async refreshProjectFolders(folderPaths: readonly string[]): Promise<void> {
    const uniqueFolders = new Map<string, string>();
    for (const folderPath of folderPaths) {
      const key = normalizePathKey(folderPath);
      if (!uniqueFolders.has(key)) {
        uniqueFolders.set(key, folderPath);
      }
    }

    await Promise.all(
      [...uniqueFolders.entries()].map(async ([key, folderPath]) => {
        const scanned = await scanProjectSkills([folderPath]);
        this.projectSkillsByFolder.set(key, scanned);
        this.emit({
          type: 'skills_reloaded',
          scope: 'project',
          folderPath,
          skills: [...scanned],
        });
      }),
    );
  }

  /**
   * Returns all loaded global skills plus project skills for folderPaths (including disabled skills).
   * Uncached project folders are scanned on first access and cached per folder.
   */
  async list(folderPaths: readonly string[] = []): Promise<Skill[]> {
    const projectSkills = await this.collectProjectSkills(folderPaths);
    return [...this.globalSkills.values(), ...projectSkills];
  }

  /** Looks up a skill by canonical or equivalent path in memory (scanning uncached project folders if given). */
  async getByPath(skillPath: string, folderPaths: readonly string[] = []): Promise<Skill | undefined> {
    const globalMatch = this.globalSkills.get(normalizePathKey(skillPath));
    if (globalMatch) return globalMatch;
    if (folderPaths.length === 0) return undefined;

    const projectSkills = await this.collectProjectSkills(folderPaths);
    return projectSkills.find((skill) => samePath(skill.path, skillPath));
  }

  /**
   * Persists a per-skill enablement toggle for a global skill in profile.db before updating globalSkills.
   * Throws skill/not_found when skillPath is not a known global skill.
   */
  setEnabled(skillPath: string, enabled: boolean): void {
    const key = normalizePathKey(skillPath);
    const skill = this.globalSkills.get(key);
    if (!skill) {
      throw new SkillError(
        'skill/not_found',
        `Global skill not found: "${skillPath}"`,
        { skillPath },
      );
    }

    const row: SkillRow = {
      dirName: skill.dirName,
      enabled,
      marketSource: skill.marketSource ?? null,
    };
    this.repo.upsert(row);
    this.globalSkills.set(key, { ...skill, enabled });
    this.emit({
      type: 'skill_enabled_changed',
      path: skill.path,
      dirName: skill.dirName,
      enabled,
    });
  }

  /**
   * Returns a sorted snapshot Map of enabled skills keyed by canonical SKILL.md path for one Turn.
   * Because it returns a fresh Map ordered by (scopeRank, name, path), later toggles take effect on the next Turn.
   */
  async getEnabledSkills(options: GetEnabledSkillsOptions = {}): Promise<ReadonlyMap<string, Skill>> {
    const disabledProjectSources = options.disabledProjectSources ?? [];
    const skills = await this.list(options.folderPaths ?? []);
    const enabled = skills
      .filter((skill) =>
        skill.scope === 'global'
          ? skill.enabled
          : !disabledProjectSources.includes(skill.projectSource),
      )
      .sort(
        (left, right) =>
          SCOPE_RANK[left.scope] - SCOPE_RANK[right.scope]
          || left.name.localeCompare(right.name)
          || left.path.localeCompare(right.path),
      );
    return new Map(enabled.map((skill) => [skill.path, skill]));
  }

  /** Lists or searches online market skills by forwarding to SkillMarketService. */
  listMarketSkills(request: MarketListRequest): Promise<MarketListResult> {
    return this.market.list(request);
  }

  /** Fetches full detail metadata and file manifest for an online market skill. */
  getMarketSkillDetail(source: MarketSourceId, slug: string): Promise<MarketSkillDetail> {
    return this.market.getDetail(source, slug);
  }

  /** Previews a single remote file from an online market skill. */
  getMarketFilePreview(
    source: MarketSourceId,
    slug: string,
    filePath: string,
  ): Promise<SkillFilePreview> {
    return this.market.getFilePreview(source, slug, filePath);
  }

  /**
   * Installs an online market skill to disk via SkillMarketService, then registers its market origin
   * in profile.db and adds it to the in-memory globalSkills index.
   */
  async installMarketSkill(source: MarketSourceId, slug: string): Promise<GlobalSkill> {
    const installed = await this.market.install(source, slug);
    const existingRow = this.repo.get(installed.dirName);
    const enabled = existingRow?.enabled ?? true;
    const row: SkillRow = {
      dirName: installed.dirName,
      enabled,
      marketSource: source,
    };

    try {
      this.repo.upsert(row);
    } catch (error) {
      // Remove the newly installed folder if SQLite persistence fails so disk and DB do not diverge.
      await rm(join(this.skillsRoot, installed.dirName), { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }

    const dirKey = normalizeDirKey(installed.dirName);
    for (const [cachedKey, cachedSkill] of this.globalSkills.entries()) {
      if (normalizeDirKey(cachedSkill.dirName) === dirKey) {
        this.globalSkills.delete(cachedKey);
      }
    }

    const skill: GlobalSkill = enabled === installed.enabled ? installed : { ...installed, enabled };
    this.globalSkills.set(normalizePathKey(skill.path), skill);
    this.emit({ type: 'skill_installed', skill });
    return skill;
  }

  /**
   * Cancels a queued or uncommitted market install before rename() places it into skillsRoot.
   * Returns true if a pending/running install was cancelled; returns false once rename() has begun or when idle.
   */
  cancelMarketSkillInstall(source: MarketSourceId, slug: string): boolean {
    return this.market.cancelInstall(source, slug);
  }

  /**
   * Deletes a global skill (manual or market-installed) from disk, profile.db, and memory.
   * Refuses project skills with skill/not_deletable and blocks symlinks/escapes via resolveSkillDirectory.
   */
  async delete(skillPath: string): Promise<void> {
    const key = normalizePathKey(skillPath);
    const globalSkill = this.globalSkills.get(key);
    if (!globalSkill) {
      if (this.hasCachedProjectSkill(skillPath)) {
        throw new SkillError(
          'skill/not_deletable',
          `Project skills are read-only and cannot be deleted by EmaAgent: "${skillPath}"`,
          { skillPath },
        );
      }
      throw new SkillError(
        'skill/not_found',
        `Global skill not found: "${skillPath}"`,
        { skillPath },
      );
    }

    assertSkillDirName(globalSkill.dirName);
    const targetDir = await resolveSkillDirectory(
      this.skillsRoot,
      join(this.skillsRoot, globalSkill.dirName),
    );
    await rm(targetDir, { recursive: true, force: true });
    this.repo.delete(globalSkill.dirName);
    this.globalSkills.delete(key);
    this.emit({
      type: 'skill_deleted',
      path: globalSkill.path,
      dirName: globalSkill.dirName,
    });
  }

  /** Reads the raw SKILL.md contents of a known global or project skill. */
  async readContent(skillPath: string, folderPaths: readonly string[] = []): Promise<string> {
    const skill = await this.requireSkill(skillPath, folderPaths);
    return readFile(skill.path, 'utf8');
  }

  /** Lists non-hidden files inside a known global or project skill directory. */
  async listFiles(skillPath: string, folderPaths: readonly string[] = []): Promise<SkillFile[]> {
    const skill = await this.requireSkill(skillPath, folderPaths);
    return listSkillFiles(dirname(skill.path));
  }

  /** Safely previews a relative file inside a known global or project skill directory. */
  async readFilePreview(
    skillPath: string,
    relativePath: string,
    folderPaths: readonly string[] = [],
  ): Promise<SkillFilePreview> {
    const skill = await this.requireSkill(skillPath, folderPaths);
    return readSkillFilePreview(dirname(skill.path), relativePath);
  }

  private async requireSkill(skillPath: string, folderPaths: readonly string[]): Promise<Skill> {
    const skill = await this.getByPath(skillPath, folderPaths);
    if (!skill) {
      throw new SkillError('skill/not_found', `Skill not found: "${skillPath}"`, { skillPath });
    }
    return skill;
  }

  private hasCachedProjectSkill(skillPath: string): boolean {
    for (const cached of this.projectSkillsByFolder.values()) {
      if (cached.some((skill) => samePath(skill.path, skillPath))) {
        return true;
      }
    }
    return false;
  }

  private async scanGlobalSkills(): Promise<void> {
    let directories: string[];
    try {
      await mkdir(this.skillsRoot, { recursive: true });
      directories = await listSkillDirectories(this.skillsRoot);
    } catch (error) {
      logging({
        level: 'warn',
        target: 'skills',
        event: 'skills.global_scan_failed',
        message: 'Failed to scan global skills root directory.',
        error,
        body: { rootPath: this.skillsRoot },
      });
      return;
    }

    const persistedByDir = new Map<string, SkillRow>();
    for (const row of this.repo.listAll()) {
      persistedByDir.set(normalizeDirKey(row.dirName), row);
    }

    const presentDirKeys = new Set(directories.map((dir) => normalizeDirKey(basename(dir))));
    const scanned = await mapConcurrent(
      directories,
      GLOBAL_SKILL_SCAN_CONCURRENCY,
      async (dirPath) => {
        const dirName = basename(dirPath);
        try {
          const canonicalSkillFile = await resolveSkillFile(dirPath);
          const parsed = parseSkillMarkdown(await readFile(canonicalSkillFile, 'utf8'));
          const sizeBytes = await measureSkillDirectory(dirPath);
          const persisted = persistedByDir.get(normalizeDirKey(dirName));
          const skill: GlobalSkill = {
            name: parsed.name,
            path: canonicalSkillFile,
            ...(parsed.version !== undefined ? { version: parsed.version } : {}),
            description: parsed.description,
            scope: 'global',
            dirName,
            enabled: persisted?.enabled ?? true,
            ...(persisted?.marketSource ? { marketSource: persisted.marketSource } : {}),
            sizeBytes,
          };
          return skill;
        } catch (error) {
          logging({
            level: 'warn',
            target: 'skills',
            event: 'skills.skill_parse_failed',
            message: 'Global SKILL.md could not be parsed.',
            error,
            body: { skillPath: join(dirPath, SKILL_FILENAME) },
          });
          return null;
        }
      },
    );

    // Only prune rows whose folders disappeared from disk; invalid SKILL.md files keep their toggle until fixed.
    for (const [dirKey, row] of persistedByDir.entries()) {
      if (!presentDirKeys.has(dirKey)) {
        this.repo.delete(row.dirName);
      }
    }

    this.globalSkills.clear();
    for (const skill of scanned) {
      if (skill) {
        this.globalSkills.set(normalizePathKey(skill.path), skill);
      }
    }
    this.emit({
      type: 'skills_reloaded',
      scope: 'global',
      skills: [...this.globalSkills.values()],
    });
  }

  private async collectProjectSkills(folderPaths: readonly string[]): Promise<ProjectSkill[]> {
    if (folderPaths.length === 0) return [];

    const missingFolders: { readonly key: string; readonly folderPath: string }[] = [];
    const seenMissingKeys = new Set<string>();
    for (const folderPath of folderPaths) {
      const key = normalizePathKey(folderPath);
      if (!this.projectSkillsByFolder.has(key) && !seenMissingKeys.has(key)) {
        seenMissingKeys.add(key);
        missingFolders.push({ key, folderPath });
      }
    }

    if (missingFolders.length > 0) {
      await Promise.all(
        missingFolders.map(async ({ key, folderPath }) => {
          const scanned = await scanProjectSkills([folderPath]);
          this.projectSkillsByFolder.set(key, scanned);
        }),
      );
    }

    const deduped: ProjectSkill[] = [];
    const seenSkillKeys = new Set<string>();
    for (const folderPath of folderPaths) {
      const folderSkills = this.projectSkillsByFolder.get(normalizePathKey(folderPath)) ?? [];
      for (const skill of folderSkills) {
        const key = normalizePathKey(skill.path);
        if (seenSkillKeys.has(key)) continue;
        seenSkillKeys.add(key);
        deduped.push(skill);
      }
    }
    return deduped;
  }
}
