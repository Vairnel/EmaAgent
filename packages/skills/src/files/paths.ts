import { lstat, mkdir, open, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { SkillError } from '../errors.js';

export const SKILL_FILENAME = 'SKILL.md';
/** Hard cap on files returned when listing a skill directory for UI inspection. */
export const SKILL_FILES_MAX = 200;
/** Maximum bytes read when previewing a local or remote skill file; larger files are truncated. */
export const SKILL_FILE_PREVIEW_MAX_BYTES = 300 * 1024;

const MAX_RELATIVE_PATH_LENGTH = 240;
const SKILL_FILES_MAX_DEPTH = 4;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*\u0000-\u001f]/;

export interface SkillFile {
  /** POSIX relative path inside the skill directory. */
  readonly path: string;
  readonly sizeBytes: number;
}

export interface SkillFilePreview extends SkillFile {
  readonly content: string;
  readonly truncated: boolean;
}

/** Normalizes a filesystem path for cache keys and equality checks (case-insensitive on Windows). */
export function normalizePathKey(filePath: string): string {
  const normalized = resolve(filePath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Normalizes a single directory name for Map lookups (case-insensitive on Windows). */
export function normalizeDirKey(dirName: string): string {
  return process.platform === 'win32' ? dirName.toLowerCase() : dirName;
}

/** Compares two filesystem paths using platform case sensitivity. */
export function samePath(left: string, right: string): boolean {
  return normalizePathKey(left) === normalizePathKey(right);
}

/** Returns true only when candidatePath is strictly inside parentDir (never equal to parentDir itself). */
function isPathInside(parentDir: string, candidatePath: string): boolean {
  const normalizedParent = normalizePathKey(parentDir);
  const normalizedCandidate = normalizePathKey(candidatePath);
  return (
    normalizedCandidate.startsWith(`${normalizedParent}/`)
    || normalizedCandidate.startsWith(`${normalizedParent}\\`)
  );
}

/**
 * Validates that relativePath is a safe, portable POSIX relative file path:
 * non-empty, <= 240 chars, no backslashes or absolute prefixes, no '.'/'..', and legal on Windows.
 */
export function assertPortableRelativePath(relativePath: string): void {
  if (!relativePath || relativePath.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new SkillError(
      'skill/invalid_path',
      `Skill file path is empty or exceeds ${MAX_RELATIVE_PATH_LENGTH} characters: "${relativePath}"`,
      { skillPath: relativePath },
    );
  }
  if (relativePath.includes('\\') || posix.isAbsolute(relativePath) || win32.isAbsolute(relativePath)) {
    throw new SkillError(
      'skill/invalid_path',
      `Skill file path must be a portable POSIX relative path: "${relativePath}"`,
      { skillPath: relativePath },
    );
  }

  const segments = relativePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new SkillError(
      'skill/invalid_path',
      `Skill file path contains empty or traversal segments: "${relativePath}"`,
      { skillPath: relativePath },
    );
  }
  for (const segment of segments) {
    if (
      WINDOWS_FORBIDDEN_CHARS.test(segment)
      || /[. ]$/.test(segment)
      || WINDOWS_RESERVED_NAME.test(segment)
    ) {
      throw new SkillError(
        'skill/invalid_path',
        `Skill file path is not portable across operating systems: "${relativePath}"`,
        { skillPath: relativePath },
      );
    }
  }
}

/** Validates that dirName is a safe, non-hidden single child folder segment inside skillsRoot. */
export function assertSkillDirName(dirName: string): void {
  if (
    !dirName
    || dirName.startsWith('.')
    || dirName.includes('/')
    || dirName.includes('\\')
    || WINDOWS_FORBIDDEN_CHARS.test(dirName)
    || /[. ]$/.test(dirName)
    || WINDOWS_RESERVED_NAME.test(dirName)
  ) {
    throw new SkillError(
      'skill/invalid_path',
      `Invalid skill directory name: "${dirName}"`,
      { skillPath: dirName },
    );
  }
}

/** Rejects symbolic links, directories, and special device files. */
export async function assertRegularFile(filePath: string): Promise<void> {
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new SkillError(
      'skill/invalid_path',
      `Skill file must be a regular file: "${filePath}"`,
      { skillPath: filePath },
    );
  }
}

/**
 * Resolves a relative file inside skillDir while blocking path traversal and symlink escapes.
 * Returns the canonical realpath of the target regular file.
 */
export async function resolveFileInsideSkill(skillDir: string, relativePath: string): Promise<string> {
  assertPortableRelativePath(relativePath);
  const target = resolve(skillDir, relativePath);
  await assertRegularFile(target);
  const canonicalTarget = await realpath(target);
  const canonicalRoot = await realpath(skillDir);
  if (!isPathInside(canonicalRoot, canonicalTarget)) {
    throw new SkillError(
      'skill/invalid_path',
      `Skill file escapes its skill directory: "${canonicalTarget}"`,
      { skillPath: canonicalTarget },
    );
  }
  return canonicalTarget;
}

/**
 * Constrains targetPath to a direct, regular (non-symlink) child directory of rootPath.
 * Protects destructive directory deletion against symbolic links and NTFS junctions.
 */
export async function resolveSkillDirectory(rootPath: string, targetPath: string): Promise<string> {
  await mkdir(rootPath, { recursive: true });
  const canonicalRoot = await realpath(rootPath);
  const targetInfo = await lstat(targetPath);
  if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) {
    throw new SkillError(
      'skill/invalid_path',
      `Skill directory must be a regular directory: "${targetPath}"`,
      { skillPath: targetPath },
    );
  }
  const canonicalTarget = await realpath(targetPath);
  if (!samePath(dirname(canonicalTarget), canonicalRoot)) {
    throw new SkillError(
      'skill/invalid_path',
      `Skill directory escapes configured skills root: "${canonicalTarget}"`,
      { skillPath: canonicalTarget },
    );
  }
  return canonicalTarget;
}

/** Resolves <skillDir>/SKILL.md as a regular file whose realpath stays directly inside skillDir. */
export async function resolveSkillFile(skillDir: string): Promise<string> {
  const canonicalDir = await realpath(skillDir);
  const candidate = resolve(canonicalDir, SKILL_FILENAME);
  await assertRegularFile(candidate);
  const canonicalFile = await realpath(candidate);
  if (!samePath(dirname(canonicalFile), canonicalDir)) {
    throw new SkillError(
      'skill/invalid_path',
      `SKILL.md escapes its skill directory: "${canonicalFile}"`,
      { skillPath: canonicalFile },
    );
  }
  return canonicalFile;
}

/** Lists direct regular non-hidden skill directories under rootPath, skipping dotfiles and symlinks. */
export async function listSkillDirectories(rootPath: string): Promise<string[]> {
  // Let readdir errors propagate so callers do not mistake an unreadable root for every skill being deleted.
  const entries = await readdir(rootPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
    .map((entry) => resolve(rootPath, entry.name));
}

/** Sums regular file bytes inside skillDir (skipping symlinks to avoid cycles) for UI size badges. */
export async function measureSkillDirectory(skillDir: string): Promise<number> {
  let totalBytes = 0;
  for (const entry of await readdir(skillDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(skillDir, entry.name);
    if (entry.isDirectory()) {
      totalBytes += await measureSkillDirectory(fullPath);
    } else if (entry.isFile()) {
      totalBytes += (await stat(fullPath)).size;
    }
  }
  return totalBytes;
}

/**
 * Lists regular non-hidden files inside skillDir for UI inspection.
 * Skips dotfiles and symlinks, bounded by depth 4 and SKILL_FILES_MAX entries.
 */
export async function listSkillFiles(skillDir: string): Promise<SkillFile[]> {
  const files: SkillFile[] = [];

  async function walk(currentDir: string, relativePrefix: string, depth: number): Promise<void> {
    if (depth > SKILL_FILES_MAX_DEPTH || files.length >= SKILL_FILES_MAX) return;
    let children;
    try {
      children = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (files.length >= SKILL_FILES_MAX) return;
      if (child.name.startsWith('.') || child.isSymbolicLink()) continue;
      const relativePath = relativePrefix ? `${relativePrefix}/${child.name}` : child.name;
      const fullPath = join(currentDir, child.name);
      if (child.isDirectory()) {
        await walk(fullPath, relativePath, depth + 1);
      } else if (child.isFile()) {
        const info = await stat(fullPath);
        files.push({ path: relativePath, sizeBytes: info.size });
      }
    }
  }

  await walk(skillDir, '', 1);
  return files;
}

/** Reads up to SKILL_FILE_PREVIEW_MAX_BYTES of a file inside skillDir without loading oversized files into memory. */
export async function readSkillFilePreview(
  skillDir: string,
  relativePath: string,
): Promise<SkillFilePreview> {
  const target = await resolveFileInsideSkill(skillDir, relativePath);
  const info = await stat(target);
  const truncated = info.size > SKILL_FILE_PREVIEW_MAX_BYTES;
  const bytesToRead = truncated ? SKILL_FILE_PREVIEW_MAX_BYTES : info.size;

  if (bytesToRead === 0) {
    return { path: relativePath, content: '', sizeBytes: info.size, truncated: false };
  }

  const handle = await open(target, 'r');
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
    return {
      path: relativePath,
      content: buffer.subarray(0, bytesRead).toString('utf8'),
      sizeBytes: info.size,
      truncated,
    };
  } finally {
    await handle.close();
  }
}
