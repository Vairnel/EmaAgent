import { readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PROJECT_SKILL_SOURCES,
  type ProjectSkill,
  type ProjectSkillSource,
  type SkillWarning,
} from '../types.js';
import { parseSkillMarkdown } from './parse.js';
import { normalizePathKey, SKILL_FILENAME } from './paths.js';

export const GLOBAL_SKILL_SCAN_CONCURRENCY = 16;
const DEFAULT_PROJECT_FOLDER_CONCURRENCY = 5;
const DEFAULT_PROJECT_PARSE_CONCURRENCY = 16;
const DEFAULT_PROJECT_SCAN_MAX_DEPTH = 6;
const DEFAULT_PROJECT_SCAN_MAX_DIRS = 2_000;

export interface ScanProjectSkillsOptions {
  /** Ecosystem sources to scan inside each folder; defaults to PROJECT_SKILL_SOURCES. */
  readonly sources?: readonly ProjectSkillSource[];
  /** Maximum subdirectory depth under each `.${source}/skills` root; defaults to 6. */
  readonly maxDepth?: number;
  /** Hard cap on visited directories per `.${source}/skills` root; defaults to 2,000. */
  readonly maxDirsPerSource?: number;
  /** Maximum project folders scanned concurrently; defaults to 5. */
  readonly folderConcurrency?: number;
  /** Maximum SKILL.md files parsed concurrently; defaults to 16. */
  readonly parseConcurrency?: number;
  /** Optional warning callback invoked when a project folder is unreadable, truncated, or has invalid SKILL.md. */
  readonly onWarn?: (warning: SkillWarning) => void;
}

interface DiscoveredProjectSkillFile {
  readonly filePath: string;
  readonly projectSource: ProjectSkillSource;
  readonly folderPath: string;
}

/** Runs async work over items with at most `concurrency` active tasks to keep file descriptor usage bounded. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await work(items[index]!);
      }
    }),
  );
  return results;
}

/** Scans mounted project folders with bounded concurrency and canonical path deduplication. */
export async function scanProjectSkills(
  folderPaths: readonly string[],
  options: ScanProjectSkillsOptions = {},
): Promise<ProjectSkill[]> {
  const sources = options.sources ?? PROJECT_SKILL_SOURCES;
  const maxDepth = options.maxDepth ?? DEFAULT_PROJECT_SCAN_MAX_DEPTH;
  const maxDirsPerSource = options.maxDirsPerSource ?? DEFAULT_PROJECT_SCAN_MAX_DIRS;
  const folderConcurrency = options.folderConcurrency ?? DEFAULT_PROJECT_FOLDER_CONCURRENCY;
  const parseConcurrency = options.parseConcurrency ?? DEFAULT_PROJECT_PARSE_CONCURRENCY;

  const perFolder = await mapConcurrent(
    folderPaths,
    folderConcurrency,
    async (folderPath) => {
      try {
        await realpath(folderPath);
      } catch (error) {
        emitWarning(options.onWarn, {
          kind: 'project_folder_unreadable',
          folderPath,
          error,
        });
        return [];
      }

      const discovered = await Promise.all(
        sources.map(async (projectSource) => {
          const sourceDir = join(folderPath, `.${projectSource}`, 'skills');
          const skillFiles = await collectProjectSkillFiles(
            sourceDir,
            maxDepth,
            maxDirsPerSource,
            options.onWarn,
          );
          return skillFiles.map((filePath) => ({
            filePath,
            projectSource,
            folderPath,
          }));
        }),
      );
      return discovered.flat();
    },
  );

  return parseDiscoveredProjectSkills(perFolder.flat(), parseConcurrency, options.onWarn);
}

async function parseDiscoveredProjectSkills(
  discovered: readonly DiscoveredProjectSkillFile[],
  parseConcurrency: number,
  onWarn?: (warning: SkillWarning) => void,
): Promise<ProjectSkill[]> {
  const seenCanonicalKeys = new Set<string>();
  const skills = await mapConcurrent(
    discovered,
    parseConcurrency,
    async ({ filePath, projectSource, folderPath }) => {
      try {
        const canonicalPath = await realpath(filePath);
        const key = normalizePathKey(canonicalPath);
        if (seenCanonicalKeys.has(key)) return null;
        seenCanonicalKeys.add(key);

        const parsed = parseSkillMarkdown(await readFile(canonicalPath, 'utf8'));
        const skill: ProjectSkill = {
          name: parsed.name,
          path: canonicalPath,
          ...(parsed.version !== undefined ? { version: parsed.version } : {}),
          description: parsed.description,
          scope: 'project',
          projectSource,
          sourceFolderPath: folderPath,
        };
        return skill;
      } catch (error) {
        emitWarning(onWarn, {
          kind: 'skill_parse_failed',
          skillPath: filePath,
          error,
        });
        return null;
      }
    },
  );

  return skills.filter((skill): skill is ProjectSkill => skill !== null);
}

/**
 * Breadth-first scan for SKILL.md files under one ecosystem directory.
 * Skips hidden entries and symbolic links while enforcing depth and visited-directory caps.
 */
async function collectProjectSkillFiles(
  sourceDir: string,
  maxDepth: number,
  maxDirsPerSource: number,
  onWarn?: (warning: SkillWarning) => void,
): Promise<string[]> {
  const found: string[] = [];
  const queue: { readonly dirPath: string; readonly depth: number }[] = [
    { dirPath: sourceDir, depth: 0 },
  ];
  let visitedDirs = 1;
  let truncated = false;

  for (let index = 0; index < queue.length; index += 1) {
    const { dirPath, depth } = queue[index]!;
    let children;
    try {
      children = await readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const child of children) {
      if (child.name.startsWith('.') || child.isSymbolicLink()) continue;
      if (child.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (visitedDirs >= maxDirsPerSource) {
          truncated = true;
          continue;
        }
        queue.push({ dirPath: join(dirPath, child.name), depth: depth + 1 });
        visitedDirs += 1;
      } else if (child.isFile() && child.name === SKILL_FILENAME) {
        found.push(join(dirPath, child.name));
      }
    }
  }

  if (truncated) {
    emitWarning(onWarn, {
      kind: 'project_scan_truncated',
      sourceDir,
      limit: maxDirsPerSource,
    });
  }
  return found;
}

export function emitWarning(
  onWarn: ((warning: SkillWarning) => void) | undefined,
  warning: SkillWarning,
): void {
  if (!onWarn) return;
  try {
    onWarn(warning);
  } catch {
    // Warning sink failures must never abort skill scanning or startup loading.
  }
}
