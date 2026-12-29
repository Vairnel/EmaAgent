import type { MarketSourceId } from './market/types.js';

/**
 * global: stored directly under the profile skills directory and managed by EmaAgent (toggleable and deletable).
 * project: discovered read-only from mounted project folders and disabled only at project-source level.
 */
export type SkillScope = 'global' | 'project';

/**
 * Whitelisted ecosystem names scanned inside mounted project folders.
 * Each source maps directly to `.${source}/skills` inside a project folder.
 */
export const PROJECT_SKILL_SOURCES = [
  'agents',
  'claude',
  'codex',
  'cursor',
  'gemini',
] as const;

export type ProjectSkillSource = (typeof PROJECT_SKILL_SOURCES)[number];

interface SkillBase {
  readonly name: string;
  /** Canonical absolute path to SKILL.md (realpath); uniquely identifies this skill. */
  readonly path: string;
  readonly version?: string;
  readonly description: string;
}

/** Global skill stored directly under <skillsRoot>/<dirName>/SKILL.md. */
export interface GlobalSkill extends SkillBase {
  readonly scope: 'global';
  /** Portable child folder name directly under skillsRoot matching profile.db skills.dir_name. */
  readonly dirName: string;
  /** Persisted enablement toggle from profile.db skills.enabled (defaults to true). */
  readonly enabled: boolean;
  /** Online market that installed this skill; omitted for manually placed skills. */
  readonly marketSource?: MarketSourceId;
  /** Total regular file bytes inside the skill directory, measured during scan for UI display. */
  readonly sizeBytes: number;
}

/** Read-only skill discovered under a mounted project folder's `.${projectSource}/skills` tree. */
export interface ProjectSkill extends SkillBase {
  readonly scope: 'project';
  /** Ecosystem directory this skill came from (for example 'claude' for '.claude/skills'). */
  readonly projectSource: ProjectSkillSource;
  /** Mounted project root folder containing this skill. */
  readonly sourceFolderPath: string;
}

export type Skill = GlobalSkill | ProjectSkill;

/** Structured non-fatal warning delivered to the optional onWarn callback during disk scans. */
export type SkillWarning =
  | { readonly kind: 'global_scan_failed'; readonly rootPath: string; readonly error: unknown }
  | { readonly kind: 'skill_parse_failed'; readonly skillPath: string; readonly error: unknown }
  | { readonly kind: 'project_folder_unreadable'; readonly folderPath: string; readonly error: unknown }
  | { readonly kind: 'project_scan_truncated'; readonly sourceDir: string; readonly limit: number };
