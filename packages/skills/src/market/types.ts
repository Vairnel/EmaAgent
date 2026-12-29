import { SKILL_FILE_PREVIEW_MAX_BYTES, type SkillFile } from '../files/paths.js';

export const MARKET_SOURCE_IDS = ['skillhub', 'clawhub'] as const;

export type MarketSourceId = (typeof MARKET_SOURCE_IDS)[number];

/** Shared card fields returned by every online skill market. */
export interface MarketSkillBase {
  /** Globally unique `${source}:${slug}` identifier. */
  readonly id: string;
  readonly source: MarketSourceId;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly version?: string;
  readonly downloads: number;
  readonly tags: readonly string[];
}

/** Upstream file entry listed in a market skill manifest. */
export interface MarketSkillFile extends SkillFile {
  readonly sha256?: string;
  /** True when the upstream file exceeds MARKET_LIMITS.maxFileSizeBytes. */
  readonly tooBig: boolean;
}

/** Shared detail fields attached when inspecting a single online market skill. */
export interface MarketSkillDetailBase {
  readonly description: string;
  readonly files: readonly MarketSkillFile[];
  readonly totalSizeBytes: number;
  /** Informational label from upstream verification or security scans; not an EmaAgent audit. */
  readonly securityNote?: string;
}

export const MARKET_LIMITS = {
  maxFileSizeBytes: 10 * 1024 * 1024,
  maxTotalSizeBytes: 200 * 1024 * 1024,
  maxFileCount: 200,
  previewMaxBytes: SKILL_FILE_PREVIEW_MAX_BYTES,
} as const;

export function marketSkillId(source: MarketSourceId, slug: string): string {
  return `${source}:${slug}`;
}

/**
 * Converts a market slug into a safe lowercase local folder name.
 * Returns null if the slug contains disallowed characters, starts with a dot, or contains '..'.
 */
export function sanitizeSkillDirName(slug: string): string | null {
  const dirName = slug.toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(dirName)) return null;
  if (dirName.includes('..')) return null;
  return dirName;
}
