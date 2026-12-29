import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isSkillError, SkillError } from '../errors.js';
import {
  assertPortableRelativePath,
  assertSkillDirName,
  mapConcurrent,
  measureSkillDirectory,
  normalizeDirKey,
  parseSkillMarkdown,
  resolveSkillFile,
  SKILL_FILENAME,
  type SkillFilePreview,
} from '../files/index.js';
import type { GlobalSkill } from '../types.js';
import {
  ClawHubClient,
  type ClawHubListRequest,
  type ClawHubListResult,
  type ClawHubSkill,
  type ClawHubSkillDetail,
} from './clawhub.js';
import {
  SkillHubClient,
  type SkillHubListRequest,
  type SkillHubListResult,
  type SkillHubSkill,
  type SkillHubSkillDetail,
} from './skillhub.js';
import {
  MARKET_LIMITS,
  sanitizeSkillDirName,
  type MarketSkillFile,
  type MarketSourceId,
} from './types.js';

/** Maximum number of market skills downloading and installing concurrently across one service instance. */
const MAX_CONCURRENT_INSTALLS = 3;
/** Maximum number of files fetched concurrently while installing a single market skill. */
const DOWNLOAD_FILE_CONCURRENCY = 6;

export type MarketSkill = SkillHubSkill | ClawHubSkill;
export type MarketSkillDetail = SkillHubSkillDetail | ClawHubSkillDetail;
export type MarketListRequest = SkillHubListRequest | ClawHubListRequest;
export type MarketListResult = SkillHubListResult | ClawHubListResult;

export interface SkillMarketServiceOptions {
  /** Global skills root directory where verified market skills are moved into <skillsRoot>/<dirName>. */
  readonly skillsRoot: string;
  /** Optional SkillHub protocol client override for tests; defaults to live SkillHubClient. */
  readonly skillhub?: Pick<SkillHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'>;
  /** Optional ClawHub protocol client override for tests; defaults to live ClawHubClient. */
  readonly clawhub?: Pick<ClawHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'>;
}

interface VerifiedDownloadedFile {
  readonly path: string;
  readonly content: string;
}

/** Active install holding one of the MAX_CONCURRENT_INSTALLS slots, keyed by normalized dirName. */
interface RunningInstall {
  readonly source: MarketSourceId;
  readonly controller: AbortController;
  /** Flipped to true immediately before rename() so late cancelInstall() calls leave the committed skill intact. */
  committed: boolean;
}

/** Queued install waiting in FIFO insertion order for a slot, keyed by normalized dirName. */
interface WaitingInstall {
  readonly source: MarketSourceId;
  readonly resolve: (running: RunningInstall) => void;
  readonly reject: (error: SkillError) => void;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Coordinates online skill market browsing, file previewing, and verified temp-dir + atomic-rename installation.
 * Owns zero SQLite or local skill management state; once renamed into skillsRoot, SkillService manages the skill.
 */
export class SkillMarketService {
  private readonly skillsRoot: string;
  private readonly skillhub: Pick<SkillHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'>;
  private readonly clawhub: Pick<ClawHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'>;
  /** Active installs keyed by normalized dirName; size is always <= MAX_CONCURRENT_INSTALLS. */
  private readonly runningInstalls = new Map<string, RunningInstall>();
  /** Queued installs keyed by normalized dirName; Map preserves FIFO insertion order and supports O(1) cancel. */
  private readonly waitingInstalls = new Map<string, WaitingInstall>();

  constructor(options: SkillMarketServiceOptions) {
    this.skillsRoot = options.skillsRoot;
    this.skillhub = options.skillhub ?? new SkillHubClient();
    this.clawhub = options.clawhub ?? new ClawHubClient();
  }

  /** Fetches one page or search result directly from the requested market source. */
  async list(request: MarketListRequest): Promise<MarketListResult> {
    try {
      switch (request.source) {
        case 'skillhub':
          return await this.skillhub.list(request);
        case 'clawhub':
          return await this.clawhub.list(request);
      }
    } catch (error) {
      throw this.normalizeUpstreamError(request.source, error);
    }
  }

  /** Fetches full detail metadata and file manifest for one market skill. */
  async getDetail(source: MarketSourceId, slug: string): Promise<MarketSkillDetail> {
    try {
      switch (source) {
        case 'skillhub':
          return await this.skillhub.getDetail(slug);
        case 'clawhub':
          return await this.clawhub.getDetail(slug);
      }
    } catch (error) {
      throw this.normalizeUpstreamError(source, error);
    }
  }

  /** Fetches a single remote file and truncates its preview content to MARKET_LIMITS.previewMaxBytes. */
  async getFilePreview(
    source: MarketSourceId,
    slug: string,
    filePath: string,
  ): Promise<SkillFilePreview> {
    let fetched: { content: string; sizeBytes: number };
    try {
      fetched = await this.fetchSourceFile(source, slug, filePath);
    } catch (error) {
      throw this.normalizeUpstreamError(source, error);
    }

    let content = fetched.content;
    let truncated = false;
    if (Buffer.byteLength(content, 'utf8') > MARKET_LIMITS.previewMaxBytes) {
      content = Buffer.from(content, 'utf8')
        .subarray(0, MARKET_LIMITS.previewMaxBytes)
        .toString('utf8');
      truncated = true;
    }

    return {
      path: filePath,
      content,
      sizeBytes: fetched.sizeBytes,
      truncated,
    };
  }

  /**
   * Downloads, validates, writes into an OS temp directory, and renames into <skillsRoot>/<dirName>.
   * Supports cooperative cancellation via cancelInstall() until rename() begins.
   */
  async install(source: MarketSourceId, slug: string): Promise<GlobalSkill> {
    const dirName = sanitizeSkillDirName(slug);
    if (!dirName) {
      throw new SkillError(
        'skill/market_not_installable',
        `Skill slug cannot be used as a safe directory name: "${slug}"`,
        { marketSource: source },
      );
    }
    assertSkillDirName(dirName);

    const dirKey = normalizeDirKey(dirName);
    if (this.runningInstalls.has(dirKey) || this.waitingInstalls.has(dirKey)) {
      throw new SkillError(
        'skill/market_install_in_progress',
        `Skill "${dirName}" is already being installed`,
        { marketSource: source },
      );
    }

    const running = await this.acquireInstallSlot(source, dirKey);
    try {
      return await this.performInstall(source, slug, dirName, running);
    } finally {
      this.releaseInstallSlot(dirKey);
    }
  }

  /**
   * Cancels a queued or in-progress install for (source, slug) before rename() commits it to skillsRoot.
   * Returns true if a pending/uncommitted install was cancelled; returns false if already renamed or not found.
   */
  cancelInstall(source: MarketSourceId, slug: string): boolean {
    const dirName = sanitizeSkillDirName(slug);
    if (!dirName) return false;
    const dirKey = normalizeDirKey(dirName);

    const waiting = this.waitingInstalls.get(dirKey);
    if (waiting && waiting.source === source) {
      this.waitingInstalls.delete(dirKey);
      waiting.reject(
        new SkillError(
          'skill/market_install_cancelled',
          `Installation of "${slug}" was cancelled while queued`,
          { marketSource: source },
        ),
      );
      return true;
    }

    const running = this.runningInstalls.get(dirKey);
    if (!running || running.source !== source || running.committed) {
      return false;
    }
    if (!running.controller.signal.aborted) {
      running.controller.abort();
    }
    return true;
  }

  private async performInstall(
    source: MarketSourceId,
    slug: string,
    dirName: string,
    running: RunningInstall,
  ): Promise<GlobalSkill> {
    const { signal } = running.controller;
    this.throwIfCancelled(source, slug, signal);

    const targetDir = join(this.skillsRoot, dirName);
    if (await pathExists(targetDir)) {
      throw new SkillError(
        'skill/market_already_installed',
        `Target skill directory already exists: "${dirName}"`,
        { marketSource: source, skillPath: targetDir },
      );
    }

    let files: MarketSkillFile[];
    try {
      files = await this.listSourceFiles(source, slug, signal);
    } catch (error) {
      this.throwIfCancelled(source, slug, signal);
      throw this.normalizeUpstreamError(source, error);
    }

    this.throwIfCancelled(source, slug, signal);
    this.validateManifest(source, slug, files);

    let actualTotalBytes = 0;
    const downloadedFiles = await mapConcurrent(
      files,
      DOWNLOAD_FILE_CONCURRENCY,
      async (file): Promise<VerifiedDownloadedFile> => {
        this.throwIfCancelled(source, slug, signal);
        if (actualTotalBytes > MARKET_LIMITS.maxTotalSizeBytes) {
          throw new SkillError(
            'skill/market_not_installable',
            `Skill "${slug}" exceeds total size limit (${MARKET_LIMITS.maxTotalSizeBytes} bytes)`,
            { marketSource: source },
          );
        }

        let fetched: { content: string; sizeBytes: number };
        try {
          fetched = await this.fetchSourceFile(source, slug, file.path, signal);
        } catch (error) {
          this.throwIfCancelled(source, slug, signal);
          throw this.normalizeUpstreamError(source, error);
        }

        this.throwIfCancelled(source, slug, signal);
        if (fetched.sizeBytes > MARKET_LIMITS.maxFileSizeBytes) {
          throw new SkillError(
            'skill/market_not_installable',
            `File "${file.path}" exceeds single-file size limit`,
            { marketSource: source, skillPath: file.path },
          );
        }
        actualTotalBytes += fetched.sizeBytes;
        if (actualTotalBytes > MARKET_LIMITS.maxTotalSizeBytes) {
          throw new SkillError(
            'skill/market_not_installable',
            `Skill "${slug}" exceeds total size limit (${MARKET_LIMITS.maxTotalSizeBytes} bytes)`,
            { marketSource: source },
          );
        }
        if (file.sha256 && sha256Hex(fetched.content) !== file.sha256.toLowerCase()) {
          throw new SkillError(
            'skill/market_checksum_mismatch',
            `SHA-256 checksum mismatch while installing "${file.path}"`,
            { marketSource: source, skillPath: file.path },
          );
        }

        return { path: file.path, content: fetched.content };
      },
    );

    this.throwIfCancelled(source, slug, signal);
    const skillMarkdown = downloadedFiles.find((file) => file.path === SKILL_FILENAME);
    if (!skillMarkdown) {
      throw new SkillError(
        'skill/market_not_installable',
        `Skill "${slug}" has no installable ${SKILL_FILENAME}`,
        { marketSource: source },
      );
    }
    const parsed = parseSkillMarkdown(skillMarkdown.content);

    // Assemble the verified skill inside the OS temporary directory before renaming into skillsRoot.
    const tempSkillDir = await mkdtemp(join(tmpdir(), 'skill-'));
    try {
      for (const file of downloadedFiles) {
        this.throwIfCancelled(source, slug, signal);
        const destination = join(tempSkillDir, file.path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, file.content, 'utf8');
      }

      await mkdir(this.skillsRoot, { recursive: true });
      if (await pathExists(targetDir)) {
        throw new SkillError(
          'skill/market_already_installed',
          `Target skill directory already exists: "${dirName}"`,
          { marketSource: source, skillPath: targetDir },
        );
      }

      this.throwIfCancelled(source, slug, signal);
      // Point of no return: once rename begins, cancelInstall() leaves the committed skill intact.
      running.committed = true;
      try {
        await rename(tempSkillDir, targetDir);
      } catch (error) {
        if (await pathExists(targetDir)) {
          throw new SkillError(
            'skill/market_already_installed',
            `Target skill directory already exists: "${dirName}"`,
            { cause: error, marketSource: source, skillPath: targetDir },
          );
        }
        throw error;
      }

      const canonicalSkillFile = await resolveSkillFile(targetDir);
      const sizeBytes = await measureSkillDirectory(targetDir);
      return {
        name: parsed.name,
        path: canonicalSkillFile,
        ...(parsed.version !== undefined ? { version: parsed.version } : {}),
        description: parsed.description,
        scope: 'global',
        dirName,
        enabled: true,
        marketSource: source,
        sizeBytes,
      };
    } finally {
      // Remove the OS temporary directory on failure or cancellation; no-op once renamed.
      await rm(tempSkillDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private validateManifest(
    source: MarketSourceId,
    slug: string,
    files: readonly MarketSkillFile[],
  ): void {
    if (files.length === 0 || !files.some((file) => file.path === SKILL_FILENAME)) {
      throw new SkillError(
        'skill/market_not_installable',
        `Skill "${slug}" has no installable ${SKILL_FILENAME}`,
        { marketSource: source },
      );
    }
    if (files.length > MARKET_LIMITS.maxFileCount) {
      throw new SkillError(
        'skill/market_not_installable',
        `Skill "${slug}" exceeds file count limit (${MARKET_LIMITS.maxFileCount})`,
        { marketSource: source },
      );
    }

    const seenPaths = new Set<string>();
    let declaredTotalBytes = 0;
    for (const file of files) {
      try {
        assertPortableRelativePath(file.path);
      } catch (error) {
        throw new SkillError(
          'skill/market_not_installable',
          error instanceof Error ? error.message : String(error),
          { cause: error, marketSource: source, skillPath: file.path },
        );
      }
      // Reject case-insensitive path collisions so Windows and macOS installs cannot overwrite files.
      const normalized = file.path.toLowerCase();
      if (seenPaths.has(normalized)) {
        throw new SkillError(
          'skill/market_not_installable',
          `Skill "${slug}" contains duplicate file path "${file.path}"`,
          { marketSource: source, skillPath: file.path },
        );
      }
      seenPaths.add(normalized);

      if (file.tooBig || file.sizeBytes > MARKET_LIMITS.maxFileSizeBytes) {
        throw new SkillError(
          'skill/market_not_installable',
          `Skill "${slug}" exceeds single-file size limit`,
          { marketSource: source, skillPath: file.path },
        );
      }
      declaredTotalBytes += file.sizeBytes || 0;
    }

    if (declaredTotalBytes > MARKET_LIMITS.maxTotalSizeBytes) {
      throw new SkillError(
        'skill/market_not_installable',
        `Skill "${slug}" exceeds total size limit (${MARKET_LIMITS.maxTotalSizeBytes} bytes)`,
        { marketSource: source },
      );
    }
  }

  private listSourceFiles(
    source: MarketSourceId,
    slug: string,
    signal?: AbortSignal,
  ): Promise<MarketSkillFile[]> {
    switch (source) {
      case 'skillhub':
        return this.skillhub.listFiles(slug, signal);
      case 'clawhub':
        return this.clawhub.listFiles(slug, undefined, signal);
    }
  }

  private fetchSourceFile(
    source: MarketSourceId,
    slug: string,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; sizeBytes: number }> {
    switch (source) {
      case 'skillhub':
        return this.skillhub.fetchFile(slug, filePath, signal);
      case 'clawhub':
        return this.clawhub.fetchFile(slug, filePath, signal);
    }
  }

  private acquireInstallSlot(source: MarketSourceId, dirKey: string): Promise<RunningInstall> {
    if (this.runningInstalls.size < MAX_CONCURRENT_INSTALLS) {
      const running: RunningInstall = {
        source,
        controller: new AbortController(),
        committed: false,
      };
      this.runningInstalls.set(dirKey, running);
      return Promise.resolve(running);
    }

    return new Promise<RunningInstall>((resolve, reject) => {
      this.waitingInstalls.set(dirKey, { source, resolve, reject });
    });
  }

  private releaseInstallSlot(dirKey: string): void {
    this.runningInstalls.delete(dirKey);

    const nextEntry = this.waitingInstalls.entries().next();
    if (nextEntry.done) return;

    const [nextDirKey, nextWaiting] = nextEntry.value;
    this.waitingInstalls.delete(nextDirKey);
    // Transfer the slot synchronously into runningInstalls so newcomers cannot jump ahead of the FIFO queue.
    const nextRunning: RunningInstall = {
      source: nextWaiting.source,
      controller: new AbortController(),
      committed: false,
    };
    this.runningInstalls.set(nextDirKey, nextRunning);
    nextWaiting.resolve(nextRunning);
  }

  private throwIfCancelled(source: MarketSourceId, slug: string, signal: AbortSignal): void {
    if (signal.aborted) {
      throw new SkillError(
        'skill/market_install_cancelled',
        `Installation of "${slug}" was cancelled`,
        { marketSource: source },
      );
    }
  }

  private normalizeUpstreamError(source: MarketSourceId, error: unknown): SkillError {
    if (isSkillError(error)) return error;
    return new SkillError(
      'skill/market_upstream_error',
      error instanceof Error ? error.message : String(error),
      { cause: error, marketSource: source },
    );
  }
}
