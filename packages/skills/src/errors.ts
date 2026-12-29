import type { MarketSourceId } from './market/types.js';

export type SkillErrorCode =
  | 'skill/not_found'
  | 'skill/invalid_path'
  | 'skill/invalid_frontmatter'
  | 'skill/not_deletable'
  | 'skill/market_upstream_error'
  | 'skill/market_upstream_timeout'
  | 'skill/market_bad_response'
  | 'skill/market_install_in_progress'
  | 'skill/market_install_cancelled'
  | 'skill/market_already_installed'
  | 'skill/market_not_installable'
  | 'skill/market_checksum_mismatch';

export interface SkillErrorOptions extends ErrorOptions {
  /** Absolute or relative skill path associated with this error, when applicable. */
  readonly skillPath?: string;
  /** Upstream market source associated with this error, when applicable. */
  readonly marketSource?: MarketSourceId;
}

/** Unified typed domain error for local skill management and online market operations. */
export class SkillError extends Error {
  readonly code: SkillErrorCode;
  readonly skillPath?: string;
  readonly marketSource?: MarketSourceId;

  constructor(
    code: SkillErrorCode,
    message: string,
    options?: SkillErrorOptions,
  ) {
    super(message, options);
    this.name = 'SkillError';
    this.code = code;
    this.skillPath = options?.skillPath;
    this.marketSource = options?.marketSource;
  }
}

export function isSkillError(error: unknown): error is SkillError {
  return error instanceof SkillError;
}
